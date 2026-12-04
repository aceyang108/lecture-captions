// AudioWorklet：把麥克風聲音降頻成 16 kHz 單聲道，每 100 ms 傳一包給主執行緒。
class LcCapture extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const target = (options && options.processorOptions && options.processorOptions.targetRate) || 16000;
    this.ratio = sampleRate / target; // sampleRate 是 AudioWorkletGlobalScope 的全域變數
    this.out = new Float32Array(Math.ceil(target / 10));
    this.n = 0;
    this.sum = 0;
    this.cnt = 0;
    this.phase = 0;
  }
  _emit(v) {
    this.out[this.n++] = v;
    if (this.n === this.out.length) {
      this.port.postMessage(this.out.slice(0));
      this.n = 0;
    }
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    if (this.ratio <= 1.0001) {
      for (let i = 0; i < ch.length; i++) this._emit(ch[i]);
      return true;
    }
    // 盒狀濾波降頻（同時當作簡易的抗混疊）
    for (let i = 0; i < ch.length; i++) {
      this.sum += ch[i];
      this.cnt++;
      this.phase += 1;
      if (this.phase >= this.ratio) {
        this._emit(this.sum / this.cnt);
        this.sum = 0; this.cnt = 0; this.phase -= this.ratio;
      }
    }
    return true;
  }
}
registerProcessor('lc-capture', LcCapture);
