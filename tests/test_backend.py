import asyncio
from contextlib import suppress
from types import SimpleNamespace

from fastapi.testclient import TestClient

from backend.main import (
    MODEL,
    SYSTEM_PROMPT_PATH,
    _gemini_to_browser,
    _load_system_instruction,
    app,
)


def test_health_reports_model(monkeypatch):
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    monkeypatch.delenv("GOOGLE_API_KEY", raising=False)

    with TestClient(app) as client:
        response = client.get("/health")

    assert response.status_code == 200
    assert response.json() == {"ok": True, "configured": False, "model": MODEL}


def test_system_instruction_comes_from_markdown_file():
    assert _load_system_instruction() == SYSTEM_PROMPT_PATH.read_text(
        encoding="utf-8"
    ).strip()
    assert "KFC BOAT BASIN HOME-DELIVERY" in _load_system_instruction()


def test_websocket_explains_missing_key(monkeypatch):
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    monkeypatch.delenv("GOOGLE_API_KEY", raising=False)

    with TestClient(app) as client:
        with client.websocket_connect("/ws/live") as websocket:
            message = websocket.receive_json()

    assert message["type"] == "error"
    assert "GEMINI_API_KEY" in message["message"]


def test_gemini_receiver_stays_open_across_model_turns():
    class FakeWebSocket:
        def __init__(self):
            self.messages = []

        async def send_json(self, message):
            self.messages.append(message)
            await asyncio.sleep(0)

        async def send_bytes(self, message):
            self.messages.append(message)
            await asyncio.sleep(0)

    class FakeSession:
        def __init__(self):
            self.receive_calls = 0

        def receive(self):
            self.receive_calls += 1
            turn_number = self.receive_calls

            async def turn():
                yield SimpleNamespace(
                    server_content=SimpleNamespace(
                        model_turn=None,
                        input_transcription=None,
                        output_transcription=SimpleNamespace(
                            text=f"reply {turn_number}"
                        ),
                        interrupted=False,
                        turn_complete=True,
                    )
                )

            return turn()

    async def scenario():
        websocket = FakeWebSocket()
        session = FakeSession()
        receiver = asyncio.create_task(_gemini_to_browser(websocket, session))

        for _ in range(20):
            if session.receive_calls >= 2 and len(websocket.messages) >= 4:
                break
            await asyncio.sleep(0)

        receiver.cancel()
        with suppress(asyncio.CancelledError):
            await receiver

        assert session.receive_calls >= 2
        assert websocket.messages[:4] == [
            {"type": "transcript", "role": "assistant", "text": "reply 1"},
            {"type": "turn_complete"},
            {"type": "transcript", "role": "assistant", "text": "reply 2"},
            {"type": "turn_complete"},
        ]

    asyncio.run(scenario())
