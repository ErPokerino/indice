type Speaker = "user" | "assistant";
type CallEvents = {
  ready: () => void;
  speaking: (active: boolean) => void;
  words: (speaker: Speaker, text: string) => void;
  turn: () => void;
  saved: () => void;
  failure: (reason: string) => void;
};

export class LiveCall {
  private context = new AudioContext();
  private socket?: WebSocket;
  private stream?: MediaStream;
  private sourceNode?: MediaStreamAudioSourceNode;
  private mic?: AudioWorkletNode;
  private output = new Set<AudioBufferSourceNode>();
  private playbackAt = 0;
  private closed = false;
  private ready = false;
  private muted = false;
  private timeout?: number;

  constructor(private events: CallEvents) {}

  async start(session: number) {
    try {
      await this.context.resume();
      if (this.closed) return;
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      if (this.closed) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      this.stream = stream;
      const track = stream.getAudioTracks()[0];
      if (track) track.onended = () => this.fail("Il microfono è stato scollegato.");
      await this.context.audioWorklet.addModule("/voice-capture.js");
      if (this.closed) return;
      const socket = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/sessions/${session}/voice-live`);
      this.socket = socket;
      socket.binaryType = "arraybuffer";
      this.timeout = window.setTimeout(() => this.fail("Gemini Live non ha risposto in tempo. Riprova."), 30000);
      this.mic = new AudioWorkletNode(this.context, "indice-voice", { numberOfOutputs: 0 });
      this.sourceNode = this.context.createMediaStreamSource(stream);
      this.sourceNode.connect(this.mic);
      this.mic.port.onmessage = ({ data }) => {
        if (this.ready && !this.muted && socket.readyState === WebSocket.OPEN) {
          if (socket.bufferedAmount > 256000) this.fail("La rete è troppo lenta per continuare la chiamata.");
          else socket.send(data);
        }
      };
      socket.onmessage = ({ data }) => {
        if (this.closed) return;
        if (data instanceof ArrayBuffer) {
          this.play(data);
          return;
        }
        let parsed: { event?: string; text?: string };
        try {
          parsed = JSON.parse(data);
        } catch {
          return;
        }
        const { event, text = "" } = parsed;
        if (event === "ready") {
          clearTimeout(this.timeout);
          this.ready = true;
          this.events.ready();
        } else if (event === "user" || event === "assistant") this.events.words(event, text);
        else if (event === "interrupted") this.silence();
        else if (event === "turn") this.events.turn();
        else if (event === "saved") this.events.saved();
        else if (event === "error") this.fail(text);
      };
      socket.onerror = () => this.fail("Impossibile collegarsi al servizio vocale.");
      socket.onclose = () => this.fail("La chiamata è terminata. Puoi riconnetterti.");
    } catch (error) {
      this.fail(error instanceof DOMException && error.name === "NotAllowedError"
        ? "Consenti l’accesso al microfono nelle impostazioni del browser e riprova."
        : "Impossibile attivare l’audio. Controlla il microfono e riprova.");
    }
  }

  mute(value: boolean) {
    this.muted = value;
    this.stream?.getAudioTracks().forEach((track) => { track.enabled = !value; });
    if (value && this.ready && this.socket?.readyState === WebSocket.OPEN) this.socket.send("pause");
  }

  private play(data: ArrayBuffer) {
    if (!data.byteLength || data.byteLength % 2) return;
    const samples = new Int16Array(data);
    const buffer = this.context.createBuffer(1, samples.length, 24000);
    const channel = buffer.getChannelData(0);
    for (let i = 0; i < samples.length; i++) channel[i] = samples[i] / 32768;
    const source = this.context.createBufferSource();
    source.buffer = buffer;
    source.connect(this.context.destination);
    if (!this.output.size) this.events.speaking(true);
    this.output.add(source);
    source.onended = () => {
      source.disconnect();
      this.output.delete(source);
      if (!this.closed && !this.output.size) this.events.speaking(false);
    };
    this.playbackAt = Math.max(this.context.currentTime + 0.012, this.playbackAt);
    source.start(this.playbackAt);
    this.playbackAt += buffer.duration;
  }

  private silence() {
    this.output.forEach((source) => { source.onended = null; source.stop(); source.disconnect(); });
    this.output.clear();
    this.playbackAt = 0;
    if (!this.closed) this.events.speaking(false);
  }

  private fail(reason: string) {
    if (this.closed) return;
    this.stop();
    this.events.failure(reason);
  }

  stop() {
    if (this.closed) return;
    this.closed = true;
    this.ready = false;
    clearTimeout(this.timeout);
    this.stream?.getTracks().forEach((track) => track.stop());
    this.sourceNode?.disconnect();
    this.sourceNode = undefined;
    if (this.mic) { this.mic.port.close(); this.mic.disconnect(); }
    this.silence();
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send("end");
    this.socket?.close();
    void this.context.close().catch(() => undefined);
  }
}
