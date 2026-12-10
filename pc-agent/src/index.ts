// MuseLink PC Agent v3.5 — the "hands" on the Windows PC.
// One program. Outbound WebSocket only. No inbound ports, no second app.
// It connects to the MuseLink relay, authenticates with the secret code,
// and executes MCP-shaped JSON-RPC tool calls from Muse (the brain).
//
// v1: files + shell. v2 adds eyes: screenshot, window list, clipboard,
// open apps. v3 adds mouse/keyboard/window control. v3.3 adds
// delete_files (screenshot-only, deleted by Node itself — Defender's
// Controlled Folder Access blocks PowerShell deletes in protected
// folders like Pictures, but node.exe can be allow-listed once).
// v3.5 adds glass_status: reports whether Glass (live screen + agent API
// over Tailscale) is up, so the brain can use the Glass fast path first
// and fall back to this relay. Read-only; no behaviour change.
//
// Safety: file tools only work inside ALLOWED_ROOTS. run_command has a
// hard blocklist. open_app only opens allowlisted apps. Clipboard text is
// treated as sensitive and is never written to the audit log.
// Every tool call is written to logs/muselink-audit.log.
// Ctrl+C (or closing the window) disconnects instantly — the kill switch.

import WebSocket from 'ws';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { spawn } from 'child_process';

// ---------------------------------------------------------------------------
// Config (.env file + real environment variables; env wins over .env)
// ---------------------------------------------------------------------------

function loadDotEnv(): void {
  const envPath = path.join(process.cwd(), '.env');
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    if (eq === -1) continue;
    const key = t.slice(0, eq).trim();
    let val = t.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = val;
  }
}

loadDotEnv();

const RELAY_URL = process.env.RELAY_URL || '';
const MCP_CODE = process.env.MCP_CODE || '';
if (!RELAY_URL) {
  console.error('ERROR: RELAY_URL is not set. Copy .env.example to .env and set RELAY_URL to your relay address (wss://your-relay-host/).');
  process.exit(1);
}
const IS_WIN = process.platform === 'win32';

const DEFAULT_ROOT = process.cwd();

