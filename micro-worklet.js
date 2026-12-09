// Capte le micro, rééchantillonne en 16 kHz mono et envoie des blocs PCM 16 bits (~100 ms).
class MicroProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / 16000;
    this.pos = 0;
    this.buffer = new Int16Array(1600);
    this.n = 0;
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    let peak = 0;
    // Rééchantillonnage simple par moyenne sur chaque fenêtre
    while (this.pos < ch.length) {
      const start = Math.floor(this.pos);
      const end = Math.min(ch.length, Math.floor(this.pos + this.ratio));
      let sum = 0, cnt = 0;
      for (let i = start; i < Math.max(end, start + 1); i++) { sum += ch[i]; cnt++; }
      const s = Math.max(-1, Math.min(1, sum / cnt));
      if (Math.abs(s) > peak) peak = Math.abs(s);
      this.buffer[this.n++] = s < 0 ? s * 0x8000 : s * 0x7fff;
      if (this.n === this.buffer.length) {
        this.port.postMessage({ pcm: this.buffer.buffer, peak }, [this.buffer.buffer]);
        this.buffer = new Int16Array(1600);
        this.n = 0;
        peak = 0;
      }
      this.pos += this.ratio;
    }
    this.pos -= ch.length;
    return true;
  }
}
registerProcessor('micro-processor', MicroProcessor);
