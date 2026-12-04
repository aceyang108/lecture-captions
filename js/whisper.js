// Whisper 離線辨識引擎（主執行緒部分）：麥克風 → 16 kHz → 斷句（VAD）→ Worker 辨識。
import { cleanText } from './util.js';

export const WHISPER_MODELS = {
  base:  { id: 'onnx-community/whisper-base', enc16: true, label: 'Base' },
  small: { id: 'Xenova/whisper-small', enc16: true, label: 'Small' },
  turbo: { id: 'onnx-community/whisper-large-v3-turbo', enc16: true, needF16: true, label: 'Large v3 Turbo' },
};

export async function gpuInfo() {
  if (!('gpu' in navigator)) return { webgpu: false, f16: false };
  try {
    const a = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
    if (!a) return { webgpu: false, f16: false };
    let desc = '';
    try { const i = a.info || (await a.requestAdapterInfo?.()); desc = [i?.vendor, i?.architecture, i?.description].filter(Boolean).join(' '); } catch {}
    return { webgpu: true, f16: a.features.has('shader-f16'), desc };
  } catch { return { webgpu: false, f16: false }; }
}

export function modelConfig(key, gpu) {
  const m = WHISPER_MODELS[key] || WHISPER_MODELS.small;
  if (!gpu.webgpu) {
    return { key: key + ':wasm', modelId: m.id, device: 'wasm', dtype: { encoder_model: 'q8', decoder_model_merged: 'q8' } };
  }
  const enc = gpu.f16 && m.enc16 ? 'fp16' : 'fp32';
  return { key: key + ':webgpu:' + enc, modelId: m.id, device: 'webgpu', dtype: { encoder_model: enc, decoder_model_merged: 'q4' } };
}

// Whisper 在安靜或雜音時常「腦補」的句子
const HALLU = [
  /^[\s.。,，!！?？…·-]*$/,
  /(字幕|字幕組|字幕组)(由|提供|製作|制作|志願者|志愿者)/,
  /amara\.org/i,
  /(請|请)不吝(點贊|点赞)|(訂閱|订阅).{0,6}(轉發|转发|打賞|打赏|點贊|点赞)/,
  /(明鏡|明镜)(與|与)?(點點|点点)/,
  /^(謝謝|谢谢|感謝|感谢)(大家|各位)?(的)?(收看|觀看|观看|收聽|收听)[。！!]*$/,
  /^(thanks|thank you)( (so|very) much)? for watching[.!]*$/i,
  /^(please )?(like and )?subscribe[.!]*$/i,
];
function isHallucination(text, durSec) {
  if (HALLU.some((r) => r.test(text))) return true;
  if (durSec < 1.6 && /^(thank you|thanks|you|bye|okay)[.!]*$/i.test(text)) return true;
  return false;
}