// ALLOWED_ROOTS is ';' or ',' separated. TEST_ROOT is an extra root used
// only by the local test (a temp dir on the test machine).
function parseRoots(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(/[;,]/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .map((s) => path.resolve(s));
}

const ALLOWED_ROOTS: string[] = (() => {
  const roots = parseRoots(process.env.ALLOWED_ROOTS);
  if (roots.length === 0) roots.push(path.resolve(DEFAULT_ROOT));
  const testRoot = process.env.TEST_ROOT;
  if (testRoot) roots.push(path.resolve(testRoot));
  return roots;
})();

const LOG_DIR = path.join(process.cwd(), 'logs');
const LOG_FILE = path.join(LOG_DIR, 'muselink-audit.log');

const RECONNECT_MS = 5000;
const HEARTBEAT_MS = 30000;
const COMMAND_TIMEOUT_MS = 60000;
const MAX_FILE_READ_BYTES = 1024 * 1024; // 1 MB
const MAX_OUTPUT_BYTES = 200 * 1024; // 200 KB per stream

// ---------------------------------------------------------------------------
// Logging (never log the secret code)
// ---------------------------------------------------------------------------

function log(msg: string): void {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

function audit(tool: string, args: unknown, ok: boolean, detail: string): void {
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    const safeArgs = JSON.stringify(args, (k, v) => {
      const kl = String(k).toLowerCase();
      if (kl.includes('code') || kl.includes('token') || kl.includes('secret')) {
        return '[redacted]';
      }
      return v;
    });
    const line =
      `[${new Date().toISOString()}] tool=${tool} ok=${ok} args=${safeArgs} ` +
      `detail=${detail.replace(/\r?\n/g, ' ')}\n`;
    fs.appendFileSync(LOG_FILE, line, 'utf8');
  } catch {
    // Audit logging must never crash the agent.
  }
}

function auditArgsFor(name: string, args: Record<string, unknown>): Record<string, unknown> {
  // Typed text could contain something sensitive one day; the log keeps
  // the fact that typing happened, not the text itself.
  if (name === 'type_text') {
    return { text: `[${typeof args.text === 'string' ? args.text.length : 0} chars typed]` };
  }
  return args;
}

// ---------------------------------------------------------------------------
// Path safety — every file path must stay inside an allowed root
// ---------------------------------------------------------------------------

function normForCompare(p: string): string {
  return IS_WIN ? p.toLowerCase() : p;
}

function resolveWithinRoot(input: string): string | null {
  const resolved = path.resolve(input);
  for (const root of ALLOWED_ROOTS) {
    const r = normForCompare(resolved);
    const base = normForCompare(root);
    if (r === base || r.startsWith(base + path.sep)) return resolved;
  }
  return null;
}

function isSecretFile(resolved: string): boolean {
  const base = path.basename(resolved).toLowerCase();
  if (base === '.env' || base === '.env.local') return true;
  if (base.includes('secret') || base.includes('credential')) return true;
  return false;
}

function checkFilePath(input: string): { ok: true; resolved: string } | { ok: false; error: string } {
  const resolved = resolveWithinRoot(input);
  if (!resolved) {
    return { ok: false, error: `refused: path is outside the allowed folders (${ALLOWED_ROOTS.join(', ')})` };
  }
  if (isSecretFile(resolved)) {
    return { ok: false, error: 'refused: secret/credential files are never readable or writable' };
  }
  return { ok: true, resolved };
}

// ---------------------------------------------------------------------------
// run_command blocklist (case-insensitive substring match)
// ---------------------------------------------------------------------------

const COMMAND_BLOCKLIST = [
  'format',
  'diskpart',
  'del /s',
  'rmdir /s',
  'shutdown',
  'restart',
  'reg delete',
  'net user',
  'rm -rf',
  'remove-item -recurse',
  'mkfs',
  'dd ',
  '> c:\\windows',
  '> c:\\program files',
];

function blockedCommand(command: string): string | null {
  const lower = command.toLowerCase();
  for (const bad of COMMAND_BLOCKLIST) {
    if (lower.includes(bad)) return bad;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Tools (v1 files+shell, v2 eyes, v3 hands, v3.3 delete_files, v3.5 glass_status)
// ---------------------------------------------------------------------------

type ToolResult = Record<string, unknown>;

function toolPing(): ToolResult {
  return { ok: true, time: new Date().toISOString() };
}

function toolSystemInfo(): ToolResult {
  let diskFreeBytes: number | null = null;
  let diskTotalBytes: number | null = null;
  try {
    const probe = ALLOWED_ROOTS.find((r) => {
      try {
        return fs.existsSync(r);
      } catch {
        return false;
      }
    });
    const target = probe || process.cwd();
    const st = fs.statfsSync(target);
    diskFreeBytes = Number(st.bfree) * Number(st.bsize);
    diskTotalBytes = Number(st.blocks) * Number(st.bsize);
  } catch {
    diskFreeBytes = null;
    diskTotalBytes = null;
  }
  return {
    ok: true,
    platform: os.platform(),
    release: os.release(),
    arch: os.arch(),
    cpu: os.cpus()[0]?.model || 'unknown',
    totalRamBytes: os.totalmem(),
    freeRamBytes: os.freemem(),
    diskFreeBytes,
    diskTotalBytes,
  };
}

function toolListFiles(args: Record<string, unknown>): ToolResult {
  const input = typeof args.path === 'string' && args.path.length > 0 ? args.path : ALLOWED_ROOTS[0];
  const checked = checkFilePath(input);
  if (!checked.ok) throw new Error(checked.error);
  const stat = fs.statSync(checked.resolved);
  if (stat.isFile()) {
    return {
      ok: true,
      path: checked.resolved,
      entries: [{ name: path.basename(checked.resolved), type: 'file', size: stat.size }],
    };
  }
  const entries = fs
    .readdirSync(checked.resolved, { withFileTypes: true })
    .map((e) => {
      let size: number | null = null;
      if (e.isFile()) {
        try {
          size = fs.statSync(path.join(checked.resolved, e.name)).size;
        } catch {
          size = null;
        }
      }
      return { name: e.name, type: e.isDirectory() ? 'dir' : 'file', size };
    })
    .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1));
  return { ok: true, path: checked.resolved, entries };
}

function toolReadFile(args: Record<string, unknown>): ToolResult {
  if (typeof args.path !== 'string' || args.path.length === 0) {
    throw new Error('read_file needs a "path" argument');
  }
  const checked = checkFilePath(args.path);
  if (!checked.ok) throw new Error(checked.error);
  const stat = fs.statSync(checked.resolved);
  if (!stat.isFile()) throw new Error('read_file: path is not a file');
  if (stat.size > MAX_FILE_READ_BYTES) {
    throw new Error(`read_file: file is ${stat.size} bytes, over the 1 MB limit`);
  }
  return { ok: true, path: checked.resolved, size: stat.size, content: fs.readFileSync(checked.resolved, 'utf8') };
}

function toolWriteFile(args: Record<string, unknown>): ToolResult {
  if (typeof args.path !== 'string' || args.path.length === 0) {
    throw new Error('write_file needs a "path" argument');
  }
  if (typeof args.content !== 'string') {
    throw new Error('write_file needs a "content" string argument');
  }
  const checked = checkFilePath(args.path);
  if (!checked.ok) throw new Error(checked.error);
  fs.mkdirSync(path.dirname(checked.resolved), { recursive: true });
  fs.writeFileSync(checked.resolved, args.content, 'utf8');
  return { ok: true, path: checked.resolved, bytes: Buffer.byteLength(args.content, 'utf8') };
}

function toolRunCommand(args: Record<string, unknown>): Promise<ToolResult> {
  const command = typeof args.command === 'string' ? args.command : '';
  if (command.trim().length === 0) throw new Error('run_command needs a "command" argument');
  const bad = blockedCommand(command);
  if (bad) throw new Error(`blocked: command contains forbidden text "${bad}" — refused, nothing was run`);

  const cwd =
    ALLOWED_ROOTS.find((r) => {
      try {
        return fs.existsSync(r) && fs.statSync(r).isDirectory();
      } catch {
        return false;
      }
    }) || process.cwd();

  const program = IS_WIN ? 'powershell' : 'bash';
  const programArgs = IS_WIN ? ['-NoProfile', '-Command', command] : ['-c', command];

  return new Promise<ToolResult>((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    const child = spawn(program, programArgs, { cwd, windowsHide: true });
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill();
      } catch {
        // already gone
      }
    }, COMMAND_TIMEOUT_MS);
    child.stdout.on('data', (d: Buffer) => {
      if (stdout.length < MAX_OUTPUT_BYTES) stdout += d.toString('utf8');
    });
    child.stderr.on('data', (d: Buffer) => {
      if (stderr.length < MAX_OUTPUT_BYTES) stderr += d.toString('utf8');
    });
    child.on('error', (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: false, stdout, stderr: stderr + String(err), exitCode: null, timedOut });
    });
    child.on('close', (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: !timedOut && code === 0, stdout, stderr, exitCode: code, timedOut });
    });
  });
}

// ---------------------------------------------------------------------------
// v2 — eyes: screenshot, windows, clipboard, open apps (Windows only)
// ---------------------------------------------------------------------------

function spawnCapture(
  program: string,
  programArgs: string[],
  cwd: string,
  timeoutMs: number,
): Promise<{ stdout: string; stderr: string; exitCode: number | null; timedOut: boolean }> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    const child = spawn(program, programArgs, { cwd, windowsHide: true });
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill();
      } catch {
        // already gone
      }
    }, timeoutMs);
    child.stdout.on('data', (d: Buffer) => {
      if (stdout.length < MAX_OUTPUT_BYTES) stdout += d.toString('utf8');
    });
    child.stderr.on('data', (d: Buffer) => {
      if (stderr.length < MAX_OUTPUT_BYTES) stderr += d.toString('utf8');
    });
    child.on('error', (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ stdout, stderr: stderr + String(err), exitCode: null, timedOut });
    });
    child.on('close', (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ stdout, stderr, exitCode: code, timedOut });
    });
  });
}

