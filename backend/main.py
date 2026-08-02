from __future__ import annotations

import asyncio
import os
from contextlib import suppress
from pathlib import Path
from typing import Any

from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from google import genai
from google.genai import types

MODEL = "gemini-3.1-flash-live-preview"
DEFAULT_VOICE = "Aoede"
ALLOWED_VOICES = {"Aoede", "Charon", "Kore", "Puck", "Fenrir"}
SYSTEM_PROMPT_PATH = Path(__file__).resolve().parents[1] / "SYSTEM_PROMPT.md"


def _load_system_instruction() -> str:
    return SYSTEM_PROMPT_PATH.read_text(encoding="utf-8").strip()

app = FastAPI(title="Gemini 3.1 Live Voice", version="0.1.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost:3000", "http://127.0.0.1:3000"],
    allow_credentials=True,
    allow_methods=["GET"],
    allow_headers=["*"],
)


@app.get("/health")
async def health() -> dict[str, Any]:
    return {
        "ok": True,
        "configured": bool(os.getenv("GEMINI_API_KEY") or os.getenv("GOOGLE_API_KEY")),
        "model": MODEL,
    }


async def _browser_to_gemini(websocket: WebSocket, session: Any) -> None:
    while True:
        message = await websocket.receive()
        if message["type"] == "websocket.disconnect":
            return

        if audio := message.get("bytes"):
            await session.send_realtime_input(
                audio=types.Blob(data=audio, mime_type="audio/pcm;rate=16000")
            )
            continue

        text = message.get("text")
        if not text:
            continue

        import json

        payload = json.loads(text)
        event_type = payload.get("type")
        if event_type == "text" and payload.get("text", "").strip():
            await session.send_realtime_input(text=payload["text"].strip())
        elif event_type == "audio_stream_end":
            await session.send_realtime_input(audio_stream_end=True)


async def _gemini_to_browser(websocket: WebSocket, session: Any) -> None:
    # The SDK's receive iterator ends after one complete model turn. Open a new
    # iterator after every turn so the Live session remains conversational.
    while True:
        async for response in session.receive():
            content = response.server_content
            if content is None:
                continue

            # Gemini 3.1 may place audio and transcription in the same server
            # event, so process every part and every transcript field.
            if content.model_turn:
                for part in content.model_turn.parts or []:
                    if part.inline_data and part.inline_data.data:
                        await websocket.send_bytes(part.inline_data.data)

            if content.input_transcription and content.input_transcription.text:
                await websocket.send_json(
                    {
                        "type": "transcript",
                        "role": "user",
                        "text": content.input_transcription.text,
                    }
                )

            if content.output_transcription and content.output_transcription.text:
                await websocket.send_json(
                    {
                        "type": "transcript",
                        "role": "assistant",
                        "text": content.output_transcription.text,
                    }
                )

            if content.interrupted:
                await websocket.send_json({"type": "interrupted"})
            if content.turn_complete:
                await websocket.send_json({"type": "turn_complete"})


@app.websocket("/ws/live")
async def gemini_live(websocket: WebSocket) -> None:
    await websocket.accept()
    api_key = os.getenv("GEMINI_API_KEY") or os.getenv("GOOGLE_API_KEY")
    if not api_key:
        await websocket.send_json(
            {
                "type": "error",
                "message": "Add GEMINI_API_KEY to .env before starting a conversation.",
            }
        )
        await websocket.close(code=4401)
        return

    requested_voice = websocket.query_params.get("voice", DEFAULT_VOICE)
    voice = requested_voice if requested_voice in ALLOWED_VOICES else DEFAULT_VOICE
    client = genai.Client(api_key=api_key)
    config = types.LiveConnectConfig(
        response_modalities=["AUDIO"],
        input_audio_transcription=types.AudioTranscriptionConfig(),
        output_audio_transcription=types.AudioTranscriptionConfig(),
        system_instruction=_load_system_instruction(),
        speech_config=types.SpeechConfig(
            voice_config=types.VoiceConfig(
                prebuilt_voice_config=types.PrebuiltVoiceConfig(voice_name=voice)
            )
        ),
        thinking_config=types.ThinkingConfig(thinking_level="minimal"),
    )

    try:
        async with client.aio.live.connect(model=MODEL, config=config) as session:
            await websocket.send_json(
                {"type": "ready", "model": MODEL, "voice": voice}
            )
            tasks = {
                asyncio.create_task(_browser_to_gemini(websocket, session)),
                asyncio.create_task(_gemini_to_browser(websocket, session)),
            }
            done, pending = await asyncio.wait(
                tasks, return_when=asyncio.FIRST_COMPLETED
            )
            for task in pending:
                task.cancel()
            for task in pending:
                with suppress(asyncio.CancelledError):
                    await task
            for task in done:
                task.result()
    except WebSocketDisconnect:
        pass
    except Exception as exc:
        with suppress(Exception):
            await websocket.send_json(
                {"type": "error", "message": f"Gemini Live connection failed: {exc}"}
            )
    finally:
        await client.aio.aclose()
        with suppress(Exception):
            await websocket.close()
