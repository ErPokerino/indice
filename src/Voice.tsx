import { useEffect, useRef, useState } from "react";
import { AudioLines, Mic, MicOff, PhoneOff } from "lucide-react";
import { LiveCall } from "./LiveCall";
import { api, err, type Turn } from "./types";
import { Modal } from "./ui";

export function VoicePanel({ sessionId, online, saved, configure, close }: {
  sessionId: number;
  online: boolean;
  saved: () => void;
  configure: () => void;
  close: () => void;
}) {
  const [stage, setStage] = useState<"idle" | "connecting" | "live">("idle");
  const [speaking, setSpeaking] = useState(false);
  const [muted, setMuted] = useState(false);
  const [issue, setIssue] = useState("");
  const [lines, setLines] = useState({ user: "", assistant: "" });
  const newTurn = useRef(false);
  const call = useRef<LiveCall | null>(null);
  const supported = typeof navigator.mediaDevices?.getUserMedia === "function" &&
    typeof AudioContext !== "undefined" && typeof AudioWorkletNode !== "undefined";

  function start() {
    if (call.current || !supported || !online) return;
    setIssue("");
    setMuted(false);
    setSpeaking(false);
    setLines({ user: "", assistant: "" });
    setStage("connecting");
    try {
      call.current = new LiveCall({
        ready: () => setStage("live"),
        speaking: setSpeaking,
        words: (speaker, fragment) => {
          const reset = newTurn.current;
          newTurn.current = false;
          setLines((previous) => {
            const next = reset ? { user: "", assistant: "" } : { ...previous };
            next[speaker] += fragment;
            return next;
          });
        },
        turn: () => { newTurn.current = true; },
        saved,
        failure: (message) => { call.current = null; setStage("idle"); setIssue(message); },
      });
      void call.current.start(sessionId);
    } catch {
      call.current = null;
      setStage("idle");
      setIssue("Il browser non è riuscito ad aprire il dispositivo audio.");
    }
  }

  useEffect(() => {
    if (online && supported) start();
    return () => {
      call.current?.stop();
      call.current = null;
    };
  }, [sessionId, online, supported]);
  const status = !online
    ? "Gemini non configurato"
    : !supported
      ? "Audio in diretta non supportato"
      : stage === "idle"
        ? (issue ? "Chiamata non attiva" : "Connessione in corso…")
        : stage === "connecting"
          ? "Connessione in corso…"
          : speaking ? "Indice sta parlando" : muted ? "Microfono in pausa" : "Indice ti ascolta";

  return (
    <Modal title="Parla con Indice" className="voice-dialog"
      description="Parla liberamente. Puoi interrompere Indice e fare subito un’altra domanda." onClose={close}>
      <div className="voice-stage" data-active={stage === "live"} data-speaking={speaking}>
        <div className="voice-wave" aria-hidden="true">{[10, 22, 35, 18, 41, 29, 13].map((height, i) =>
          <i key={i} style={{ height, animationDelay: (i * -0.13) + "s" }} />)}</div>
        <strong role="status">{status}</strong>
      </div>
      {(lines.user || lines.assistant) && <div className="voice-lines" aria-label="Trascrizione in diretta">
        {lines.user && <p><b>Tu</b>{lines.user}</p>}
        {lines.assistant && <p><b>Indice</b>{lines.assistant}</p>}
      </div>}
      <p className="voice-note">{!online ? "Collega Gemini per avviare la conversazione vocale." : !supported
        ? "Apri Indice su localhost o HTTPS con un browser che supporta l’audio in diretta."
        : "Gemini riceve l’audio in diretta. I turni trascritti restano nella chat."}</p>
      {issue && <p role="alert">{issue}</p>}
      <footer className="actions">
        {!online ? <button type="button" className="primary" onClick={configure}>Configura Gemini</button> :
          stage === "idle" ? (issue ? <button type="button" className="primary" disabled={!supported} onClick={start}>
            <AudioLines size={16} />Riprova la chiamata</button> : null) :
          <>
            {stage === "live" && <button type="button" className="outline" aria-pressed={muted} onClick={() => {
              call.current?.mute(!muted); setMuted(!muted);
            }}>{muted ? <MicOff size={16} /> : <Mic size={16} />}{muted ? "Riattiva microfono" : "Silenzia microfono"}</button>}
            <button type="button" className="danger-btn" onClick={close}><PhoneOff size={16} /> Termina</button>
          </>}
      </footer>
    </Modal>
  );
}

type DictationState = "idle" | "recording" | "sending";
const DICTATION_LIMIT_MS = 90_000;