function runPowerShell(
  script: string,
  timeoutMs = 30000,
): Promise<{ stdout: string; stderr: string; exitCode: number | null; timedOut: boolean }> {
  if (!IS_WIN) throw new Error('PowerShell tools need Windows (this machine is not Windows)');
  return spawnCapture('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], process.cwd(), timeoutMs);
}

const SCREENSHOT_MAX_WIDTH = 1920;
const SCREENSHOT_JPEG_QUALITY = 85;
const MAX_SCREENSHOT_BYTES = 7 * 1024 * 1024; // keep base64 well under the 10 MB relay limit
const MAX_CLIPBOARD_CHARS = 100000;

function findHelperCs(csFile: string): string | null {
  // C# helper sources ship as plain-text files in the agent folder,
  // so anyone can read exactly what the helper programs do.
  const candidates = [
    path.join(process.cwd(), 'tools', csFile),
    path.join(__dirname, '..', 'tools', csFile),
  ];
  for (const c of candidates) {
    try {
      if (fs.existsSync(c)) return c;
    } catch {
      // try the next candidate
    }
  }
  return null;
}

function findCsc(): string | null {
  // csc.exe ships with .NET Framework on every Windows 10/11 machine.
  const candidates = [
    'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe',
    'C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe',
  ];
  for (const c of candidates) {
    try {
      if (fs.existsSync(c)) return c;
    } catch {
      // try the next candidate
    }
  }
  return null;
}

async function ensureCompiledHelper(csFile: string, exeFile: string, extraArgs: string[] = []): Promise<string> {
  const cs = findHelperCs(csFile);
  if (!cs) {
    throw new Error(`helper source (tools/${csFile}) is missing from the agent folder — reinstall the agent`);
  }
  const exe = path.join(path.dirname(cs), exeFile);
  let needBuild = true;
  try {
    const csStat = fs.statSync(cs);
    const exeStat = fs.statSync(exe);
    needBuild = exeStat.mtimeMs < csStat.mtimeMs;
  } catch {
    needBuild = true;
  }
  if (!needBuild) return exe;
  const csc = findCsc();
  if (!csc) {
    throw new Error('this tool needs the C# compiler (csc.exe from .NET Framework) — not found on this PC');
  }
  log(`Building ${exeFile} helper (one-time, on this PC)...`);
  const r = await spawnCapture(csc, ['/nologo', '/optimize', `/out:${exe}`, ...extraArgs, cs], path.dirname(cs), 60000);
  if (r.exitCode !== 0 || r.timedOut) {
    throw new Error(`${exeFile} helper build failed: ${((r.stderr || r.stdout) || 'csc error').trim().slice(0, 300)}`);
  }
  return exe;
}

async function ensureScreenshotHelper(): Promise<string> {
  return ensureCompiledHelper('Shot.cs', 'shot.exe');
}

async function ensureInputHelper(): Promise<string> {
  // Input.cs uses the clipboard (System.Windows.Forms), which is not in
  // csc's default references — pass it explicitly.
  return ensureCompiledHelper('Input.cs', 'input.exe', ['/reference:System.Windows.Forms.dll']);
}

async function toolScreenshot(): Promise<ToolResult> {
  if (!IS_WIN) throw new Error('screenshot needs Windows (this machine is not Windows)');
  // NOTE: no inline PowerShell capture script here on purpose. Defender's
  // AMSI blocked the old script version ("malicious content"). A small
  // program compiled ON this PC from the visible tools/Shot.cs source
  // does the same capture without tripping script scanning.
  const helper = await ensureScreenshotHelper();
  const outFile = path.join(os.tmpdir(), `muselink-shot-${process.pid}-${Date.now()}.jpg`);
  try {
    const r = await spawnCapture(
      helper,
      [outFile, String(SCREENSHOT_MAX_WIDTH), String(SCREENSHOT_JPEG_QUALITY)],
      process.cwd(),
      30000,
    );
    if (r.exitCode !== 0 || r.timedOut) {
      throw new Error(`screenshot failed: ${((r.stderr || r.stdout) || 'helper error').trim().slice(0, 300)}`);
    }
    const m = r.stdout.trim().match(/(\d+)\s*x\s*(\d+)/);
    const width = m ? parseInt(m[1], 10) : 0;
    const height = m ? parseInt(m[2], 10) : 0;
    const buf = fs.readFileSync(outFile);
    if (buf.length > MAX_SCREENSHOT_BYTES) {
      throw new Error(`screenshot too large (${buf.length} bytes) — refusing to send`);
    }
    return { ok: true, format: 'jpeg', width, height, bytes: buf.length, data: buf.toString('base64') };
  } finally {
    try {
      fs.unlinkSync(outFile);
    } catch {
      // temp file already gone — fine
    }
  }
}

async function toolListWindows(): Promise<ToolResult> {
  if (!IS_WIN) throw new Error('list_windows needs Windows (this machine is not Windows)');
  const script = `
    $ErrorActionPreference = 'Stop';
    $list = Get-Process | Where-Object { $_.MainWindowTitle } | ForEach-Object {
      [pscustomobject]@{ id = $_.Id; process = $_.ProcessName; title = $_.MainWindowTitle; handle = [int64]$_.MainWindowHandle }
    };
    if ($null -eq $list) { Write-Output '[]' } else { $list | ConvertTo-Json -Compress -Depth 2 }
  `;
  const r = await runPowerShell(script, 30000);
  if (r.exitCode !== 0 || r.timedOut) {
    throw new Error(`list_windows failed: ${((r.stderr || r.stdout) || 'powershell error').trim().slice(0, 300)}`);
  }
  const text = r.stdout.trim();
  if (!text) return { ok: true, count: 0, windows: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('list_windows: could not parse PowerShell output');
  }
  const windows = Array.isArray(parsed) ? parsed : [parsed];
  return { ok: true, count: windows.length, windows };
}

async function toolClipboardRead(): Promise<ToolResult> {
  if (!IS_WIN) throw new Error('clipboard_read needs Windows (this machine is not Windows)');
  const script = `
    $ErrorActionPreference = 'Stop';
    Add-Type -AssemblyName System.Windows.Forms;
    $hasText = [System.Windows.Forms.Clipboard]::ContainsText();
    $t = '';
    if ($hasText) { try { $t = Get-Clipboard -Raw } catch { $t = '' } }
    if ($null -eq $t) { $t = '' }
    $trunc = $false;
    if ($t.Length -gt ${MAX_CLIPBOARD_CHARS}) { $t = $t.Substring(0, ${MAX_CLIPBOARD_CHARS}); $trunc = $true }
    @{ text = $t; truncated = $trunc; hasText = $hasText } | ConvertTo-Json -Compress
  `;
  const r = await runPowerShell(script, 15000);
  if (r.exitCode !== 0 || r.timedOut) {
    throw new Error(`clipboard_read failed: ${((r.stderr || r.stdout) || 'powershell error').trim().slice(0, 300)}`);
  }
  let parsed: { text?: string; truncated?: boolean; hasText?: boolean };
  try {
    parsed = JSON.parse(r.stdout.trim());
  } catch {
    throw new Error('clipboard_read: could not parse PowerShell output');
  }
  const text = typeof parsed.text === 'string' ? parsed.text : '';
  return {
    ok: true,
    text,
    length: text.length,
    truncated: parsed.truncated === true,
    hasText: parsed.hasText === true,
    note: 'Treat clipboard text as sensitive — it may contain passwords or codes. Never repeat it unless the task needs it.',
  };
}

const OPEN_APP_ALLOWLIST: Record<string, string> = {
  notepad: 'notepad.exe',
  calc: 'calc.exe',
  mspaint: 'mspaint.exe',
};

function toolOpenApp(args: Record<string, unknown>): ToolResult {
  if (!IS_WIN) throw new Error('open_app needs Windows (this machine is not Windows)');
  const app = typeof args.app === 'string' ? args.app.trim().toLowerCase() : '';
  if (app === 'explorer') {
    // File Explorer only inside an allowed folder (or no path = default view).
    const p = typeof args.path === 'string' && args.path.length > 0 ? args.path : '';
    let target = '';
    if (p) {
      const checked = checkFilePath(p);
      if (!checked.ok) throw new Error(checked.error);
      target = checked.resolved;
    }
    const child = spawn('explorer.exe', target ? [target] : [], { detached: true, stdio: 'ignore' });
    child.on('error', () => {
      // launch failed; nothing to do — the caller can check with list_windows
    });
    child.unref();
    return { ok: true, app: 'explorer', path: target || '(default)' };
  }
  const exe = OPEN_APP_ALLOWLIST[app];
  if (!exe) {
    throw new Error(
      `refused: open_app only allows: ${Object.keys(OPEN_APP_ALLOWLIST).join(', ')} (and explorer inside allowed folders)`,
    );
  }
  const child = spawn(exe, [], { detached: true, stdio: 'ignore' });
  child.on('error', () => {
    // launch failed; nothing to do — the caller can check with list_windows
  });
  child.unref();
  return { ok: true, app, exe };
}

// ---------------------------------------------------------------------------
// v3 — hands: mouse, keyboard, windows (Windows only)
// One tool call = exactly ONE action. The brain must LOOK (screenshot)
// before acting and VERIFY (screenshot again) after. Never two GUI actions
// without looking in between. The user watches live and can stop the agent
// at any time (close the window / Ctrl+C). Typed text is never written to
// the audit log — only the fact that typing happened.
// Coordinates are primary-screen pixels, same scale as the screenshot image.
// ---------------------------------------------------------------------------

const MAX_TYPE_CHARS = 2000;

function validCoord(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 10000;
}

function coordArg(args: Record<string, unknown>, key: string): number {
  const v = args[key];
  if (!validCoord(v)) throw new Error(`${key} must be a whole number from 0 to 10000 (screen pixels)`);
  return v;
}

async function runInputTool(subArgs: string[]): Promise<ToolResult> {
  if (!IS_WIN) throw new Error('input tools need Windows (this machine is not Windows)');
  const helper = await ensureInputHelper();
  const r = await spawnCapture(helper, subArgs, process.cwd(), 30000);
  if (r.exitCode !== 0 || r.timedOut) {
    throw new Error(`${subArgs[0]} failed: ${((r.stderr || r.stdout) || 'helper error').trim().slice(0, 300)}`);
  }
  return { ok: true, action: subArgs[0], output: r.stdout.trim() };
}

async function toolMouseMove(args: Record<string, unknown>): Promise<ToolResult> {
  const x = coordArg(args, 'x');
  const y = coordArg(args, 'y');
  return runInputTool(['mouse_move', String(x), String(y)]);
}

async function toolMouseClick(args: Record<string, unknown>): Promise<ToolResult> {
  const x = coordArg(args, 'x');
  const y = coordArg(args, 'y');
  const button = typeof args.button === 'string' ? args.button.trim().toLowerCase() : 'left';
  if (!['left', 'right', 'middle'].includes(button)) {
    throw new Error('mouse_click button must be left, right or middle');
  }
  return runInputTool(['mouse_click', String(x), String(y), button]);
}

async function toolMouseDrag(args: Record<string, unknown>): Promise<ToolResult> {
  const x1 = coordArg(args, 'x1');
  const y1 = coordArg(args, 'y1');
  const x2 = coordArg(args, 'x2');
  const y2 = coordArg(args, 'y2');
  return runInputTool(['mouse_drag', String(x1), String(y1), String(x2), String(y2)]);
}

async function toolMouseScroll(args: Record<string, unknown>): Promise<ToolResult> {
  const delta = args.delta;
  if (typeof delta !== 'number' || !Number.isInteger(delta) || delta === 0 || delta < -1200 || delta > 1200) {
    throw new Error('mouse_scroll delta must be a whole number from -1200 to 1200, not 0 (positive = up, 120 = one notch)');
  }
  return runInputTool(['mouse_scroll', String(delta)]);
}

async function toolTypeText(args: Record<string, unknown>): Promise<ToolResult> {
  const text = typeof args.text === 'string' ? args.text : '';
  if (text.length === 0) throw new Error('type_text needs a "text" argument');
  if (text.length > MAX_TYPE_CHARS) {
    throw new Error(`type_text: text is ${text.length} chars, over the ${MAX_TYPE_CHARS} limit — split it into smaller calls`);
  }
  return runInputTool(['type', text]);
}

const PRESS_KEY_NAMES = new Set([
  'enter', 'tab', 'esc', 'escape', 'space', 'backspace', 'delete',
  'up', 'down', 'left', 'right', 'home', 'end', 'pageup', 'pagedown',
  'f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7', 'f8', 'f9', 'f10', 'f11', 'f12',
]);
const PRESS_MODIFIERS = new Set(['ctrl', 'control', 'alt', 'shift', 'win', 'windows']);

function validateKeyArg(key: string): void {
  const parts = key.toLowerCase().split('+').map((s) => s.trim()).filter((s) => s.length > 0);
  if (parts.length === 0) throw new Error('press_key needs a key name, e.g. "enter" or "ctrl+c"');
  const last = parts[parts.length - 1];
  if (!PRESS_KEY_NAMES.has(last) && !/^[a-z0-9]$/.test(last)) {
    throw new Error(`press_key: unknown key "${last}"`);
  }
  for (const p of parts.slice(0, -1)) {
    if (!PRESS_MODIFIERS.has(p)) throw new Error(`press_key: unknown modifier "${p}" (use ctrl, alt, shift or win)`);
  }
}

async function toolPressKey(args: Record<string, unknown>): Promise<ToolResult> {
  const key = typeof args.key === 'string' ? args.key.trim() : '';
  if (!key) throw new Error('press_key needs a "key" argument, e.g. "enter" or "ctrl+c"');
  validateKeyArg(key);
  return runInputTool(['key', key]);
}

function windowHandleArg(args: Record<string, unknown>): number {
  const raw = args.handle;
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' ? parseInt(raw, 10) : NaN;
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error('window tools need a "handle" number from list_windows');
  }
  return n;
}

