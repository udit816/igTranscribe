// server.js

const express = require('express');
const cors = require('cors');
const { exec } = require('child_process');
const fs = require('fs');
const path = require('path');
const { promisify } = require('util');
const crypto = require('crypto');

const execPromise = promisify(exec);

const app = express();
const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || '0.0.0.0';

// Explicit CORS (Safari can be picky)
app.use(cors({
  origin: '*',
  methods: ['GET', 'POST'],
  allowedHeaders: ['Content-Type']
}));

app.use(express.json());

// Temporary directory for processing
const TEMP_DIR = path.join(__dirname, 'temp');
if (!fs.existsSync(TEMP_DIR)) {
  fs.mkdirSync(TEMP_DIR);
}

// Serve temp files for download
app.use('/download', express.static(TEMP_DIR, {
  setHeaders: (res) => {
    res.setHeader('Cache-Control', 'no-store');
  }
}));

// Use local yt-dlp.exe if available, otherwise use system yt-dlp
const YT_DLP = fs.existsSync(path.join(__dirname, 'yt-dlp.exe'))
  ? path.join(__dirname, 'yt-dlp.exe')
  : 'yt-dlp';

// Session management
const activeSessions = new Map();
const MAX_CONCURRENT_SESSIONS = 10; // Limit concurrent processing

// Generate unique session ID
function generateSessionId() {
  return `${Date.now()}-${crypto.randomBytes(8).toString('hex')}`;
}

// Validate Instagram URL
function isValidInstagramUrl(url) {
  const patterns = [
    /instagram\.com\/reel\//i,
    /instagram\.com\/p\//i,
    /instagram\.com\/tv\//i,
    /instagr\.am\/reel\//i,
    /instagr\.am\/p\//i
  ];
  return patterns.some(pattern => pattern.test(url));
}

// Helper to fetch session safely
function getSession(sessionId) {
  return activeSessions.get(sessionId) || null;
}

// Helper function to send SSE messages
function sendProgress(res, message, status = 'progress') {
  res.write(`data: ${JSON.stringify({ status, message })}\n\n`);
}

// Cleanup session files
function cleanupSession(sessionId) {
  const session = getSession(sessionId);
  if (!session) return;

  const { videoPath, audioPath, transcriptPath, audioWavPath, cleanupTimer } = session;

  if (cleanupTimer) {
    clearTimeout(cleanupTimer);
  }

  const files = [videoPath, audioPath, transcriptPath, audioWavPath].filter(Boolean);
  for (const file of files) {
    if (file && fs.existsSync(file)) {
      try {
        fs.unlinkSync(file);
        console.log(`[${sessionId}] Cleaned up: ${path.basename(file)}`);
      } catch (e) {
        console.error(`[${sessionId}] Cleanup error (${file}):`, e.message);
      }
    }
  }

  activeSessions.delete(sessionId);
  console.log(`[${sessionId}] Session removed. Active sessions: ${activeSessions.size}`);
}

// Schedule cleanup after delay
function scheduleCleanup(sessionId, delayMs = 10 * 60 * 1000) {
  const session = getSession(sessionId);
  if (!session) return;

  if (session.cleanupTimer) {
    clearTimeout(session.cleanupTimer);
  }

  session.cleanupTimer = setTimeout(() => {
    console.log(`[${sessionId}] Auto-cleanup triggered`);
    cleanupSession(sessionId);
  }, delayMs);

  console.log(`[${sessionId}] Cleanup scheduled in ${Math.round(delayMs / 1000)}s`);
}

// Get session statistics
function getSessionStats() {
  return {
    active: activeSessions.size,
    max: MAX_CONCURRENT_SESSIONS,
    sessions: Array.from(activeSessions.entries()).map(([id, s]) => ({
      id,
      status: s.status,
      startTime: s.startTime,
      url: s.url
    }))
  };
}

// Utility: get local IP
function getLocalIP() {
  const { networkInterfaces } = require('os');
  const nets = networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name]) {
      if ((net.family === 'IPv4' || net.family === 4) && !net.internal) {
        return net.address;
      }
    }
  }
  return 'localhost';
}

// Health check with session stats
app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    ytdlp: YT_DLP,
    tempDir: TEMP_DIR,
    sessions: getSessionStats()
  });
});

