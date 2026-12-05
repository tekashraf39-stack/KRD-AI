# KRD AI server (Gemini)

1. Install Node.js 18 or newer.
2. Get a free key from Google AI Studio (aistudio.google.com, "Create API key").
3. Copy `.env.example` to `.env` and put the key in `GEMINI_API_KEY`.
4. Run `node server.js`, then open http://localhost:3000

The app (public/index.html) is served by the same server, so it connects automatically.

Working now: /api/chat, /api/code, /api/files.
Not connected yet (they answer HTTP 501): image, video, music, voice.
Check /api/health to see whether the key is detected.