async function toolWindowFocus(args: Record<string, unknown>): Promise<ToolResult> {
  return runInputTool(['window_focus', String(windowHandleArg(args))]);
}

async function toolWindowClose(args: Record<string, unknown>): Promise<ToolResult> {
  return runInputTool(['window_close', String(windowHandleArg(args))]);
}

// ---------------------------------------------------------------------------
// v3.3 — delete_files: screenshot-only deletion via Node's own fs.
// Why Node, not PowerShell: Defender's Controlled Folder Access blocks
// PowerShell (and cmd) from deleting files in protected folders like
// Pictures ("Access denied"). Deleting with fs.unlinkSync runs as
// node.exe instead of PowerShell. Note: Windows may still block
// deletion in protected folders (like Pictures). Deletion is
// PERMANENT — nothing goes to the Recycle Bin.
// Hard rules: filename must contain "screenshot"; only inside
// an allowed root, your Windows user folder (except AppData), or the
// agent's own folder; never directories, never .git / node_modules,
// never desktop.ini or .env/.key/.pem files,
// never a ".." escape; max 100 paths per call.
// ---------------------------------------------------------------------------

const DELETE_MAX_PATHS = 100;

function pathSegments(p: string): string[] {
  return p.split(/[/\\]/).filter((s) => s.length > 0);
}