/** 以能量為基礎的斷句器：有人講話就收音，停頓約 0.6 秒或太長就切一段 */
class Segmenter {
  constructor(sr = 16000) {
    this.sr = sr;
    this.F = Math.round(sr * 0.03);   // 30 ms 一格
    this.reset();
  }
  reset() {
    this.pending = new Float32Array(0);
    this.noise = 0.006;
    this.inSeg = false;
    this.hot = 0;
    this.silence = 0;
    this.ring = [];
    this.frames = [];
    this.rms = [];
    this.segId = 0;
    this.samples = 0;
    this.segStartSample = 0;
  }
  get segDur() { return (this.frames.length * this.F) / this.sr; }
  /** 回傳事件陣列：{type:'start'|'end', id, audio?, startSample} */
  push(chunk) {
    const ev = [];
    let buf = chunk;
    if (this.pending.length) { buf = new Float32Array(this.pending.length + chunk.length); buf.set(this.pending); buf.set(chunk, this.pending.length); }
    let off = 0;
    while (buf.length - off >= this.F) {
      const f = buf.subarray(off, off + this.F);
      off += this.F;
      this._frame(f.slice(0), ev);
      this.samples += this.F;
    }
    this.pending = buf.slice(off);
    return ev;
  }
  _frame(f, ev) {
    let s = 0;
    for (let i = 0; i < f.length; i++) s += f[i] * f[i];
    const rms = Math.sqrt(s / f.length);
    const thr = Math.max(this.noise * 2.6, 0.0045);
    const speech = rms > thr;
    if (!this.inSeg) {
      // 背景噪音慢慢學
      this.noise = speech ? this.noise * 0.999 + rms * 0.001 : this.noise * 0.96 + rms * 0.04;
      this.noise = Math.min(Math.max(this.noise, 0.0008), 0.08);
      this.ring.push(f); if (this.ring.length > 10) this.ring.shift();
      this.hot = speech ? this.hot + 1 : 0;
      if (this.hot >= 3) {
        this.inSeg = true; this.silence = 0; this.segId++;
        this.frames = this.ring.slice(); this.rms = this.frames.map(() => thr);
        this.segStartSample = this.samples - (this.frames.length - 1) * this.F;
        this.ring = [];
        ev.push({ type: 'start', id: this.segId, startSample: this.segStartSample });
      }
      return;
    }
    this.frames.push(f); this.rms.push(rms);
    this.silence = speech ? 0 : this.silence + 1;
    const dur = this.segDur;
    if ((this.silence >= 20 && dur >= 0.6) || (dur >= 12 && this.silence >= 7)) {
      // 去掉尾巴多餘的安靜，只留 0.2 秒
      const keep = Math.max(1, this.frames.length - Math.max(0, this.silence - 7));
      this._end(ev, keep);
    } else if (dur >= 24) {
      // 太長還沒停：在最後 3 秒裡找最安靜的地方切
      const n = this.frames.length, look = Math.round(3 / 0.03);
      let best = n - 1, bestV = Infinity;
      for (let i = Math.max(1, n - look); i < n; i++) if (this.rms[i] < bestV) { bestV = this.rms[i]; best = i; }
      const rest = this.frames.slice(best), restRms = this.rms.slice(best);
      this._end(ev, best);
      this.inSeg = true; this.silence = 0; this.segId++;
      this.frames = rest; this.rms = restRms;
      this.segStartSample = this.samples - (rest.length - 1) * this.F;
      ev.push({ type: 'start', id: this.segId, startSample: this.segStartSample });
    }
  }
  _end(ev, keepFrames) {
    const frames = this.frames.slice(0, keepFrames);
    const audio = concat(frames);
    ev.push({ type: 'end', id: this.segId, audio, startSample: this.segStartSample, dur: audio.length / this.sr });
    this.inSeg = false; this.frames = []; this.rms = []; this.silence = 0; this.hot = 0;
  }
  current() { return this.inSeg ? concat(this.frames) : null; }
  forceEnd() { const ev = []; if (this.inSeg && this.frames.length) this._end(ev, this.frames.length); return ev; }
}
function concat(frames) {
  let n = 0; for (const f of frames) n += f.length;
  const out = new Float32Array(n); let o = 0;
  for (const f of frames) { out.set(f, o); o += f.length; }
  return out;
}

export class WhisperEngine {
  constructor(cb) {
    this.cb = cb;           // interim(text, lang) final(text, lang, at) state(s, info) error(code, msg, fatal) log(msg) progress(pct, label)
    this.worker = null;
    this.readyKey = '';
    this.want = false;
    this.lang = 'auto';
    this.lastLang = 'zh';
    this.seg = new Segmenter();
    this.queue = [];
    this.interimReq = null;
    this.busy = false;
    this.files = new Map();
    this.prev = { zh: '', en: '' };
    this.glossary = '';
    this.stats = { jobs: 0, avgMs: 0, dropped: 0, lastError: '', gpu: '' };
    this.toTaiwan = (t) => t;
    this._interimTimer = null;
    this._wantResolve = null;
  }
  get name() { return 'whisper'; }

  async _ensureWorker() {
    if (this.worker) return;
    const url = (self.__LC_TEST && self.__LC_TEST.whisperWorkerURL) || new URL('./whisper-worker.js', import.meta.url);
    this.worker = new Worker(url, { type: 'module' });
    this.worker.onmessage = (e) => this._onMsg(e.data);
    this.worker.onerror = (e) => {
      const msg = 'Whisper 背景程式錯誤：' + (e.message || '無法載入程式庫（第一次使用需要網路）');
      try { e.preventDefault?.(); } catch {}
      // 載入中就壞掉：讓等待中的 load() 失敗，並丟掉這個 worker，下次重建
      this._loadRej?.(new Error(msg));
      this._loadRes = this._loadRej = null;
      if (!this.readyKey) { try { this.worker.terminate(); } catch {} this.worker = null; }
      this.busy = false;
      this.cb.error('worker', msg, !this.readyKey);
    };
    try { const m = await import('./s2twp.js'); this.toTaiwan = m.toTaiwan; } catch (e) { this.cb.log?.('簡轉繁模組載入失敗：' + e.message); }
  }

  /** 下載並載入模型；可以先在設定頁按「先下載」，上課時就不用等 */
  async load(modelKey, gpu) {
    await this._ensureWorker();
    const cfg = modelConfig(modelKey, gpu);
    this.stats.gpu = gpu.webgpu ? `WebGPU${gpu.f16 ? '（fp16）' : ''} ${gpu.desc || ''}` : 'WASM（沒有 WebGPU，會很慢）';
    if (this.readyKey === cfg.key) return;
    if (this._loadP && this._loadKey === cfg.key) return this._loadP;
    this.files.clear();
    this._loadKey = cfg.key;
    this._loadP = new Promise((res, rej) => { this._loadRes = res; this._loadRej = rej; });
    this.cb.state('loading', '準備 Whisper 模型…');
    this.worker.postMessage({ type: 'load', ...cfg });
    try { await this._loadP; this.readyKey = cfg.key; }
    finally { this._loadP = null; }
  }

