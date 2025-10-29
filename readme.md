# igTranscribe

Instagram Reel Transcriber — download an Instagram video, extract audio, run transcription (local), and serve results via a small Express API + UI.

## Features
- Download Instagram reels/posts using yt-dlp
- Extract audio using ffmpeg
- Transcribe audio with a local Python transcription script (`transcribe.py`)
- SSE-based progress updates to the browser UI
- Temporary storage with automatic cleanup
- Simple web UI for submitting URLs and downloading artifacts

---

## Prerequisites

- Node.js (LTS) and npm on Windows
- ffmpeg available in PATH (or provide absolute path)
- yt-dlp (either `yt-dlp.exe` in project root or system `yt-dlp`)
- Python 3.x and any libraries required by `transcribe.py` (e.g., Whisper or your chosen model)
- (Optional) Administrator access to add firewall rules if testing from other devices on LAN

Verify basics:
```powershell
node -v
npm -v
ffmpeg -version
python --version
yt-dlp --version
```

---

## Install

1. Clone repo (if not already)
2. From repo root:
```powershell
cd c:\Users\patha\_Personal\CodeRepos\igTranscribe
npm install
```

If you don't have a `package.json` yet, create one:
```powershell
npm init -y
npm install --save express cors
```

Sample `package.json` snippet (dev-only local server):
```json
{
  "name": "ig-transcribe",
  "version": "1.0.0",
  "private": true,
  "scripts": {
    "start": "node server.js"
  },
  "dependencies": {
    "express": "^4.18.0",
    "cors": "^2.8.5"
  }
}
```

---

## Configuration

Environment variables (optional):
- PORT — server port (default: 3000)
- HOST — bind address (default in code: `0.0.0.0` or update to `::` for IPv6 dual-stack)
- YT_DLP — path to yt-dlp executable (if you want custom path)
- TEMP_DIR — (optional) temp directory for files

Example (Windows PowerShell):
```powershell
$env:PORT = "3000"
$env:HOST = "0.0.0.0"
node server.js
```

Notes:
- To allow visibility to other devices on the LAN (including Apple devices), bind server to all addresses. Setting HOST to `0.0.0.0` or `::` (IPv6) is recommended. See Troubleshooting below if Apple devices still cannot reach the server.

---

## Run

Start server:
```powershell
npm start
# or
node server.js
```

Open UI:
- From the server machine: http://localhost:3000/
- From another device on the same Wi‑Fi: http://<server-lan-ip>:3000/

Server prints detected addresses on startup (check console output).

---

## API

- POST /api/transcribe
  - body: { "url": "https://www.instagram.com/reel/..." }
  - Response: SSE progress messages; final message contains JSON with:
    - status: "complete" | "error"
    - transcript
    - duration
    - wordCount
    - sessionId
    - videoFile, audioFile (filenames under `/download`)
- GET /download/:file — static files from `temp/`
- GET /api/stats — active sessions and stats
- POST /api/cleanup/:sessionId — manual session cleanup
- GET /health — health + config summary

Example curl (non-SSE):
```bash
curl -X POST -H "Content-Type: application/json" \
  -d '{"url":"https://www.instagram.com/reel/XXXXX/"}' \
  http://<server-ip>:3000/api/transcribe
```
(For full SSE client behavior use the web UI or an SSE-capable client.)

---

## Index.html: LAN fallback for Apple devices

The client UI contains logic to use a LAN fallback IP when opened as `file://` or when `localhost` is not reachable on mobile Safari. Edit `index.html` to set `LAN_FALLBACK` to your server LAN IP (e.g., `192.168.1.34`).

Recommended fix (replace the existing host selection block with this):
```javascript
// filepath: 
// ...existing code...
const LAN_FALLBACK = '192.168.1.34'; // set to your server LAN IP
const isFile = window.location.protocol === 'file:';
const CURRENT_HOST = window.location.hostname;
const PORT = '3000';

// Use LAN_FALLBACK only when needed; otherwise use the current host
const hostForApi = (isFile || CURRENT_HOST === '' || CURRENT_HOST === 'localhost' || CURRENT_HOST === '127.0.0.1')
  ? LAN_FALLBACK
  : CURRENT_HOST;

const API_BASE = `http://${hostForApi}:${PORT}`;
const API_ENDPOINT = `${API_BASE}/api/transcribe`;
const DOWNLOAD_BASE = `${API_BASE}/download`;
// ...existing code...
```