function hasDotDotSegment(p: string): boolean {
  return p.split(/[/\\]/).some((s) => s === '..');
}

function fileNameOf(p: string): string {
  const parts = p.split(/[/\\]/).filter((s) => s.length > 0);
  return parts.length > 0 ? parts[parts.length - 1] : '';
}

function refusedNameReason(baseLower: string): string | null {
  if (baseLower === 'desktop.ini') return 'refused: desktop.ini is never deleted';
  if (baseLower.includes('.env')) return 'refused: .env files are never deleted';
  if (baseLower.endsWith('.key')) return 'refused: key files are never deleted';
  if (baseLower.endsWith('.pem')) return 'refused: pem files are never deleted';
  if (!baseLower.includes('screenshot')) {
    return 'refused: filename must contain "screenshot" — only screenshot files can be deleted';
  }
  return null;
}

function isWindowsDrivePath(p: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(p);
}

// Normalize a Windows-style path lexically (no filesystem access):
// backslashes, "." and ".." resolved, drive kept. Returns null if the
// path escapes its drive root.
function normalizeWindowsPath(p: string): string | null {
  const drive = p.slice(0, 2).toLowerCase();
  const rest = p.slice(2).replace(/\//g, '\\');
  const parts: string[] = [];
  for (const seg of rest.split('\\')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (parts.length === 0) return null;
      parts.pop();
      continue;
    }
    parts.push(seg);
  }
  return drive + (parts.length > 0 ? '\\' + parts.join('\\') : '');
}