  _onMsg(m) {
    if (m.type === 'progress') {
      const p = m.p;
      if (p.file && (p.status === 'progress' || p.status === 'done' || p.status === 'initiate')) {
        const f = this.files.get(p.file) || { loaded: 0, total: 0 };
        if (p.total) f.total = p.total;
        if (p.loaded != null) f.loaded = p.loaded;
        if (p.status === 'done' && f.total) f.loaded = f.total;
        this.files.set(p.file, f);
        let L = 0, T = 0;
        for (const v of this.files.values()) { L += v.loaded; T += v.total; }
        if (T > 0) this.cb.progress?.(Math.min(100, (L / T) * 100), `下載模型 ${(L / 1048576).toFixed(0)} / ${(T / 1048576).toFixed(0)} MB`);
      }
    } else if (m.type === 'status') {
      this.cb.progress?.(null, m.text);
      this.cb.state('loading', m.text);
    } else if (m.type === 'ready') {
      this.cb.progress?.(100, '模型已就緒');
      this._loadRes?.();
    } else if (m.type === 'error') {
      this.stats.lastError = m.message;
      this._loadRej?.(new Error(m.message));
    } else if (m.type === 'log') {
      this.cb.log?.(m.text);
    } else if (m.type === 'result') {
      this._onResult(m);
    }
  }

  /** 在點擊事件裡同步建立 AudioContext（iOS/Safari 需要），再交給 start() */
  static makeContext() {
    let ctx;
    try { ctx = new AudioContext({ sampleRate: 16000 }); } catch { ctx = new AudioContext(); }
    try { ctx.resume(); } catch {}
    return ctx;
  }

