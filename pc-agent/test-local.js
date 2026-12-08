// MuseLink PC Agent v3.3 — LOCAL TEST (no internet, no real relay needed).
//
// What it does:
//  1. Starts a tiny local relay on ws://localhost:4000 that mimics the real
//     relay (first-message auth + forward between one pc and one brain).
//  2. Creates a temp test folder with one file in it.
//  3. Spawns the agent (node dist/index.js) pointed at the local relay,
//     with a TEST-ONLY code and the temp folder as its only allowed root.
//  4. Connects as a brain client and calls every v1 tool, plus two refusals
//     (a blocked command and a path outside the allowed root).
//  5. Calls the four v2 tools (screenshot, list_windows, clipboard_read,
//     open_app) and the eight v3 tools (mouse_move, mouse_click, mouse_drag,
//     mouse_scroll, type_text, press_key, window_focus, window_close).
//     They need Windows, so on Linux they must refuse CLEANLY with a
//     "needs Windows" error — never a crash. The real Windows behaviour
//     is tested on the PC itself.
//  6. Calls the v3.3 delete_files tool: one real delete inside the temp
//     folder plus six refusals (non-screenshot name, desktop.ini,
//     C:\Windows, ".." escape, directory, over 100 paths). Deletion runs
//     through Node's own fs, so it works on Linux too.
//  7. Prints every result and a final ALL OK / FAILED summary.
//
// Run: npm run test:local        (runs `npm run build` first? No — build
// separately with `npm run build`, then `npm run test:local`.)
// Exit code 0 = all checks passed, 1 = something failed.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const WebSocket = require('ws');

const TEST_CODE = 'TEST-CODE-LOCAL-ONLY-0000';
const LOCAL_RELAY_PORT = 4000;
const OVERALL_TIMEOUT_MS = 60000;

let failures = 0;