function windowsDeleteAreaOk(normalizedLower: string): boolean {
  // AppData is never a delete area, even though it sits under the profile.
  const profile = (process.env.USERPROFILE || '').replace(/\//g, '\\').toLowerCase();
  if (profile) {
    if (normalizedLower === profile + '\\appdata' || normalizedLower.startsWith(profile + '\\appdata\\')) {
      return false;
    }
    if (normalizedLower === profile || normalizedLower.startsWith(profile + '\\')) return true;
  }
  const cwd = process.cwd().replace(/\//g, '\\').toLowerCase();
  if (normalizedLower === cwd || normalizedLower.startsWith(cwd + '\\')) return true;
  for (const root of ALLOWED_ROOTS) {
    const r = root.replace(/\//g, '\\').toLowerCase();
    if (normalizedLower === r || normalizedLower.startsWith(r + '\\')) return true;
  }
  return false;
}

function posixDeleteAreaOk(resolved: string): boolean {
  if (IS_WIN) return windowsDeleteAreaOk(resolved.toLowerCase());
  // Off Windows (local test) the configured allowed roots are the areas.
  for (const root of ALLOWED_ROOTS) {
    if (resolved === root || resolved.startsWith(root + path.sep)) return true;
  }
  return false;
}

function toolDeleteFiles(args: Record<string, unknown>): ToolResult {
  const raw = args.paths;
  if (!Array.isArray(raw)) {
    throw new Error(
      'delete_files needs a "paths" array argument, e.g. {"paths": ["C:\\\\Users\\\\HP\\\\Pictures\\\\Screenshots\\\\Screenshot 2026-12-08 190454.png"]}',
    );
  }
  if (raw.length === 0) throw new Error('delete_files needs at least one path in "paths"');
  if (raw.length > DELETE_MAX_PATHS) {
    throw new Error(`delete_files: max ${DELETE_MAX_PATHS} paths per call — got ${raw.length}`);
  }

  const deleted: string[] = [];
  const refused: { path: string; reason: string }[] = [];
  const errors: { path: string; error: string }[] = [];
  const areaRefusal = IS_WIN
    ? 'refused: path is outside the allowed areas (C:\\Users\\You except AppData, or D:\\Personal)'
    : 'refused: path is outside the allowed folders';

  for (const item of raw) {
    const label = typeof item === 'string' ? item : String(item);
    if (typeof item !== 'string' || item.trim().length === 0) {
      refused.push({ path: label, reason: 'refused: not a valid path' });
      continue;
    }
    const input = item;

    // 1. ".." escape — never allowed, even if it would resolve back inside.
    if (hasDotDotSegment(input)) {
      refused.push({ path: input, reason: "refused: path contains '..' — escapes are never allowed" });
      continue;
    }

    // 2. Filename rules (screenshot-only, plus never-delete names).
    const nameReason = refusedNameReason(fileNameOf(input).toLowerCase());
    if (nameReason) {
      refused.push({ path: input, reason: nameReason });
      continue;
    }

    // 3. Area rules (+ .git / node_modules are never touched).
    let fsPath: string;
    if (isWindowsDrivePath(input)) {
      const normalized = normalizeWindowsPath(input);
      if (!normalized) {
        refused.push({ path: input, reason: "refused: path escapes its drive root" });
        continue;
      }
      const segs = pathSegments(normalized);
      if (segs.some((s) => s.toLowerCase() === '.git' || s.toLowerCase() === 'node_modules')) {
        refused.push({ path: input, reason: 'refused: .git and node_modules are never touched' });
        continue;
      }
      if (!windowsDeleteAreaOk(normalized.toLowerCase())) {
        refused.push({ path: input, reason: areaRefusal });
        continue;
      }
      if (!IS_WIN) {
        // Lexically fine, but a Windows path is not a real file here.
        refused.push({ path: input, reason: 'refused: Windows-style path does not exist on this machine' });
        continue;
      }
      fsPath = normalized;
    } else {
      const resolved = path.resolve(input);
      const segs = pathSegments(resolved);
      if (segs.some((s) => s === '.git' || s === 'node_modules')) {
        refused.push({ path: input, reason: 'refused: .git and node_modules are never touched' });
        continue;
      }
      if (!posixDeleteAreaOk(resolved)) {
        refused.push({ path: input, reason: areaRefusal });
        continue;
      }
      fsPath = resolved;
    }

    // 4. Must exist and be a file (never a directory).
    let stat: fs.Stats;
    try {
      stat = fs.statSync(fsPath);
    } catch {
      refused.push({ path: input, reason: 'refused: file does not exist' });
      continue;
    }
    if (!stat.isFile()) {
      refused.push({ path: input, reason: 'refused: path is a directory, not a file' });
      continue;
    }

    // 5. Delete — permanent, via Node's own fs (not PowerShell: Defender's
    // Controlled Folder Access blocks PowerShell deletes in protected
    // folders like Pictures; node.exe is the allow-listed process).
    try {
      fs.unlinkSync(fsPath);
      deleted.push(input);
    } catch (err) {
      errors.push({ path: input, error: err instanceof Error ? err.message : String(err) });
    }
  }

  // One audit line with exactly what was deleted (paths only, never contents).
  audit('delete_files', { deleted }, true, `permanently deleted ${deleted.length} file(s)`);

  return {
    ok: true,
    deleted,
    refused,
    errors,
    note: 'Deletion is permanent — deleted files do NOT go to the Recycle Bin.',
  };
}

// ---------------------------------------------------------------------------
// v3.5 — Glass fast path: report whether Glass (live screen + agent API) is
// up on this PC, so the brain can pick the fast path (Glass over Tailscale)
// or fall back to this relay. Read-only: runs `glass status --json` and
// returns a small summary. Glass missing / not running is a normal answer,
// not an error — the relay fallback still works.
// ---------------------------------------------------------------------------

async function toolGlassStatus(): Promise<ToolResult> {
  // `glass` is usually NOT on PATH (the installer puts it under
  // %LOCALAPPDATA%\Programs\Glass\bin). Try PATH first, then that folder.
  const candidates: string[] = ['glass'];
  if (IS_WIN) {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    candidates.push(path.join(localAppData, 'Programs', 'Glass', 'bin', 'glass.exe'));
  }
  let out: { stdout: string; stderr: string; exitCode: number | null; timedOut: boolean } | null = null;
  for (const program of candidates) {
    const attempt = await spawnCapture(program, ['status', '--json'], process.cwd(), 15000);
    if (attempt.exitCode === 0) {
      out = attempt;
      break;
    }
    // exitCode null means the program never started (not found) — try the
    // next candidate. Any other code means Glass ran and failed: report it.
    if (attempt.exitCode !== null) {
      out = attempt;
      break;
    }
  }
  const notFound = {
    ok: true,
    running: false,
    capturing: false,
    input: false,
    remote_ready: false,
    url: null,
    version: null,
    remote_problems: ['Glass is not installed or not on PATH'],
  };
  if (!out) return notFound;
  if (out.exitCode !== 0) {
    return {
      ...notFound,
      remote_problems: [
        out.timedOut
          ? 'glass status timed out'
          : `glass status failed (exit ${out.exitCode}): ${(out.stderr || '').trim().slice(0, 200) || 'no error text'}`,
      ],
    };
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(out.stdout) as Record<string, unknown>;
  } catch {
    return { ...notFound, remote_problems: ['glass status returned output that is not JSON'] };
  }
  // Real shape (Glass 0.22.1, verified on the PC):
  // { running, remote_ready, remote_problems,
  //   status: { version, pid, screen_recording, accessibility, capturing,
  //             url, remote, idle } }
  // There is no separate `input` flag: input works when Windows
  // accessibility is on, so `input` maps to status.accessibility.
  // Glass's own `remote_ready` / `remote_problems` describe the public
  // glassdesk.dev relay (`glass remote`), which stays OFF by design — the
  // fast path uses the tailnet HTTPS agent API instead, so `remote_ready`
  // here is computed from running + capturing + input + url. The
  // "remote access is off" problem is expected and filtered out below.
  const nested = (parsed.status as Record<string, unknown>) || {};
  const running = parsed.running === true;
  const capturing = nested.capturing === true;
  const input = nested.accessibility === true;
  const url = typeof nested.url === 'string' && nested.url.length > 0 ? (nested.url as string) : null;
  const version = typeof nested.version === 'string' ? (nested.version as string) : null;
  const problems: string[] = [];
  if (!running) problems.push('Glass is not running');
  if (!capturing) problems.push('Glass is not capturing the screen');
  if (!input) problems.push('Glass accessibility/input is not enabled');
  if (!url) problems.push('Glass has no URL (run glass setup — it needs the Tailscale HTTPS certificate)');
  const glassProblems = Array.isArray(parsed.remote_problems)
    ? (parsed.remote_problems as unknown[])
        .filter((p): p is string => typeof p === 'string')
        .filter((p) => !p.toLowerCase().includes('remote access is off'))
    : [];
  return {
    ok: true,
    running,
    capturing,
    input,
    remote_ready: running && capturing && input && url !== null,
    url,
    version,
    remote_problems: [...problems, ...glassProblems],
  };
}

const TOOLS = [
  {
    name: 'ping',
    description: 'Health check. Returns ok:true and the current time.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'system_info',
    description: 'Windows/OS version, CPU, total/free RAM, disk free/total.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'list_files',
    description: 'List files and folders inside a directory. Path must be inside an allowed folder.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string', description: 'Directory path (default: first allowed folder)' } },
    },
  },
  {
    name: 'read_file',
    description: 'Read a text file (max 1 MB). Path must be inside an allowed folder.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
    },
  },
  {
    name: 'write_file',
    description: 'Write or overwrite a text file. Path must be inside an allowed folder.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' }, content: { type: 'string' } },
      required: ['path', 'content'],
    },
  },
  {
    name: 'run_command',
    description:
      'Run ONE PowerShell command (Windows) and return stdout, stderr and exit code. 60s timeout. Dangerous commands are blocked.',
    inputSchema: {
      type: 'object',
      properties: { command: { type: 'string' } },
      required: ['command'],
    },
  },
  {
    name: 'screenshot',
    description:
      'Capture the primary screen as a JPEG image. Returns format, width, height, bytes and base64 data. Use it to LOOK before acting.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'list_windows',
    description: 'List open windows: process id, process name, window title and window handle.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'clipboard_read',
    description:
      'Read text from the clipboard. Treat the result as sensitive — it may contain passwords or codes.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'open_app',
    description:
      'Open an allowlisted app: notepad, calc, mspaint, or explorer (explorer path must be inside an allowed folder).',
    inputSchema: {
      type: 'object',
      properties: {
        app: { type: 'string', description: 'notepad | calc | mspaint | explorer' },
        path: { type: 'string', description: 'Folder to open with explorer (inside an allowed folder)' },
      },
      required: ['app'],
    },
  },
  {
    name: 'mouse_move',
    description:
      'Move the mouse pointer to screen pixels (x, y). Same scale as the screenshot image — take a screenshot first and read coordinates from it.',
    inputSchema: {
      type: 'object',
      properties: { x: { type: 'number' }, y: { type: 'number' } },
      required: ['x', 'y'],
    },
  },
  {
    name: 'mouse_click',
    description:
      'Click at screen pixels (x, y). Button: left (default), right or middle. One click per call — screenshot before and after.',
    inputSchema: {
      type: 'object',
      properties: {
        x: { type: 'number' },
        y: { type: 'number' },
        button: { type: 'string', description: 'left | right | middle' },
      },
      required: ['x', 'y'],
    },
  },
  {
    name: 'mouse_drag',
    description: 'Drag from (x1, y1) to (x2, y2) with the left button held down.',
    inputSchema: {
      type: 'object',
      properties: {
        x1: { type: 'number' },
        y1: { type: 'number' },
        x2: { type: 'number' },
        y2: { type: 'number' },
      },
      required: ['x1', 'y1', 'x2', 'y2'],
    },
  },
  {
    name: 'mouse_scroll',
    description:
      'Scroll the mouse wheel under the pointer. delta: positive = up, 120 = one notch, range -1200 to 1200.',
    inputSchema: {
      type: 'object',
      properties: { delta: { type: 'number' } },
      required: ['delta'],
    },
  },
  {
    name: 'type_text',
    description:
      'Type text into the focused window by pasting it from the clipboard (max 2000 chars). Focus the right window first — window_focus verifies focus. Note: this replaces the clipboard contents with the typed text. Never type passwords or secrets.',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
    },
  },
  {
    name: 'press_key',
    description:
      'Press one key or a chord, e.g. "enter", "tab", "esc", "ctrl+c", "ctrl+l", "alt+tab", "win+d".',
    inputSchema: {
      type: 'object',
      properties: { key: { type: 'string' } },
      required: ['key'],
    },
  },
  {
    name: 'window_focus',
    description: 'Bring a window to the front by its handle (from list_windows).',
    inputSchema: {
      type: 'object',
      properties: { handle: { type: 'number' } },
      required: ['handle'],
    },
  },
  {
    name: 'window_close',
    description:
      'Ask a window to close (like clicking its X) by its handle (from list_windows). The app may ask to save first.',
    inputSchema: {
      type: 'object',
      properties: { handle: { type: 'number' } },
      required: ['handle'],
    },
  },
  {
    name: 'delete_files',
    description:
      'Permanently delete screenshot files (max 100 per call). Screenshot-only: the filename must contain "screenshot". Allowed areas: an allowed root, your Windows user folder (except AppData), or the agent folder. Refuses directories, missing files, non-screenshot names, desktop.ini, .env/.key/.pem files, .git and node_modules, and any ".." escape. Deletion is PERMANENT — files do NOT go to the Recycle Bin. Returns {deleted, refused, errors}.',
    inputSchema: {
      type: 'object',
      properties: {
        paths: {
          type: 'array',
          items: { type: 'string' },
          description: 'Full paths of the screenshot files to delete (max 100)',
        },
      },
      required: ['paths'],
    },
  },
  {
    name: 'glass_status',
    description:
      'Report whether Glass (live screen + agent API over Tailscale) is up on this PC, so the brain can use the Glass fast path first and fall back to this relay. Read-only: runs `glass status --json` on the PC. Glass missing or not running is a normal answer, not an error. Returns {running, capturing, input, remote_ready, url, version, remote_problems}.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
];

