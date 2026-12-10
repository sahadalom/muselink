# MuseLink PC Agent v3.5 — "hands, eyes and control" on your Windows PC

This is ONE small program. It connects your PC to an AI agent (the brain) through the MuseLink relay, so the AI can work on your PC — files, commands, screen, windows, mouse and keyboard — just by talking to it in chat.

No second app. No Tailscale. Your PC only talks OUT to the relay; nobody can call in to your PC.

## Setup — exactly 3 steps

### Step 1 — Unzip
Unzip this folder anywhere, for example:

```
C:\MuseLink\pc-agent
```

### Step 2 — Set the three values
Copy `.env.example` to `.env` (in the same folder) and fill in:

- `RELAY_URL` — your relay address, for example `wss://your-service.onrender.com/` (note: `wss`, not `https`).
- `MCP_CODE` — the secret code. It must match `RELAY_CODE` on your relay exactly.
- `ALLOWED_ROOTS` — the folders the agent is allowed to work in, for example `C:\Users\YourName\Documents`. Separate more than one with `;`.

Or just double-click **start.bat** — if there is no `.env` yet, it asks you for the code, the relay address, and the folder, and writes `.env` itself.

Never send the code to anyone in chat. Never commit `.env` to git.

### Step 3 — Start it
Double-click **start.bat**.

- First run: it installs what it needs (needs internet once), builds, and starts. You will see `CONNECTED` in the window when it is linked.
- Keep the window open while you want the AI to work on your PC.

## Updating from an older version
1. **Stop the old agent first** — close its black window (or Ctrl+C inside it). The old one must be stopped or the new one cannot connect. If an old `node.exe` stayed alive after its window closed, end it in Task Manager → Details first.
2. Unzip the new version OVER the same folder. Your `.env` (with the code) stays.
3. Double-click **start.bat** again. You will see `CONNECTED`.

## How to stop (kill switch)
Close the black window, or click inside it and press **Ctrl+C**. The agent disconnects instantly. Nothing keeps running in the background.

## Where is the audit log?
Every action the AI takes is written to `logs\muselink-audit.log` inside the agent folder. Open it in Notepad any time to see exactly what was done. Typed text itself is NOT logged, only that typing happened.

## What it can and cannot do
- CAN (v1): list/read/write files inside your allowed folders, run PowerShell commands, report system info.
- CAN (v2): take a screenshot of the screen, list open windows, read clipboard text, open Notepad / Calculator / Paint / File Explorer (Explorer only inside an allowed folder).
- CAN (v3): move/click/drag/scroll the mouse, type text, press keys (including chords like Ctrl+C), bring a window to the front, ask a window to close. Mouse and keyboard work through a small program compiled ON this PC from the visible `tools/Input.cs` source (first use builds it, then it is reused). No inline GUI-automation script — Defender's script scanning blocked that.
- CAN (v3.3): delete screenshot files with the `delete_files` tool. Screenshot-only: the file name must contain "screenshot", and the file must be inside an allowed folder, your Windows user folder (except AppData), or the agent's own folder. It refuses directories, missing files, non-screenshot names, `desktop.ini`, `.env`/`.key`/`.pem` files, `.git` and `node_modules`, and any `..` escape. Max 100 files per call. Deletion is PERMANENT — deleted files do NOT go to the Recycle Bin. Note: Windows may still block deletion in protected folders (like Pictures); the tool works in unprotected folders.
- CAN (v3.5): report Glass status with the `glass_status` tool (read-only: running, capturing, input, URL, problems).
- CANNOT: admin actions, browser automation. Browser control still works the keyboard way: focus Chrome, Ctrl+L, type the address, Enter.

## How the AI works on your screen (the Golden Loop)
The AI looks at a screenshot, does exactly ONE action, then looks again. It never clicks twice without looking in between. You watch everything live on your screen, and you can stop it any time by closing the agent window or pressing Ctrl+C inside it. Every action is written to the audit log.

v3.1 fixes two Windows-test findings: typing is sent in 64-character batches with a short settle delay (the first type_text was mangled when sent one character at a time), and window_focus now verifies it really took focus — it errors instead of reporting "ok" when Windows refuses, so keystrokes can never silently land in the wrong app.

v3.2 changes typing completely: type_text now pastes from the clipboard instead of sending keystrokes. WinUI editors mangle unicode keystroke bursts no matter how they are paced (v3.1's batches made the failure more uniform, not less), while a paste cannot race the editor. Cost: typing replaces the clipboard contents with the typed text.

v3.3 adds `delete_files`: it deletes screenshot files with Node's own `fs.unlinkSync`, never through PowerShell.

v3.4 generalizes all configuration for open source: the relay address, the allowed folders, and the delete areas now come from `.env` — no hard-coded paths or addresses in the code.

v3.5 adds `glass_status`: it reports whether Glass (live screen + agent API over Tailscale) is up on the PC — running, capturing, input, its URL, and any problems — so the brain can use the Glass fast path first and fall back to this relay. Read-only; Glass is optional and the relay still works without it.

## Clipboard caution
`clipboard_read` can see whatever you last copied — including a password or a code. Only use it when you need the AI to read something you copied on purpose, and do not copy a password right before asking for it.

## If something does not work
- "RELAY_URL is not set" → Step 2 again: `.env` must exist and `RELAY_URL` must be set.
- "MCP_CODE is missing" → Step 2 again: the code must be pasted after `MCP_CODE=` in `.env`.
- "AUTH FAILED" → the code in `.env` does not match the relay's `RELAY_CODE`. Copy it again from the relay dashboard, carefully, with no extra spaces.
- "Node.js is NOT installed" → install Node.js LTS from https://nodejs.org/ (the big green LTS button), then run start.bat again.
- It keeps saying DISCONNECTED / reconnecting → the free relay may be asleep (first connect after idle takes up to a minute). Wait 1 minute. If it still fails, check your internet.
- Agent exits with "RELAY ERROR: role already connected" → an old agent is still running (its window was closed but its `node.exe` stayed alive). Open Task Manager → Details → end the old `node.exe`, then run start.bat again.
- Anything else → open an issue on GitHub with a screenshot of the black window.
