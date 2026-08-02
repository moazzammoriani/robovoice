"use client";

import { FormEvent, useEffect, useRef, useState } from "react";

type ConnectionStatus =
  | "idle"
  | "connecting"
  | "listening"
  | "speaking"
  | "error";

type Transcript = {
  id: number;
  role: "user" | "assistant";
  text: string;
  final: boolean;
};

const voices = ["Aoede", "Kore", "Puck", "Charon", "Fenrir"];

function describeStartupError(caught: unknown) {
  const name =
    typeof caught === "object" && caught !== null && "name" in caught
      ? String(caught.name)
      : "";

  if (name === "NotAllowedError" || name === "SecurityError") {
    return "Microphone access is blocked. Open this app at localhost, allow microphone access in your browser, then try again.";
  }
  if (name === "NotFoundError" || name === "DevicesNotFoundError") {
    return "No microphone was found. Connect or enable a microphone, then try again.";
  }
  if (name === "NotReadableError" || name === "TrackStartError") {
    return "Your microphone is busy or unavailable. Close other apps using it, then try again.";
  }
  if (name === "NotSupportedError") {
    return "This browser cannot start the audio processor. Try the latest Chrome, Edge, or Safari.";
  }
  if (name === "NetworkError") {
    return "Could not reach the FastAPI voice server on port 8000. Make sure npm run dev:full is still running.";
  }
  if (!window.isSecureContext || !navigator.mediaDevices) {
    return "Microphone access requires a secure page. Open http://localhost:3000 directly on this computer.";
  }

  const detail =
    typeof caught === "object" && caught !== null && "message" in caught
      ? String(caught.message)
      : "Unknown browser audio error";
  return `Browser audio could not start: ${detail}`;
}

