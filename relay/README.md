# MuseLink Relay — deploy guide

The relay is the meeting address between Muse (brain) and the PC Agent
(hands). It forwards messages only. It stores nothing and logs no content.

## Deploy (Render, free tier)

1. Put this folder in a GitHub repo (private is fine).
2. Go to https://dashboard.render.com → New → Web Service → connect the repo.
3. Settings:
   - Build Command: `npm install`
   - Start Command: `npm start`
   - Plan: Free
4. Environment → add variable:
   - Key: `RELAY_CODE`
   - Value: a long random secret (32+ characters, letters + digits).
     Generate it fresh — NEVER reuse a password, NEVER put it in chat,
     NEVER commit it to git.
5. Deploy. Render gives a URL like `https://your-service.onrender.com`.
   The PC Agent connects to `wss://your-service.onrender.com/`
   (note: `wss`, not `https`).
6. Health check: open `https://your-service.onrender.com/` in a browser —
   it must show `{"status":"ok","service":"muselink-relay"}`.

## Notes

- Free tier sleeps after ~15 minutes idle. First connection after sleep takes
  30–60 seconds. The PC Agent auto-reconnects, so this just means a short wait.
- To rotate the secret: change `RELAY_CODE` in Render → redeploy, and change
  `MCP_CODE` in the PC Agent `.env` to the same value → restart the PC Agent.
- If the relay is down, nothing works — but nothing is lost. The PC Agent
  keeps retrying every 5 seconds.