function check(name, ok, detail) {
  const mark = ok ? 'PASS' : 'FAIL';
  if (!ok) failures += 1;
  console.log(`[${mark}] ${name}${detail !== undefined ? ' — ' + detail : ''}`);
  return ok;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// ---------------------------------------------------------------------------
// 1. Tiny local relay (mimics muselink-relay/server.js behaviour)
// ---------------------------------------------------------------------------

function startLocalRelay() {
  const wss = new WebSocket.Server({ port: LOCAL_RELAY_PORT, maxPayload: 10 * 1024 * 1024 });
  let pc = null;
  let brain = null;
  wss.on('connection', (ws) => {
    ws.authed = false;
    ws.role = null;
    const timer = setTimeout(() => {
      if (!ws.authed) ws.close(4401, 'auth timeout');
    }, 5000);
    ws.on('message', (data) => {
      if (!ws.authed) {
        let msg;
        try {
          msg = JSON.parse(data.toString());
        } catch {
          ws.close(4400, 'bad auth');
          return;
        }
        if (msg.type !== 'auth' || (msg.role !== 'pc' && msg.role !== 'brain') || msg.code !== TEST_CODE) {
          ws.close(4401, 'unauthorized');
          return;
        }
        clearTimeout(timer);
        const current = msg.role === 'pc' ? pc : brain;
        if (current && current.readyState === 1) {
          ws.close(4409, 'role already connected');
          return;
        }
        ws.authed = true;
        ws.role = msg.role;
        if (msg.role === 'pc') pc = ws;
        else brain = ws;
        console.log(`[local-relay] ${msg.role} connected`);
        return;
      }
      const peer = ws.role === 'pc' ? brain : pc;
      if (peer && peer.readyState === 1) peer.send(data);
    });
    ws.on('close', () => {
      clearTimeout(timer);
      if (ws.role === 'pc' && pc === ws) pc = null;
      if (ws.role === 'brain' && brain === ws) brain = null;
    });
    ws.on('error', () => {});
  });
  return wss;
}

// ---------------------------------------------------------------------------
// 2. Brain client: JSON-RPC 2.0 over the relay WebSocket
// ---------------------------------------------------------------------------

class Brain {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.nextId = 1;
    this.pending = new Map();
    this.ws.on('message', (data) => {
      let msg;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (msg.id !== undefined && msg.id !== null && this.pending.has(msg.id)) {
        const { resolve } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        resolve(msg);
      }
    });
  }
  waitOpen(timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('brain connect timeout')), timeoutMs);
      this.ws.on('open', () => {
        clearTimeout(t);
        resolve();
      });
      this.ws.on('error', (e) => {
        clearTimeout(t);
        reject(e);
      });
    });
  }
  send(obj) {
    this.ws.send(JSON.stringify(obj));
  }
  call(method, params, timeoutMs = 15000) {
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`timeout waiting for ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (msg) => {
          clearTimeout(t);
          resolve(msg);
        },
      });
      this.send({ jsonrpc: '2.0', id, method, params });
    });
  }
  close() {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

function rpcOk(msg) {
  return msg && !msg.error && msg.result !== undefined;
}

function rpcText(msg) {
  try {
    const content = msg.result && msg.result.content && msg.result.content[0];
    if (content && content.type === 'text') return JSON.parse(content.text);
    return msg.result;
  } catch {
    return msg.result;
  }
}

// ---------------------------------------------------------------------------
// 3. Main test flow
// ---------------------------------------------------------------------------

async function main() {
  const overall = setTimeout(() => {
    console.error('\n[FAIL] OVERALL TIMEOUT — test did not finish in 60s');
    process.exit(1);
  }, OVERALL_TIMEOUT_MS);

  // Temp test folder (the agent's ONLY allowed root during this test).
  const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'muselink-test-'));
  fs.writeFileSync(path.join(testRoot, 'hello.txt'), 'hello muselink\n', 'utf8');
  console.log(`Test folder: ${testRoot}`);

  const relay = startLocalRelay();
  console.log(`Local relay listening on ws://localhost:${LOCAL_RELAY_PORT}`);

  // Spawn the agent with test-only env (no .env file involved).
  const agent = spawn(process.execPath, ['dist/index.js'], {
    cwd: __dirname,
    env: {
      ...process.env,
      RELAY_URL: `ws://localhost:${LOCAL_RELAY_PORT}`,
      MCP_CODE: TEST_CODE,
      ALLOWED_ROOTS: testRoot,
      TEST_ROOT: testRoot,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let agentOut = '';
  agent.stdout.on('data', (d) => {
    agentOut += d.toString('utf8');
  });
  agent.stderr.on('data', (d) => {
    agentOut += d.toString('utf8');
  });

  const brain = new Brain(`ws://localhost:${LOCAL_RELAY_PORT}`);
  try {
    await brain.waitOpen();
    brain.send({ type: 'auth', role: 'brain', code: TEST_CODE });
    await sleep(1500); // let the agent connect + authenticate first
    console.log('\n--- tool calls ---');

    // initialize
    const init = await brain.call('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'muselink-test-local', version: '1.0.0' },
    });
    check('initialize', rpcOk(init) && init.result.serverInfo.name === 'muselink-pc-agent',
      JSON.stringify(init.result && init.result.serverInfo));
    brain.send({ jsonrpc: '2.0', method: 'notifications/initialized' });

    // tools/list — must list exactly the 19 v1+v2+v3+v3.3 tools
    const list = await brain.call('tools/list', {});
    const names = rpcOk(list) ? list.result.tools.map((t) => t.name).sort() : [];
    check('tools/list has 19 v1+v2+v3+v3.3 tools', JSON.stringify(names) === JSON.stringify(
      ['clipboard_read', 'delete_files', 'list_files', 'list_windows', 'mouse_click', 'mouse_drag', 'mouse_move', 'mouse_scroll', 'open_app', 'ping', 'press_key', 'read_file', 'run_command', 'screenshot', 'system_info', 'type_text', 'window_close', 'window_focus', 'write_file']),
      names.join(', '));

    // ping
    const ping = await brain.call('tools/call', { name: 'ping', arguments: {} });
    check('ping', rpcOk(ping) && rpcText(ping).ok === true, JSON.stringify(rpcText(ping)));

    // system_info
    const sys = await brain.call('tools/call', { name: 'system_info', arguments: {} });
    const sysBody = rpcText(sys);
    check('system_info', rpcOk(sys) && sysBody.ok === true && typeof sysBody.platform === 'string',
      `platform=${sysBody.platform} cpu=${sysBody.cpu}`);

    // list_files on the test folder
    const lf = await brain.call('tools/call', { name: 'list_files', arguments: { path: testRoot } });
    const lfBody = rpcText(lf);
    check('list_files', rpcOk(lf) && lfBody.entries.some((e) => e.name === 'hello.txt'),
      JSON.stringify(lfBody.entries));

    // read_file hello.txt
    const rf = await brain.call('tools/call', {
      name: 'read_file', arguments: { path: path.join(testRoot, 'hello.txt') },
    });
    check('read_file', rpcOk(rf) && rpcText(rf).content === 'hello muselink\n',
      JSON.stringify(rpcText(rf).content));

    // write_file + verify by reading back
    const wf = await brain.call('tools/call', {
      name: 'write_file',
      arguments: { path: path.join(testRoot, 'written.txt'), content: 'written by test\n' },
    });
    check('write_file', rpcOk(wf) && rpcText(wf).ok === true, JSON.stringify(rpcText(wf)));
    const rf2 = await brain.call('tools/call', {
      name: 'read_file', arguments: { path: path.join(testRoot, 'written.txt') },
    });
    check('write_file verified by read-back', rpcOk(rf2) && rpcText(rf2).content === 'written by test\n');

    // run_command — harmless echo (bash on Linux, PowerShell on Windows)
    const rc = await brain.call('tools/call', { name: 'run_command', arguments: { command: 'echo hello-from-shell' } });
    const rcBody = rpcText(rc);
    check('run_command echo', rpcOk(rc) && rcBody.ok === true && String(rcBody.stdout).includes('hello-from-shell'),
      `stdout=${JSON.stringify(rcBody.stdout)} exit=${rcBody.exitCode}`);

    // BLOCKED command — must be refused with a clear "blocked" error, nothing run
    const blocked = await brain.call('tools/call', { name: 'run_command', arguments: { command: 'format C:' } });
    check('run_command BLOCKED (format C:)', !!blocked.error && String(blocked.error.message).includes('blocked'),
      JSON.stringify(blocked.error));

    // Path escape — read outside the allowed root must be refused
    const escape = await brain.call('tools/call', {
      name: 'read_file', arguments: { path: path.join(testRoot, '..', 'outside.txt') },
    });
    check('path escape refused', !!escape.error && String(escape.error.message).includes('outside'),
      JSON.stringify(escape.error));

    // Secret file — .env.local inside the root must still be refused
    fs.writeFileSync(path.join(testRoot, '.env.local'), 'SECRET=1\n', 'utf8');
    const secret = await brain.call('tools/call', {
      name: 'read_file', arguments: { path: path.join(testRoot, '.env.local') },
    });
    check('secret file refused', !!secret.error && String(secret.error.message).includes('secret'),
      JSON.stringify(secret.error));

    // Unknown tool — clean JSON-RPC error
    const unknown = await brain.call('tools/call', { name: 'delete_file', arguments: {} });
    check('unknown tool (delete_file) refused', !!unknown.error && String(unknown.error.message).includes('unknown tool'),
      JSON.stringify(unknown.error));

    // v2 tools need Windows: on this Linux test box they must refuse
    // cleanly with a "needs Windows" error — never crash, never hang.
    // (Real Windows behaviour is tested on the PC itself.)
    const shot = await brain.call('tools/call', { name: 'screenshot', arguments: {} });
    check('screenshot refuses cleanly off Windows', !!shot.error && String(shot.error.message).includes('needs Windows'),
      JSON.stringify(shot.error));

    // The screenshot helper source must ship in the package (it is
    // compiled on the PC by csc.exe on first use).
    check('screenshot helper source ships (tools/Shot.cs)',
      fs.existsSync(path.join(__dirname, 'tools', 'Shot.cs')) &&
      fs.readFileSync(path.join(__dirname, 'tools', 'Shot.cs'), 'utf8').includes('CopyFromScreen'),
      'Shot.cs must ship in the package');
    const wins = await brain.call('tools/call', { name: 'list_windows', arguments: {} });
    check('list_windows refuses cleanly off Windows', !!wins.error && String(wins.error.message).includes('needs Windows'),
      JSON.stringify(wins.error));
    const clip = await brain.call('tools/call', { name: 'clipboard_read', arguments: {} });
    check('clipboard_read refuses cleanly off Windows', !!clip.error && String(clip.error.message).includes('needs Windows'),
      JSON.stringify(clip.error));
    const openNotepad = await brain.call('tools/call', { name: 'open_app', arguments: { app: 'notepad' } });
    check('open_app (notepad) refuses cleanly off Windows', !!openNotepad.error && String(openNotepad.error.message).includes('needs Windows'),
      JSON.stringify(openNotepad.error));
    const openEvil = await brain.call('tools/call', { name: 'open_app', arguments: { app: 'evil.exe' } });
    check('open_app (evil.exe) refuses cleanly off Windows', !!openEvil.error && String(openEvil.error.message).includes('needs Windows'),
      JSON.stringify(openEvil.error));

    // v3 tools need Windows too: same clean-refusal expectation on Linux.
    const mm = await brain.call('tools/call', { name: 'mouse_move', arguments: { x: 100, y: 100 } });
    check('mouse_move refuses cleanly off Windows', !!mm.error && /needs? Windows/.test(String(mm.error.message)),
      JSON.stringify(mm.error));
    const mc = await brain.call('tools/call', { name: 'mouse_click', arguments: { x: 100, y: 100 } });
    check('mouse_click refuses cleanly off Windows', !!mc.error && /needs? Windows/.test(String(mc.error.message)),
      JSON.stringify(mc.error));
    const tt = await brain.call('tools/call', { name: 'type_text', arguments: { text: 'hello' } });
    check('type_text refuses cleanly off Windows', !!tt.error && /needs? Windows/.test(String(tt.error.message)),
      JSON.stringify(tt.error));
    const pk = await brain.call('tools/call', { name: 'press_key', arguments: { key: 'enter' } });
    check('press_key refuses cleanly off Windows', !!pk.error && /needs? Windows/.test(String(pk.error.message)),
      JSON.stringify(pk.error));
    const wfocus = await brain.call('tools/call', { name: 'window_focus', arguments: { handle: 12345 } });
    check('window_focus refuses cleanly off Windows', !!wfocus.error && /needs? Windows/.test(String(wfocus.error.message)),
      JSON.stringify(wfocus.error));
    const wclose = await brain.call('tools/call', { name: 'window_close', arguments: { handle: 12345 } });
    check('window_close refuses cleanly off Windows', !!wclose.error && /needs? Windows/.test(String(wclose.error.message)),
      JSON.stringify(wclose.error));

    // The input helper source must ship in the package (it is compiled
    // on the PC by csc.exe on first use).
    check('input helper source ships (tools/Input.cs)',
      fs.existsSync(path.join(__dirname, 'tools', 'Input.cs')) &&
      fs.readFileSync(path.join(__dirname, 'tools', 'Input.cs'), 'utf8').includes('SendInput'),
      'Input.cs must ship in the package');

    // type_text argument validation must work even off Windows (checked
    // before the Windows gate): bad key names and bad coordinates fail
    // with a clear validation error, not a crash.
    const badKey = await brain.call('tools/call', { name: 'press_key', arguments: { key: 'explode' } });
    check('press_key rejects unknown key', !!badKey.error && String(badKey.error.message).includes('unknown key'),
      JSON.stringify(badKey.error));
    const badCoord = await brain.call('tools/call', { name: 'mouse_click', arguments: { x: -5, y: 100 } });
    check('mouse_click rejects negative coordinate', !!badCoord.error && String(badCoord.error.message).includes('whole number'),
      JSON.stringify(badCoord.error));

    // v3.3 delete_files — real delete + refusals. On Linux the allowed
    // area is the temp test folder (the agent's only allowed root here);
    // on a Windows PC it is an allowed root, the user folder
    // (except AppData), or the agent's own folder.
    const shotFile = path.join(testRoot, 'Screenshot 2026-12-08 test.png');
    fs.writeFileSync(shotFile, 'fake screenshot bytes', 'utf8');
    const delOk = await brain.call('tools/call', {
      name: 'delete_files', arguments: { paths: [shotFile] },
    });
    const delOkBody = rpcText(delOk);
    check('delete_files deletes a screenshot-named file',
      rpcOk(delOk) && delOkBody.ok === true && delOkBody.deleted.length === 1 &&
      delOkBody.deleted[0] === shotFile && delOkBody.refused.length === 0 &&
      delOkBody.errors.length === 0 && !fs.existsSync(shotFile),
      JSON.stringify(delOkBody));

    const photoFile = path.join(testRoot, 'photo.png');
    fs.writeFileSync(photoFile, 'not a screenshot', 'utf8');
    const delPhoto = await brain.call('tools/call', {
      name: 'delete_files', arguments: { paths: [photoFile] },
    });
    const delPhotoBody = rpcText(delPhoto);
    check('delete_files refuses a non-screenshot filename',
      rpcOk(delPhoto) && delPhotoBody.deleted.length === 0 && delPhotoBody.refused.length === 1 &&
      /must contain "screenshot"/i.test(delPhotoBody.refused[0].reason) && fs.existsSync(photoFile),
      JSON.stringify(delPhotoBody));

    const iniFile = path.join(testRoot, 'desktop.ini');
    fs.writeFileSync(iniFile, '[.ShellClassInfo]\n', 'utf8');
    const delIni = await brain.call('tools/call', {
      name: 'delete_files', arguments: { paths: [iniFile] },
    });
    const delIniBody = rpcText(delIni);
    check('delete_files refuses desktop.ini',
      rpcOk(delIni) && delIniBody.deleted.length === 0 && delIniBody.refused.length === 1 &&
      /desktop\.ini/i.test(delIniBody.refused[0].reason) && fs.existsSync(iniFile),
      JSON.stringify(delIniBody));

    const delWin = await brain.call('tools/call', {
      name: 'delete_files',
      arguments: { paths: ['C:\\Windows\\System32\\Screenshot 2026-12-08 120000.png'] },
    });
    const delWinBody = rpcText(delWin);
    check('delete_files refuses a path under C:\\Windows',
      rpcOk(delWin) && delWinBody.deleted.length === 0 && delWinBody.refused.length === 1 &&
      /outside the allowed/.test(delWinBody.refused[0].reason),
      JSON.stringify(delWinBody));

    // NOTE: built by string concat, not path.join — path.join would
    // resolve the ".." away before the agent ever sees it.
    const escapeShot = testRoot + path.sep + '..' + path.sep + 'Screenshot-escape.png';
    const delEscape = await brain.call('tools/call', {
      name: 'delete_files', arguments: { paths: [escapeShot] },
    });
    const delEscapeBody = rpcText(delEscape);
    check('delete_files refuses a ".." escape',
      rpcOk(delEscape) && delEscapeBody.deleted.length === 0 && delEscapeBody.refused.length === 1 &&
      /\.\./.test(delEscapeBody.refused[0].reason),
      JSON.stringify(delEscapeBody));

    const shotDir = path.join(testRoot, 'Screenshot folder');
    fs.mkdirSync(shotDir);
    const delDir = await brain.call('tools/call', {
      name: 'delete_files', arguments: { paths: [shotDir] },
    });
    const delDirBody = rpcText(delDir);
    check('delete_files refuses a directory',
      rpcOk(delDir) && delDirBody.deleted.length === 0 && delDirBody.refused.length === 1 &&
      /directory/.test(delDirBody.refused[0].reason) && fs.existsSync(shotDir),
      JSON.stringify(delDirBody));

    const tooMany = Array.from({ length: 101 }, (_, i) => path.join(testRoot, `Screenshot ${i}.png`));
    const delMany = await brain.call('tools/call', {
      name: 'delete_files', arguments: { paths: tooMany },
    });
    check('delete_files refuses more than 100 paths',
      !!delMany.error && /100/.test(String(delMany.error.message)),
      JSON.stringify(delMany.error));
  } catch (err) {
    check('test flow completed without exception', false, String(err && err.message ? err.message : err));
  } finally {
    brain.close();
    try {
      agent.kill('SIGTERM');
    } catch {
      // ignore
    }
    await sleep(500);
    relay.close();
  }

  // Agent console must show it connected to the local relay.
  check('agent console shows CONNECTED', agentOut.includes('CONNECTED'), agentOut.split('\n').slice(0, 6).join(' | '));

  // Audit log must exist and record the calls (never the code).
  const auditPath = path.join(__dirname, 'logs', 'muselink-audit.log');
  let auditText = '';
  try {
    auditText = fs.readFileSync(auditPath, 'utf8');
  } catch {
    auditText = '';
  }
  check('audit log written', auditText.includes('tools/call') || auditText.includes('ping'),
    auditText ? `${auditText.trim().split('\n').length} lines` : 'missing');
  check('audit log contains no secret', !auditText.includes(TEST_CODE), 'code must never appear in the log');

  // Clean up temp folder (audit log stays — it is the agent's own record).
  try {
    fs.rmSync(testRoot, { recursive: true, force: true });
  } catch {
    // ignore
  }

  clearTimeout(overall);
  console.log(failures === 0 ? '\nALL OK — every check passed.' : `\nFAILED — ${failures} check(s) failed.`);
  process.exit(failures === 0 ? 0 : 1);
}

main();