export default function Home() {
  const [status, setStatus] = useState<ConnectionStatus>("idle");
  const [configured, setConfigured] = useState<boolean | null>(null);
  const [voice, setVoice] = useState("Aoede");
  const [muted, setMuted] = useState(false);
  const [level, setLevel] = useState(0);
  const [elapsed, setElapsed] = useState(0);
  const [error, setError] = useState("");
  const [draft, setDraft] = useState("");
  const [transcripts, setTranscripts] = useState<Transcript[]>([]);

  const socketRef = useRef<WebSocket | null>(null);
  const micContextRef = useRef<AudioContext | null>(null);
  const playbackContextRef = useRef<AudioContext | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const processorRef = useRef<AudioWorkletNode | null>(null);
  const playbackTimeRef = useRef(0);
  const sourcesRef = useRef<Set<AudioBufferSourceNode>>(new Set());
  const transcriptIdRef = useRef(0);
  const connectedAtRef = useRef(0);
  const conversationRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    fetch("/health")
      .then((response) => response.json())
      .then((data) => setConfigured(Boolean(data.configured)))
      .catch(() => setConfigured(false));
  }, []);

  useEffect(() => {
    if (status === "idle" || status === "error") return;
    const timer = window.setInterval(() => {
      setElapsed(Math.floor((Date.now() - connectedAtRef.current) / 1000));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [status]);

  useEffect(() => {
    conversationRef.current?.scrollTo({
      top: conversationRef.current.scrollHeight,
      behavior: "smooth",
    });
  }, [transcripts]);

  useEffect(() => {
    return () => {
      socketRef.current?.close();
      streamRef.current?.getTracks().forEach((track) => track.stop());
      void micContextRef.current?.close();
      void playbackContextRef.current?.close();
    };
  }, []);

  function appendTranscript(role: Transcript["role"], text: string) {
    setTranscripts((current) => {
      const last = current.at(-1);
      if (last && last.role === role && !last.final) {
        return [
          ...current.slice(0, -1),
          { ...last, text: `${last.text}${text}` },
        ];
      }
      transcriptIdRef.current += 1;
      return [
        ...current,
        { id: transcriptIdRef.current, role, text, final: false },
      ];
    });
  }

  function finalizeTranscripts() {
    setTranscripts((current) =>
      current.map((item) => (item.final ? item : { ...item, final: true })),
    );
  }

  function clearPlayback() {
    sourcesRef.current.forEach((source) => {
      try {
        source.stop();
      } catch {
        // The source may already have ended.
      }
    });
    sourcesRef.current.clear();
    playbackTimeRef.current = 0;
  }

  async function playPcm(data: ArrayBuffer) {
    let context = playbackContextRef.current;
    if (!context) {
      context = new AudioContext();
      playbackContextRef.current = context;
    }
    if (context.state === "suspended") await context.resume();

    const samples = new Int16Array(data);
    const buffer = context.createBuffer(1, samples.length, 24000);
    const output = buffer.getChannelData(0);
    for (let index = 0; index < samples.length; index += 1) {
      output[index] = samples[index] / 32768;
    }

    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(context.destination);
    const startAt = Math.max(context.currentTime + 0.025, playbackTimeRef.current);
    playbackTimeRef.current = startAt + buffer.duration;
    sourcesRef.current.add(source);
    source.onended = () => {
      sourcesRef.current.delete(source);
      if (sourcesRef.current.size === 0 && status !== "idle") {
        setStatus("listening");
      }
    };
    setStatus("speaking");
    source.start(startAt);
  }

  async function startMicrophone(socket: WebSocket) {
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
      throw new DOMException(
        "Microphone capture is available only on localhost or HTTPS.",
        "SecurityError",
      );
    }

    const context = micContextRef.current ?? new AudioContext();
    micContextRef.current = context;
    if (context.state === "suspended") await context.resume();

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
    streamRef.current = stream;

    await context.audioWorklet.addModule("/pcm-processor.js");
    const source = context.createMediaStreamSource(stream);
    const processor = new AudioWorkletNode(context, "pcm16-capture");
    processorRef.current = processor;
    processor.port.onmessage = (event: MessageEvent) => {
      if (event.data.type === "level") {
        setLevel(event.data.value);
      } else if (
        event.data instanceof ArrayBuffer &&
        socket.readyState === WebSocket.OPEN &&
        !muted
      ) {
        socket.send(event.data);
      }
    };

    const silentGain = context.createGain();
    silentGain.gain.value = 0;
    source.connect(processor);
    processor.connect(silentGain);
    silentGain.connect(context.destination);
  }

  async function startConversation() {
    if (status !== "idle" && status !== "error") return;
    setError("");
    setElapsed(0);
    setStatus("connecting");
    connectedAtRef.current = Date.now();

    try {
      // Create and resume the audio contexts directly inside the click gesture.
      // Some browsers block contexts first created after a network await.
      const micContext = new AudioContext();
      const playbackContext = new AudioContext();
      micContextRef.current = micContext;
      playbackContextRef.current = playbackContext;
      await Promise.all([micContext.resume(), playbackContext.resume()]);

      const localFrontend =
        window.location.hostname === "localhost" ||
        window.location.hostname === "127.0.0.1";
      const socketBase = localFrontend
        ? "ws://127.0.0.1:8000"
        : `${window.location.protocol === "https:" ? "wss:" : "ws:"}//${window.location.host}`;
      const socket = new WebSocket(
        `${socketBase}/ws/live?voice=${encodeURIComponent(voice)}`,
      );
      socket.binaryType = "arraybuffer";
      socketRef.current = socket;

      socket.onmessage = (event) => {
        if (event.data instanceof ArrayBuffer) {
          void playPcm(event.data);
          return;
        }

        const message = JSON.parse(event.data);
        if (message.type === "ready") {
          setConfigured(true);
          setStatus("listening");
        } else if (message.type === "transcript") {
          appendTranscript(message.role, message.text);
        } else if (message.type === "turn_complete") {
          finalizeTranscripts();
        } else if (message.type === "interrupted") {
          clearPlayback();
          finalizeTranscripts();
          setStatus("listening");
        } else if (message.type === "error") {
          setError(message.message);
          setStatus("error");
        }
      };

      socket.onerror = () => {
        setError("Could not reach the voice service. Is the FastAPI server running?");
        setStatus("error");
      };
      socket.onclose = () => {
        if (socketRef.current === socket) socketRef.current = null;
      };

      await new Promise<void>((resolve, reject) => {
        socket.onopen = () => resolve();
        const initialError = socket.onerror;
        socket.onerror = (event) => {
          initialError?.call(socket, event);
          reject(
            new DOMException(
              "The browser could not connect to the FastAPI WebSocket.",
              "NetworkError",
            ),
          );
        };
      });
      await startMicrophone(socket);
    } catch (caught) {
      setError(describeStartupError(caught));
      setStatus("error");
      await stopConversation(false);
    }
  }

  async function stopConversation(resetStatus = true) {
    const socket = socketRef.current;
    if (socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: "audio_stream_end" }));
      socket.close(1000, "Conversation ended");
    }
    socketRef.current = null;
    processorRef.current?.port.postMessage({ type: "enabled", enabled: false });
    processorRef.current?.disconnect();
    processorRef.current = null;
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    await micContextRef.current?.close();
    micContextRef.current = null;
    clearPlayback();
    setLevel(0);
    setMuted(false);
    finalizeTranscripts();
    if (resetStatus) setStatus("idle");
  }

  function toggleMute() {
    const next = !muted;
    setMuted(next);
    processorRef.current?.port.postMessage({ type: "enabled", enabled: !next });
    if (next && socketRef.current?.readyState === WebSocket.OPEN) {
      socketRef.current.send(JSON.stringify({ type: "audio_stream_end" }));
    }
  }

  function sendText(event: FormEvent) {
    event.preventDefault();
    const text = draft.trim();
    if (!text || socketRef.current?.readyState !== WebSocket.OPEN) return;
    socketRef.current.send(JSON.stringify({ type: "text", text }));
    transcriptIdRef.current += 1;
    setTranscripts((current) => [
      ...current,
      { id: transcriptIdRef.current, role: "user", text, final: true },
    ]);
    setDraft("");
  }

  const active = status !== "idle" && status !== "error";
  const statusLabel = {
    idle: "Ready when you are",
    connecting: "Connecting to Gemini…",
    listening: muted ? "Microphone paused" : "Listening",
    speaking: "Gemini is speaking",
    error: "Needs attention",
  }[status];
  const formattedTime = `${String(Math.floor(elapsed / 60)).padStart(2, "0")}:${String(
    elapsed % 60,
  ).padStart(2, "0")}`;

  return (
    <main className="app-shell">
      <header className="topbar">
        <a className="brand" href="#top" aria-label="Sonic home">
          <span className="brand-mark" aria-hidden="true">
            <i />
            <i />
            <i />
          </span>
          <span>Sonic</span>
        </a>
        <div className="model-pill">
          <span className="model-dot" /> Gemini 3.1 Flash Live
          <span className="preview-label">Preview</span>
        </div>
      </header>

      <section className="workspace" id="top">
        <div className="voice-stage">
          <div className="stage-copy">
            <p className="eyebrow">Native audio conversation</p>
            <h1>Say what&apos;s<br />on your mind.</h1>
            <p className="intro">
              A low-latency voice conversation with Gemini. Speak naturally,
              interrupt anytime, or type when it&apos;s easier.
            </p>
          </div>

          <div className={`orb-wrap ${active ? "is-active" : ""} ${status}`}>
            <div className="orbit orbit-one" />
            <div className="orbit orbit-two" />
            <div className="voice-orb">
              <div className="orb-glow" />
              <div className="wave" aria-hidden="true">
                {[0.45, 0.75, 1, 0.65, 0.9, 0.55, 0.78].map((weight, index) => (
                  <span
                    key={index}
                    style={{
                      height: `${16 + Math.max(level * 74, active ? 10 : 0) * weight}px`,
                    }}
                  />
                ))}
              </div>
            </div>
            <div className="status-readout">
              <span className="status-kicker">{active ? formattedTime : "LIVE VOICE"}</span>
              <strong>{statusLabel}</strong>
            </div>
          </div>

          <div className="controls">
            {!active ? (
              <button className="start-button" onClick={startConversation}>
                <span className="mic-icon" aria-hidden="true"><i /></span>
                {status === "connecting" ? "Connecting…" : "Start conversation"}
              </button>
            ) : (
              <>
                <button
                  className={`round-control ${muted ? "selected" : ""}`}
                  onClick={toggleMute}
                  aria-label={muted ? "Unmute microphone" : "Mute microphone"}
                >
                  <span className="mic-icon small" aria-hidden="true"><i /></span>
                </button>
                <button className="end-button" onClick={() => void stopConversation()}>
                  End conversation
                </button>
              </>
            )}
          </div>

          {!active && (
            <label className="voice-picker">
              <span>Voice</span>
              <select value={voice} onChange={(event) => setVoice(event.target.value)}>
                {voices.map((option) => (
                  <option key={option}>{option}</option>
                ))}
              </select>
            </label>
          )}

          {error && <p className="error-message">{error}</p>}
          {configured === false && !error && (
            <p className="setup-note">
              Add your Google AI Studio key to <code>.env</code> to begin.
            </p>
          )}
        </div>

        <aside className="conversation-panel">
          <div className="panel-heading">
            <div>
              <p className="eyebrow">Live transcript</p>
              <h2>Conversation</h2>
            </div>
            {transcripts.length > 0 && (
              <button className="clear-button" onClick={() => setTranscripts([])}>
                Clear
              </button>
            )}
          </div>

          <div className="transcript-list" ref={conversationRef}>
            {transcripts.length === 0 ? (
              <div className="empty-state">
                <span className="empty-spark">✦</span>
                <p>Your words and Gemini&apos;s replies will appear here.</p>
                <small>Nothing is saved after you leave.</small>
              </div>
            ) : (
              transcripts.map((item) => (
                <div className={`message ${item.role}`} key={item.id}>
                  <span className="speaker">
                    {item.role === "user" ? "You" : "Gemini"}
                  </span>
                  <p>{item.text}</p>
                </div>
              ))
            )}
          </div>

          <form className="text-composer" onSubmit={sendText}>
            <input
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              placeholder={active ? "Type a message…" : "Start a conversation to type"}
              disabled={!active}
              aria-label="Message Gemini"
            />
            <button disabled={!active || !draft.trim()} aria-label="Send message">
              <span aria-hidden="true">↑</span>
            </button>
          </form>
        </aside>
      </section>

      <footer>
        <span>PCM audio streams through your FastAPI server.</span>
        <span>Gemini may make mistakes.</span>
      </footer>
    </main>
  );
}
