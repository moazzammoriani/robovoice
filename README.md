# Sonic — Gemini 3.1 Live Voice

A voice-first web app for natural, bidirectional conversations with
`gemini-3.1-flash-live-preview`. A FastAPI WebSocket keeps the Google API key on
the server and relays 16 kHz microphone audio to Gemini. Gemini's native 24 kHz
audio and live transcripts stream back to the browser.

## Run it

1. Create a Gemini API key in [Google AI Studio](https://aistudio.google.com/app/apikey).
2. Copy `.env.example` to `.env` and replace the placeholder key.
3. Install dependencies:

   ```bash
   uv sync
   npm install
   ```

4. Start the frontend and FastAPI backend together:

   ```bash
   npm run dev:full
   ```

5. Open <http://localhost:3000> and allow microphone access.

For separate processes, run `uv run uvicorn backend.main:app --reload` and
`npm run dev` in two terminals. The frontend development server proxies
`/health` and `/ws` to FastAPI on port 8000.

## Verify

```bash
uv run pytest
npm run build
```

## Notes

- Gemini Live expects signed 16-bit little-endian PCM input. The browser audio
  worklet downsamples the microphone to 16 kHz before sending it.
- Gemini native audio output is signed 16-bit PCM at 24 kHz. The browser queues
  chunks with the Web Audio API for gap-free playback.
- Native audio sessions are currently limited to 15 minutes by the Gemini Live
  API. Starting a new conversation opens a fresh session.
- The model is a preview release, so its API behavior may change.

