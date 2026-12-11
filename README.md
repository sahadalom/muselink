# MuseLink — control your Windows PC from an AI agent, just by talking

MuseLink turns your Windows laptop into an AI agent's second machine. The AI is the brain (in the cloud); a small program on your PC is the hands. You talk to the AI, it looks at your screen, and it works on your PC — files, commands, screenshots, windows, mouse and keyboard — while you watch everything live.

No second app to install on the PC. No Tailscale, no VPN, no port-forwarding. Your PC only talks OUT to a tiny relay server; nobody can call in to your PC.

Built by [Sahad Alam](https://github.com/sahadalom) — also the maker of [PharmExamPro](https://pharmexampro.com), a free PTCB pharmacy technician exam prep site.

## How it works

```
AI agent (brain, cloud)  ──WSS──▶  Relay (tiny public server)  ──WSS──▶  PC Agent (hands, your PC)
```

- **Relay** (`relay/`): a tiny Node.js server. It pairs one brain with one PC by a shared secret code, forwards messages, and stores nothing.
- **PC Agent** (`pc-agent/`): a Node.js program on your Windows PC. It connects out to the relay, receives tool calls, and runs them on your PC.

Both sides authenticate with the same secret code. Without it, nobody can pair.

## Quickstart

### 1. Deploy the relay (free)
Deploy `relay/` to a free host (for example Render, free tier). Set one environment variable, `RELAY_CODE`, to a long random secret (32+ characters). Note the URL you get — the PC Agent connects to it with `wss://` instead of `https://`. See [relay/README.md](relay/README.md).

### 2. Run the agent on your PC
You need Node.js 20+ on the PC. Unzip `pc-agent/`, copy `.env.example` to `.env`, and set three values: `RELAY_URL` (your relay address), `MCP_CODE` (the same secret code), and `ALLOWED_ROOTS` (the folders the agent may work in). Then double-click `start.bat`. See [pc-agent/README.md](pc-agent/README.md).

### 3. Talk to your AI
Point your AI agent at the relay — over WebSocket as a `brain`, or through the relay's HTTP `POST /call` endpoint with the secret code in the `X-MuseLink-Code` header — and ask it to do something on your PC.

## Tools (20)

| Tool | What it does |
| --- | --- |
| `ping` | Check the agent is alive |
| `system_info` | OS, CPU, memory |
| `list_files` | List files inside an allowed folder |
| `read_file` | Read a file (max 1 MB) |
| `write_file` | Write a file inside an allowed folder |
| `run_command` | Run a PowerShell command (blocklisted, 60 s timeout) |
| `screenshot` | Screenshot of the screen (JPEG) |
| `list_windows` | List open windows |
| `clipboard_read` | Read the clipboard text |
| `open_app` | Open Notepad / Calculator / Paint / File Explorer (allowlisted) |
| `mouse_move` | Move the mouse cursor |
| `mouse_click` | Click at coordinates |
| `mouse_drag` | Drag from one point to another |
| `mouse_scroll` | Scroll the wheel at the cursor |
| `type_text` | Type text (pastes from the clipboard) |
| `press_key` | Press a key or chord (for example Ctrl+C) |
| `window_focus` | Bring a window to the front (verified) |
| `window_close` | Ask a window to close |
| `delete_files` | Permanently delete screenshot-named files (max 100/call) |
| `glass_status` | Report whether Glass (live screen over Tailscale) is up — fast path first, relay fallback |

v3.5: the brain tries the Glass fast path first (live screen + agent API over Tailscale) and falls back to this relay; the new `glass_status` tool reports whether Glass is up. Glass is optional — the relay still works on its own.

## Security

- **Secret code auth** on every connection; WSS only. Rotate the code by changing it in both places.
- **Allowed folders only.** File tools refuse anything outside `ALLOWED_ROOTS` in `.env`. Secret files (`.env`, keys) are refused.
- **`run_command` blocklist.** Dangerous commands are refused; nothing runs longer than 60 seconds.
- **`delete_files` is screenshot-only.** The file name must contain "screenshot", and the file must be inside an allowed folder, your Windows user folder (except AppData), or the agent's own folder. Deletion is permanent.
- **Typing pastes from the clipboard.** Typed text is never written to the audit log — only that typing happened.
- **Audit log.** Every action is written to `logs\muselink-audit.log` on the PC. The secret code is never logged.
- **Kill switch.** Close the agent window (or Ctrl+C) and it disconnects instantly. Nothing keeps running in the background.
- **The relay stores nothing** and logs no message content.
- **Never commit `.env`.** It holds your secret code. `.gitignore` already excludes it.

## The Golden Loop

The AI must work like this, every time: **look** (screenshot or read a file / command output) → **understand** → **act** (exactly one action) → **verify** (look again) → repeat. Never two GUI actions without looking in between. You watch everything live on your screen, and you can stop it any time.

## License

MIT — see [LICENSE](LICENSE). Use it, share it, improve it.