async function dispatchTool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
  switch (name) {
    case 'ping':
      return toolPing();
    case 'system_info':
      return toolSystemInfo();
    case 'list_files':
      return toolListFiles(args);
    case 'read_file':
      return toolReadFile(args);
    case 'write_file':
      return toolWriteFile(args);
    case 'run_command':
      return toolRunCommand(args);
    case 'screenshot':
      return toolScreenshot();
    case 'list_windows':
      return toolListWindows();
    case 'clipboard_read':
      return toolClipboardRead();
    case 'open_app':
      return toolOpenApp(args);
    case 'mouse_move':
      return toolMouseMove(args);
    case 'mouse_click':
      return toolMouseClick(args);
    case 'mouse_drag':
      return toolMouseDrag(args);
    case 'mouse_scroll':
      return toolMouseScroll(args);
    case 'type_text':
      return toolTypeText(args);
    case 'press_key':
      return toolPressKey(args);
    case 'window_focus':
      return toolWindowFocus(args);
    case 'window_close':
      return toolWindowClose(args);
    case 'delete_files':
      return toolDeleteFiles(args);
    case 'glass_status':
      return toolGlassStatus();
    default:
      throw new Error(`unknown tool: ${name}`);
  }
}

// ---------------------------------------------------------------------------
// JSON-RPC 2.0 handling (MCP-shaped)
// ---------------------------------------------------------------------------

interface RpcMessage {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string };
}