  async start({ lang = 'auto', model = 'small', noiseSuppression = true, glossary = '', gpu, ctx }) {
    this.lang = lang;
    this.glossary = glossary;
    this.want = true;
    ctx = ctx || WhisperEngine.makeContext();
    this.ctx = ctx;
    try {
      await this.load(model, gpu);
    } catch (e) {
      try { await ctx.close(); } catch {}
      this.ctx = null;
      throw e;
    }
    if (!this.want) { try { await ctx.close(); } catch {} this.ctx = null; return; }
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: false, noiseSuppression, autoGainControl: true },
    });
    await ctx.audioWorklet.addModule(new URL('./capture-worklet.js', import.meta.url));
    const src = ctx.createMediaStreamSource(this.stream);
    const node = new AudioWorkletNode(ctx, 'lc-capture', { processorOptions: { targetRate: 16000 } });
    const mute = ctx.createGain(); mute.gain.value = 0;
    src.connect(node); node.connect(mute); mute.connect(ctx.destination);
    this.node = node; this.src = src;
    this.seg.reset();
    this.t0 = Date.now();
    node.port.onmessage = (e) => this._onAudio(e.data);
    if (ctx.state !== 'running') { try { await ctx.resume(); } catch {} }
    ctx.onstatechange = () => { if (this.want && ctx.state !== 'running' && ctx.state !== 'closed') ctx.resume().catch(() => {}); };
    this._onVis = () => { if (document.visibilityState === 'visible' && this.want && ctx.state !== 'running') ctx.resume().catch(() => {}); };
    document.addEventListener('visibilitychange', this._onVis);
    for (const t of this.stream.getAudioTracks()) {
      t.onended = () => { if (this.want) { this.cb.error('audio-capture', '麥克風中斷，正在重新連接…', false); this._reacquire(); } };
    }
    clearInterval(this._interimTimer);
    this._interimTimer = setInterval(() => this._maybeInterim(), 1100);
    this.cb.state('listening');
  }

  async _reacquire() {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: false, autoGainControl: true } });
      try { this.src.disconnect(); } catch {}
      this.stream = stream;
      this.src = this.ctx.createMediaStreamSource(stream);
      this.src.connect(this.node);
      for (const t of stream.getAudioTracks()) t.onended = () => { if (this.want) this._reacquire(); };
      this.cb.state('listening');
    } catch (e) {
      setTimeout(() => { if (this.want) this._reacquire(); }, 3000);
    }
  }

  setLang(lang) { this.lang = lang; }

  _onAudio(chunk) {
    if (!this.want) return;
    for (const ev of this.seg.push(chunk)) {
      if (ev.type === 'start') this.cb.state('heard');
      if (ev.type === 'end') { this._enqueueFinal(ev); this.cb.state('listening'); }
    }
  }

  _prompts() {
    // 提示詞＝專有名詞＋同語言的上一句（讓用字、標點前後一致），中文預設提示能讓 Whisper 輸出繁體
    const g = this.glossary.trim();
    const zh = [g, this.prev.zh.slice(-60) || '以下是繁體中文的課堂講座逐字稿。'].filter(Boolean).join('。');
    const en = [g, this.prev.en.slice(-120)].filter(Boolean).join('. ');
    return { promptZh: zh, promptEn: en };
  }

  _langFor(dur) {
    if (this.lang !== 'auto') return this.lang;
    return dur < 1.5 ? this.lastLang : 'auto';
  }

  _enqueueFinal(ev) {
    if (ev.dur < 0.45) return;
    const at = this.t0 + Math.round((ev.startSample / 16000) * 1000);
    this.queue.push({ id: ev.id, audio: ev.audio, final: true, lang: this._langFor(ev.dur), dur: ev.dur, at });
    if (this.interimReq && this.interimReq.id === ev.id) this.interimReq = null;
    if (this.queue.length > 4) this.cb.log?.('電腦處理速度跟不上，建議改用較小的模型');
    this._pump();
  }

  _maybeInterim() {
    if (!this.want || !this.seg.inSeg || this.seg.segDur < 1.0) return;
    if (this.busy || this.queue.length) return;
    const audio = this.seg.current();
    if (!audio) return;
    this.interimReq = { id: this.seg.segId, audio, final: false, lang: this.lang === 'auto' ? this.lastLang : this.lang, dur: audio.length / 16000 };
    this._pump();
  }

  _pump() {
    if (this.busy || !this.worker || !this.readyKey) return;
    let job = this.queue.shift();
    if (!job && this.interimReq) { job = this.interimReq; this.interimReq = null; }
    if (!job) { this._maybeResolveStop(); return; }
    this.busy = true;
    this.current = job;
    const { promptZh, promptEn } = this._prompts();
    const maxTokens = Math.min(220, Math.max(48, Math.round(job.dur * 9)));
    this.worker.postMessage({ type: 'job', id: job.id, audio: job.audio, final: job.final, lang: job.lang, promptZh, promptEn, maxTokens }, [job.audio.buffer]);
  }

  _onResult(m) {
    const job = this.current;
    this.busy = false;
    this.current = null;
    if (m.ms) { this.stats.jobs++; this.stats.avgMs = Math.round(this.stats.avgMs * 0.8 + m.ms * 0.2); }
    if (m.error) { this.stats.lastError = m.error; this.cb.log?.('Whisper：' + m.error); }
    let text = cleanText(m.text || '');
    const lang = m.lang === 'en' ? 'en' : 'zh';
    if (text && lang === 'zh') text = this.toTaiwan(text);
    if (text && isHallucination(text, job?.dur || 0)) { this.stats.dropped++; text = ''; }
    if (m.final) {
      if (m.lang === 'zh' || m.lang === 'en') this.lastLang = m.lang;
      if (this.shownInterimId === m.id) { this.shownInterimId = 0; this.cb.interim('', lang); }
      if (text) {
        this.prev[lang] = text;
        this.cb.final(text, lang === 'en' ? 'en-US' : 'zh-TW', job?.at);
      }
    } else if (this.seg.inSeg && this.seg.segId === m.id) {
      this.shownInterimId = m.id;
      this.cb.interim(text, lang === 'en' ? 'en-US' : 'zh-TW');
    }
    this._pump();
  }

  _maybeResolveStop() {
    if (!this.want && !this.busy && !this.queue.length && this._wantResolve) { const r = this._wantResolve; this._wantResolve = null; r(); }
  }

  async stop() {
    this.want = false;
    clearInterval(this._interimTimer);
    for (const ev of this.seg.forceEnd()) this._enqueueFinal(ev);
    this.interimReq = null;
    try { this.node && (this.node.port.onmessage = null); } catch {}
    try { this.src?.disconnect(); this.node?.disconnect(); } catch {}
    try { this.stream?.getTracks().forEach((t) => { t.onended = null; t.stop(); }); } catch {}
    try { await this.ctx?.close(); } catch {}
    if (this._onVis) document.removeEventListener('visibilitychange', this._onVis);
    this.ctx = null; this.stream = null; this.node = null; this.src = null;
    // 等最後幾段辨識完（最多 20 秒）
    if (this.busy || this.queue.length) {
      await Promise.race([new Promise((r) => { this._wantResolve = r; this._pump(); }), new Promise((r) => setTimeout(r, 20000))]);
    }
    this.cb.interim('', this.lastLang);
    this.cb.state('stopped');
  }
}