/** Dettatura dal microfono: l'audio viene trascritto dal backend e scritto nel compositore. */
export function useDictation(
  sessionId: number | undefined,
  insert: (text: string) => void,
  onError: (message: string) => void,
) {
  const [state, setState] = useState<DictationState>("idle");
  const recorder = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const limitTimer = useRef<number | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const cancelled = useRef(false);
  const insertRef = useRef(insert);
  const onErrorRef = useRef(onError);
  insertRef.current = insert;
  onErrorRef.current = onError;
  const supported =
    typeof navigator.mediaDevices?.getUserMedia === "function" &&
    typeof window.MediaRecorder !== "undefined";

  function clearLimitTimer() {
    if (limitTimer.current !== null) {
      window.clearTimeout(limitTimer.current);
      limitTimer.current = null;
    }
  }

  function cancel() {
    cancelled.current = true;
    clearLimitTimer();
    abortRef.current?.abort();
    abortRef.current = null;
    const device = recorder.current;
    if (device && device.state !== "inactive") {
      try { device.stop(); } catch { /* already stopped */ }
    }
    recorder.current = null;
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    setState("idle");
  }

  useEffect(() => cancel, [sessionId]);

  function stop() {
    clearLimitTimer();
    const device = recorder.current;
    if (device && device.state === "recording") device.stop();
  }

  async function start() {
    if (!sessionId || !supported || state !== "idle") return;
    cancelled.current = false;
    const targetSession = sessionId;
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      if (!cancelled.current) onErrorRef.current("Consenti l’accesso al microfono per dettare il messaggio.");
      return;
    }
    if (cancelled.current) {
      stream.getTracks().forEach((track) => track.stop());
      return;
    }
    const type = ["audio/webm", "audio/ogg", "audio/mp4"].find((candidate) =>
      MediaRecorder.isTypeSupported(candidate),
    );
    if (!type) {
      stream.getTracks().forEach((track) => track.stop());
      onErrorRef.current("Questo browser non registra un formato audio supportato.");
      return;
    }
    streamRef.current = stream;
    const chunks: Blob[] = [];
    const device = new MediaRecorder(stream, { mimeType: type });
    recorder.current = device;
    device.ondataavailable = (event) => {
      if (event.data.size) chunks.push(event.data);
    };
    device.onerror = () => {
      clearLimitTimer();
      stream.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
      recorder.current = null;
      setState("idle");
      if (!cancelled.current) onErrorRef.current("Errore durante la registrazione vocale.");
    };
    device.onstop = () => {
      clearLimitTimer();
      stream.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
      recorder.current = null;
      if (cancelled.current) {
        setState("idle");
        return;
      }
      const audio = new Blob(chunks, { type });
      if (!audio.size) {
        setState("idle");
        onErrorRef.current("Registrazione troppo breve. Riprova e parla per qualche secondo.");
        return;
      }
      setState("sending");
      const ctrl = new AbortController();
      abortRef.current = ctrl;
      const payload = new FormData();
      payload.set("audio", audio, "dettatura");
      api<{ text: string }>(`/sessions/${targetSession}/transcribe`, "POST", payload, ctrl.signal)
        .then((result) => {
          if (cancelled.current) return;
          if (result.text.trim()) insertRef.current(result.text.trim());
          else onErrorRef.current("Non ho rilevato parole nella registrazione.");
        })
        .catch((e) => {
          if (!ctrl.signal.aborted && !cancelled.current) onErrorRef.current(err(e));
        })
        .finally(() => {
          if (abortRef.current === ctrl) abortRef.current = null;
          setState("idle");
        });
    };
    device.start();
    setState("recording");
    limitTimer.current = window.setTimeout(() => {
      if (recorder.current === device) stop();
    }, DICTATION_LIMIT_MS);
  }

  return {
    state,
    supported,
    toggle: () => {
      if (state === "recording") stop();
      else void start();
    },
  };
}

export function useReplyVoice(sessionId: number | undefined, onError: (message: string) => void) {
  const [playing, setPlaying] = useState<number | null>(null);
  const active = useRef<symbol | null>(null);
  const synth = window.speechSynthesis;

  useEffect(() => {
    setPlaying(null);
    return () => {
      const wasPlaying = active.current !== null;
      active.current = null;
      if (wasPlaying) synth?.cancel();
    };
  }, [sessionId, synth]);

  function stop() {
    const wasPlaying = active.current !== null;
    active.current = null;
    if (wasPlaying) synth?.cancel();
    setPlaying(null);
  }

  function play(turn: Turn) {
    const stopping = playing === turn.id;
    stop();
    if (stopping) return;

    const text = turn.text
      .replace(/\`\`\`[\s\S]*?\`\`\`/g, " ")
      .replace(/\[(?:Web )?\d+\]/g, "")
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .replace(/[#*_\`|]/g, "")
      .replace(/\s+/g, " ");
    const chunks = text.trim().match(/.{1,200}(?:\s|$)|.{1,200}/g) ?? [];
    if (!chunks.length) return;
    const run = Symbol();
    active.current = run;
    setPlaying(turn.id);
    let index = 0;
    function speakNext() {
      if (active.current !== run) return;
      const text = chunks[index++];
      if (!text) {
        active.current = null;
        setPlaying(null);
        return;
      }
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.lang = document.documentElement.lang || "it";
      const voice = synth.getVoices().find((item) => item.localService && item.lang.startsWith(utterance.lang));
      if (voice) utterance.voice = voice;
      utterance.onend = speakNext;
      utterance.onerror = () => {
        if (active.current !== run) return;
        active.current = null;
        setPlaying(null);
        onError("La lettura vocale non è disponibile nel browser.");
      };
      synth.speak(utterance);
    }
    speakNext();
  }

  return { playing, stop, play: synth && typeof SpeechSynthesisUtterance !== "undefined" ? play : undefined };
}