// Session stats endpoint
app.get('/api/stats', (req, res) => {
  res.json(getSessionStats());
});

// Serve the UI
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.post('/api/transcribe', async (req, res) => {
  const { url } = req.body;

  if (!url) {
    return res.status(400).json({ error: 'Please provide an Instagram URL' });
  }
  if (!isValidInstagramUrl(url)) {
    return res.status(400).json({ error: 'Invalid Instagram URL. Please provide a valid Reel, Post, or IGTV URL.' });
  }

  // Check concurrent session limit
  if (activeSessions.size >= MAX_CONCURRENT_SESSIONS) {
    return res.status(429).json({
      error: 'Server is busy. Please try again in a moment.',
      activeSessions: activeSessions.size,
      maxSessions: MAX_CONCURRENT_SESSIONS
    });
  }

  // Set headers for SSE and reduce buffering
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no'); // Nginx hint; harmless otherwise
  if (res.flushHeaders) res.flushHeaders();

  // Generate unique session ID and paths
  const sessionId = generateSessionId();
  const videoPath = path.join(TEMP_DIR, `${sessionId}.mp4`);
  const audioPath = path.join(TEMP_DIR, `${sessionId}.mp3`);
  const audioWavPath = path.join(TEMP_DIR, `${sessionId}.wav`);
  const transcriptPath = path.join(TEMP_DIR, `${sessionId}.txt`);

  // Register session
  activeSessions.set(sessionId, {
    sessionId,
    url,
    status: 'initializing',
    startTime: new Date().toISOString(),
    videoPath,
    audioPath,
    audioWavPath,
    transcriptPath,
    cleanupTimer: null
  });

  console.log(`[${sessionId}] New session started. Active sessions: ${activeSessions.size}`);
  sendProgress(res, `🔄 Session ${sessionId.substring(0, 8)}... initialized`);

  // Handle client disconnect: allow job to continue but clean up later
  req.on('close', () => {
    console.log(`[${sessionId}] Client disconnected`);
    const s = getSession(sessionId);
    if (s && s.status !== 'completed') {
      // Give enough time for processing to finish if desired
      scheduleCleanup(sessionId, 5 * 60 * 1000); // 5 mins
    }
  });

  try {
    // Stage: downloading
    { const s = getSession(sessionId); if (s) { s.status = 'downloading'; if (s.cleanupTimer) { clearTimeout(s.cleanupTimer); s.cleanupTimer = null; } } }
    sendProgress(res, '📥 Downloading video...');
    console.log(`[${sessionId}] Downloading video...`);
    const downloadCmd = `"${YT_DLP}" -o "${videoPath}" "${url}"`;
    await execPromise(downloadCmd, { maxBuffer: 50 * 1024 * 1024 });

    if (!fs.existsSync(videoPath)) {
      throw new Error('Video download failed');
    }
    sendProgress(res, '✅ Video downloaded successfully');
    console.log(`[${sessionId}] Video downloaded successfully`);

    // Stage: extracting_audio
    { const s = getSession(sessionId); if (s) { s.status = 'extracting_audio'; if (s.cleanupTimer) { clearTimeout(s.cleanupTimer); s.cleanupTimer = null; } } }
    sendProgress(res, '🎵 Extracting audio...');
    console.log(`[${sessionId}] Extracting audio...`);

    await execPromise(`ffmpeg -y -i "${videoPath}" -ar 16000 -ac 1 -c:a pcm_s16le "${audioWavPath}"`);
    await execPromise(`ffmpeg -y -i "${videoPath}" -vn -ar 44100 -ac 2 -b:a 192k "${audioPath}"`);

    if (!fs.existsSync(audioWavPath)) {
      throw new Error('Audio extraction failed');
    }
    sendProgress(res, '✅ Audio extracted successfully');
    console.log(`[${sessionId}] Audio extracted successfully`);

    // Stage: transcribing
    { const s = getSession(sessionId); if (s) { s.status = 'transcribing'; if (s.cleanupTimer) { clearTimeout(s.cleanupTimer); s.cleanupTimer = null; } } }
    sendProgress(res, '🎤 Transcribing audio... (this may take a moment)');
    console.log(`[${sessionId}] Transcribing...`);
    await execPromise(`python transcribe.py "${audioWavPath}" "${transcriptPath}"`, { maxBuffer: 50 * 1024 * 1024 });

    // Validate transcript
    if (!fs.existsSync(transcriptPath)) {
      throw new Error('Transcription failed - output file not found');
    }
    const rawTranscript = fs.readFileSync(transcriptPath, 'utf-8');
    const cleanTranscript = (rawTranscript || '').trim();
    if (!cleanTranscript) {
      throw new Error('No speech detected or transcription failed');
    }

    sendProgress(res, '✅ Transcription completed!');
    console.log(`[${sessionId}] Transcription completed successfully`);

    // Stage: finalizing
    { const s = getSession(sessionId); if (s) { s.status = 'finalizing'; } }

    // Stats
    sendProgress(res, '📊 Calculating statistics...');
    let duration = 'N/A';
    try {
      const { stdout: durationOutput } = await execPromise(
        `ffprobe -v error -show_entries format=duration -of default=noprint_wrappers=1:nokey=1 "${audioWavPath}"`
      );
      duration = `${Math.round(parseFloat(durationOutput))}s`;
    } catch (e) {
      console.error(`[${sessionId}] Duration extraction failed:`, e.message);
    }

    const wordCount = cleanTranscript.split(/\s+/).filter(w => w.length > 0).length;
    const videoSize = (fs.statSync(videoPath).size / (1024 * 1024)).toFixed(2);
    const audioSize = (fs.statSync(audioPath).size / (1024 * 1024)).toFixed(2);

    // Completed
    { const s = getSession(sessionId); if (s) { s.status = 'completed'; } }

    res.write(`data: ${JSON.stringify({
      status: 'complete',
      transcript: cleanTranscript,
      duration,
      wordCount,
      sessionId,
      videoFile: `${sessionId}.mp4`,
      audioFile: `${sessionId}.mp3`,
      videoSize: `${videoSize} MB`,
      audioSize: `${audioSize} MB`
    })}\n\n`);

    console.log(`[${sessionId}] Processing completed successfully`);

    // Schedule cleanup after 10 minutes
    scheduleCleanup(sessionId, 10 * 60 * 1000);

    // Clean up WAV ASAP
    try {
      if (fs.existsSync(audioWavPath)) fs.unlinkSync(audioWavPath);
      const s = getSession(sessionId);
      if (s) s.audioWavPath = null;
    } catch (e) {
      console.warn(`[${sessionId}] WAV cleanup warning:`, e.message);
    }

    res.end();

  } catch (error) {
    console.error(`[${sessionId}] Error:`, error.message);

    const s = getSession(sessionId);
    if (s) s.status = 'error';

    res.write(`data: ${JSON.stringify({
      status: 'error',
      message: error.message || 'Failed to process video. Please ensure the Reel is public and try again.'
    })}\n\n`);

    // Quick cleanup on error
    scheduleCleanup(sessionId, 5000);

    // Attempt WAV cleanup
    try {
      if (fs.existsSync(audioWavPath)) fs.unlinkSync(audioWavPath);
      const s2 = getSession(sessionId);
      if (s2) s2.audioWavPath = null;
    } catch (e) {
      console.error(`[${sessionId}] WAV cleanup error:`, e.message);
    }

    res.end();
  }
});

// Manual cleanup endpoint (optional - for admin use)
app.post('/api/cleanup/:sessionId', (req, res) => {
  const { sessionId } = req.params;

  if (!activeSessions.has(sessionId)) {
    return res.status(404).json({ error: 'Session not found' });
  }

  cleanupSession(sessionId);
  res.json({ success: true, message: 'Session cleaned up' });
});

// Graceful shutdown
function shutdown() {
  console.log('Shutdown received. Cleaning up all sessions...');
  activeSessions.forEach((_, sessionId) => {
    try { cleanupSession(sessionId); } catch {}
  });
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

// Start server
app.listen(PORT, HOST, () => {
  console.log(`Server running on:`);
  console.log(`  - Local:   http://localhost:${PORT}`);
  console.log(`  - Network: http://${getLocalIP()}:${PORT}`);
  console.log(`Using yt-dlp: ${YT_DLP}`);
  console.log(`Temp directory: ${TEMP_DIR}`);
  console.log(`Max concurrent sessions: ${MAX_CONCURRENT_SESSIONS}`);
});