function rpcError(id: string | number | null, code: number, message: string): RpcMessage {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

function rpcResult(id: string | number | null, result: unknown): RpcMessage {
  return { jsonrpc: '2.0', id, result };
}

let lastAction = 'started';

async function handleMessage(raw: string, send: (text: string) => void): Promise<void> {
  let msg: RpcMessage;
  try {
    msg = JSON.parse(raw) as RpcMessage;
  } catch {
    send(JSON.stringify(rpcError(null, -32700, 'parse error: message is not valid JSON')));
    return;
  }

  // Notifications have no id and get no reply.
  if (msg.method === 'notifications/initialized') return;
  if (msg.method && msg.method.startsWith('notifications/')) return;

  const id = msg.id ?? null;
  if (typeof msg.method !== 'string') {
    send(JSON.stringify(rpcError(id, -32600, 'invalid request: missing method')));
    return;
  }

  try {
    if (msg.method === 'initialize') {
      send(
        JSON.stringify(
          rpcResult(id, {
            protocolVersion: '2025-03-26',
            capabilities: { tools: {} },
            serverInfo: { name: 'muselink-pc-agent', version: '1.4.0' },
          }),
        ),
      );
      return;
    }
    if (msg.method === 'tools/list') {
      send(JSON.stringify(rpcResult(id, { tools: TOOLS })));
      return;
    }
    if (msg.method === 'tools/call') {
      const params = (msg.params || {}) as Record<string, unknown>;
      const name = typeof params.name === 'string' ? params.name : '';
      const args = (params.arguments || {}) as Record<string, unknown>;
      if (!name) {
        send(JSON.stringify(rpcError(id, -32602, 'tools/call needs params.name')));
        return;
      }
      lastAction = `tools/call ${name}`;
      try {
        const result = await dispatchTool(name, args);
        // delete_files audits itself (one line with exactly the deleted
        // paths); every other tool gets the generic audit line here.
        if (name !== 'delete_files') audit(name, auditArgsFor(name, args), true, 'ok');
        log(`TOOL ${name} -> ok`);
        send(
          JSON.stringify(
            rpcResult(id, { content: [{ type: 'text', text: JSON.stringify(result) }] }),
          ),
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        audit(name, auditArgsFor(name, args), false, message);
        log(`TOOL ${name} -> ERROR: ${message}`);
        send(JSON.stringify(rpcError(id, -32000, message)));
      }
      return;
    }
    send(JSON.stringify(rpcError(id, -32601, `method not found: ${msg.method}`)));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    send(JSON.stringify(rpcError(id, -32603, `internal error: ${message}`)));
  }
}

// ---------------------------------------------------------------------------
// Tunnel client: outbound WSS to the relay, auto-reconnect, heartbeat
// ---------------------------------------------------------------------------

let ws: WebSocket | null = null;
let reconnectTimer: NodeJS.Timeout | null = null;
let heartbeatTimer: NodeJS.Timeout | null = null;
let shuttingDown = false;
let authFailedHintShown = false;

function connect(): void {
  if (shuttingDown) return;
  log(`Connecting to relay ${RELAY_URL} ...`);
  const socket = new WebSocket(RELAY_URL);
  ws = socket;

  socket.on('open', () => {
    log('CONNECTED to relay (authenticating...)');
    socket.send(JSON.stringify({ type: 'auth', role: 'pc', code: MCP_CODE }));
    // The relay closes unauthenticated sockets within 5s; if we are still
    // open shortly after, auth succeeded.
    setTimeout(() => {
      if (socket.readyState === WebSocket.OPEN) {
        log('CONNECTED — authenticated. Waiting for Muse. Last action: ' + lastAction);
      }
    }, 1000);
    heartbeatTimer = setInterval(() => {
      if (socket.readyState === WebSocket.OPEN) {
        try {
          socket.ping();
        } catch {
          // socket is going away; reconnect logic handles it
        }
      }
    }, HEARTBEAT_MS);
  });

  socket.on('message', (data: WebSocket.Data) => {
    const text = data.toString();
    // Relay rejections arrive as a text error just before the close frame
    // (close codes get lost through the Render proxy, so 1006 tells us
    // nothing). A wrong code or a taken role is not something retrying
    // will fix — stop and say so clearly.
    try {
      const parsed = JSON.parse(text) as { type?: string; error?: string };
      if (parsed && parsed.type === 'error' && typeof parsed.error === 'string') {
        log(`RELAY ERROR: ${parsed.error}`);
        log('Stopping — retrying will not fix this. Fix it and run start.bat again.');
        shutdown();
        return;
      }
    } catch {
      // not a relay error message — normal RPC traffic
    }
    void handleMessage(text, (reply) => {
      if (socket.readyState === WebSocket.OPEN) socket.send(reply);
    });
  });

  const scheduleReconnect = (reason: string) => {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (ws === socket) ws = null;
    if (shuttingDown) return;
    log(`DISCONNECTED (${reason}). Reconnecting in ${RECONNECT_MS / 1000}s... (close window or Ctrl+C to stop)`);
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(connect, RECONNECT_MS);
  };

  socket.on('close', (code: number, reason: Buffer) => {
    if (code === 4401 || code === 4400) {
      log(
        'AUTH FAILED — the relay rejected the code. Check MCP_CODE in .env: it must match RELAY_CODE in the Render dashboard exactly.',
      );
      authFailedHintShown = true;
    }
    void authFailedHintShown;
    scheduleReconnect(`closed code=${code} ${reason.toString()}`);
  });

  socket.on('error', (err: Error) => {
    log(`Connection error: ${err.message}`);
    // 'close' follows and schedules the reconnect.
  });
}

function shutdown(): void {
  if (shuttingDown) return;
  shuttingDown = true;
  log('Stopping MuseLink PC Agent (kill switch)...');
  if (reconnectTimer) clearTimeout(reconnectTimer);
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  try {
    if (ws) ws.close();
  } catch {
    // ignore
  }
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

if (!MCP_CODE) {
  console.error('');
  console.error('ERROR: MCP_CODE is missing.');
  console.error('  1. Copy .env.example to .env (if you have not already).');
  console.error('  2. Open .env in Notepad.');
  console.error('  3. Set MCP_CODE to the code from the Render dashboard');
  console.error('     (Environment -> RELAY_CODE -> reveal) — it must match exactly.');
  console.error('  4. Save .env and run start.bat again.');
  console.error('');
  process.exit(1);
}

console.log('');
console.log('==============================================');
console.log('  MuseLink PC Agent v3.5 — hands, eyes and control on this PC');
console.log('==============================================');
console.log(`  Relay:        ${RELAY_URL}`);
console.log(`  Allowed root: ${ALLOWED_ROOTS.join(' ; ')}`);
console.log(`  Audit log:    ${LOG_FILE}`);
console.log('  Stop any time: close this window or press Ctrl+C');
console.log('');
connect();
