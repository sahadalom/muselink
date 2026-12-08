// MuseLink Relay — the meeting address between Muse (brain) and the PC Agent (hands).
//
// What it does:
//  - Accepts secure WebSocket connections from ONE pc and ONE brain.
//  - Pairs them by a shared secret code (RELAY_CODE env var).
//  - Forwards messages between the pair, verbatim, in both directions.
//  - Stores NO messages, logs NO message content — only connect/disconnect events.
//
// What it does NOT do:
//  - It never runs tools, never reads files, never touches the PC.
//  - It cannot pair anyone without the exact secret code.
//
// Protocol:
//  - Connect to wss://<host>/  (plain WS is refused — the host must terminate TLS).
//  - FIRST message must be: {"type":"auth","role":"pc"|"brain","code":"<secret>"}
//  - After auth, every further message is forwarded to the peer as-is.
//  - JSON-RPC 2.0 (MCP-shaped) rides inside those forwarded messages.
//  - GET / or /health returns {"status":"ok"} for host health checks.

const http = require('http');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const CODE = process.env.RELAY_CODE || '';
const MAX_MSG = 10 * 1024 * 1024; // 10 MB — screenshots travel as base64

if (!CODE) {
  console.error('FATAL: RELAY_CODE env var is required. Set it in the host dashboard, never in code.');
  process.exit(1);
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

const server = http.createServer((req, res) => {
  if (req.url === '/' || req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', service: 'muselink-relay' }));
    return;
  }
  if (req.url === '/call' && req.method === 'POST') {
    handleCall(req, res);
    return;
  }
  res.writeHead(404);
  res.end();
});

const wss = new WebSocketServer({ server, maxPayload: MAX_MSG });

// Single room: one pc + one brain. (v1 is single-user, single-PC by design.)
let pc = null;
let brain = null;

function log(msg) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

// --- HTTP brain access (direct VM control) ---
// POST /call lets Muse's VM call PC tools over plain HTTPS, using the same
// vault mechanism as the GitHub connector: the code travels as an
// X-MuseLink-Code header surrogate, swapped for the real code by the
// runtime on egress. The PC side is unchanged (JSON-RPC over WS).
// Body: {"method":"tools/call","params":{"name":"...","arguments":{...}}}
//   (any JSON-RPC method works; the server assigns the id.)
// One call at a time; a second call gets 409. Timeout 65s (the agent caps
// run_command at 60s). The code header is never logged.
let httpCallSeq = 0;
let httpPending = null; // { id, res, timer, method }

function readJsonBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('body too large')); try { req.destroy(); } catch { /* ignore */ } return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(new Error('invalid JSON')); }
    });
    req.on('error', reject);
  });
}

function handleCall(req, res) {
  const code = req.headers['x-muselink-code'] || '';
  if (!safeEqual(code, CODE)) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'unauthorized' }));
    return;
  }
  if (httpPending) {
    res.writeHead(409, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'another call in progress' }));
    return;
  }
  if (!pc || pc.readyState !== 1) {
    res.writeHead(503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'no pc connected' }));
    return;
  }
  readJsonBody(req, 1024 * 1024).then((body) => {
    if (!body || typeof body.method !== 'string') {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'body must be {"method": "...", "params": {...}}' }));
      return;
    }
    const id = ++httpCallSeq;
    const method = body.method;
    const timer = setTimeout(() => {
      if (httpPending && httpPending.id === id) {
        httpPending = null;
        res.writeHead(504, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'timeout waiting for pc' }));
      }
    }, 65000);
    httpPending = { id, res, timer, method };
    log(`http call ${method} (id ${id})`);
    pc.send(JSON.stringify({ jsonrpc: '2.0', id, method, params: body.params || {} }));
  }).catch((err) => {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: String(err.message || err) }));
  });
}

// Tell the client WHY it is being rejected, as a text frame, before the
// close frame. Close codes get lost through the Render proxy (clients see
// a bare 1006), but text frames arrive — so the agent and the brain
// clients can print the real reason instead of guessing.
function reject(ws, code, reason, text) {
  try { ws.send(JSON.stringify({ type: 'error', error: text })); } catch { /* ignore */ }
  setTimeout(() => { try { ws.close(code, reason); } catch { /* ignore */ } }, 200);
}

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.authed = false;
  ws.role = null;

  // Auth must arrive within 5 seconds, as the FIRST message.
  const authTimer = setTimeout(() => {
    if (!ws.authed) reject(ws, 4401, 'auth timeout', 'auth timeout — no auth message arrived within 5s');
  }, 5000);

  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', (data) => {
    if (!ws.authed) {
      let msg;
      try { msg = JSON.parse(data.toString()); } catch { reject(ws, 4400, 'bad auth', 'bad auth — first message is not valid JSON'); return; }
      if (msg.type !== 'auth' || (msg.role !== 'pc' && msg.role !== 'brain') || !safeEqual(msg.code || '', CODE)) {
        reject(ws, 4401, 'unauthorized', 'unauthorized — the code was rejected (wrong MCP_CODE)');
        return;
      }
      clearTimeout(authTimer);
      const role = msg.role;
      const current = role === 'pc' ? pc : brain;
      if (current && current.readyState === 1) { reject(ws, 4409, 'role already connected', 'role already connected — another agent is already using this code. Close the old agent window (or kill its node.exe) and try again.'); return; }
      ws.authed = true;
      ws.role = role;
      if (role === 'pc') pc = ws; else brain = ws;
      log(`${role} connected`);
      return;
    }
    // HTTP brain calls ride over the pc socket: if a /call request is
    // waiting for this JSON-RPC id, answer it directly instead of
    // forwarding to a (possibly absent) brain socket.
    if (ws.role === 'pc' && httpPending) {
      let parsed = null;
      try { parsed = JSON.parse(data.toString()); } catch { /* ignore */ }
      if (parsed && parsed.id === httpPending.id && ('result' in parsed || 'error' in parsed)) {
        const pending = httpPending;
        httpPending = null;
        clearTimeout(pending.timer);
        log(`http call ${pending.method} (id ${pending.id}) answered`);
        pending.res.writeHead(200, { 'Content-Type': 'application/json' });
        pending.res.end(JSON.stringify(parsed));
        return;
      }
    }
    // Forward verbatim to the peer (as a text frame — binary frames broke
    // the brain clients, which receive them as Blob).
    const peer = ws.role === 'pc' ? brain : pc;
    if (peer && peer.readyState === 1) peer.send(data.toString());
  });

  ws.on('close', () => {
    clearTimeout(authTimer);
    if (ws.role === 'pc' && pc === ws) {
      pc = null;
      if (httpPending) {
        const pending = httpPending;
        httpPending = null;
        clearTimeout(pending.timer);
        pending.res.writeHead(503, { 'Content-Type': 'application/json' });
        pending.res.end(JSON.stringify({ error: 'pc disconnected during call' }));
      }
    }
    if (ws.role === 'brain' && brain === ws) brain = null;
    if (ws.role) log(`${ws.role} disconnected`);
  });

  ws.on('error', () => { /* close handler cleans up */ });
});

// Heartbeat: drop dead sockets so a stale PC never blocks a fresh one.
setInterval(() => {
  wss.clients.forEach((ws) => {
    if (ws.isAlive === false) return ws.terminate();
    ws.isAlive = false;
    try { ws.ping(); } catch { /* ignore */ }
  });
}, 30000);

server.listen(PORT, () => log(`muselink-relay listening on port ${PORT}`));
