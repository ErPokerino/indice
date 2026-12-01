// Convert the device's native sample rate to 40 ms packets of mono PCM16.
class VoiceCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.packet = new Int16Array(640);
    this.offset = this.phase = this.sum = this.count = 0;
  }
  process(inputs) {
    const input = inputs[0]?.[0];
    if (!input) return true;
    for (const sample of input) {
      this.sum += sample;
      this.count++;
      this.phase += 16000;
      if (this.phase < sampleRate) continue;
      this.phase -= sampleRate;
      this.packet[this.offset++] = Math.round(Math.max(-1, Math.min(1, this.sum / this.count)) * 32767);
      this.sum = this.count = 0;
      if (this.offset === this.packet.length) {
        this.port.postMessage(this.packet.buffer, [this.packet.buffer]);
        this.packet = new Int16Array(640);
        this.offset = 0;
      }
    }
    return true;
  }
}
registerProcessor("indice-voice", VoiceCapture);
