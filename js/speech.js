// 瀏覽器內建語音辨識（Web Speech API）＋「永不自動停止」的看門狗。
// - Chrome / Edge（電腦）：continuous 模式，一結束就立刻重開。
// - iPhone / iPad Safari：短句模式（每句話結束就換一個新的辨識物件），
//   這是目前 iOS 上最穩的做法；另有看門狗處理 Safari 卡住不回應的情況。
import { isIOS, cleanText } from './util.js';

const SR = self.SpeechRecognition || self.webkitSpeechRecognition;
export const speechSupported = !!SR;

/** 查詢「裝置端離線辨識」狀態：available / downloadable / downloading / unavailable / unsupported */
export async function localSpeechStatus(lang) {
  if (!SR) return 'unsupported';
  try {
    if (typeof SR.available === 'function') return await SR.available({ langs: [lang], processLocally: true });
    if (typeof SR.availableOnDevice === 'function') return await SR.availableOnDevice(lang);
  } catch (e) { return 'unavailable'; }
  return 'unsupported';
}
export async function installLocalSpeech(lang) {
  if (typeof SR?.install === 'function') return await SR.install({ langs: [lang], processLocally: true });
  if (typeof SR?.installOnDevice === 'function') return await SR.installOnDevice(lang);
  throw new Error('這個瀏覽器不支援下載離線語音包');
}

export class WebSpeechEngine {
  /**
   * @param {object} cb 回呼：interim(text, lang) final(text, lang) state(s, info) error(code, msg, fatal) gap(ms) log(msg) needTap()
   */
  constructor(cb) {
    this.cb = cb;
    this.want = false;
    this.gen = 0;
    this.s = null;
    this.state = 'idle';
    this.lang = 'zh-TW';
    this.local = false;
    this.mode = 'auto';
    this.hadSuccess = false;
    this.failStreak = 0;
    this.needTap = false;
    this.hiddenAt = 0;
    this.lastFinal = null;
    this.stats = { sessions: 0, restarts: 0, errors: {}, lastError: '', lastLog: '' };
    this._restartTimer = null;
    this._wd = null;
    this._stopResolve = null;
    this._onVis = () => this._visibility();
  }

  get name() { return 'webspeech'; }
  get continuous() {
    if (this.mode === 'continuous') return true;
    if (this.mode === 'short') return false;
    return !isIOS;
  }

  _log(msg) { this.stats.lastLog = msg; this.cb.log?.(msg); }
  _setState(s, info) { this.state = s; this.cb.state?.(s, info); }

  start({ lang, local = false, mode = 'auto' } = {}) {
    if (!SR) throw new Error('這個瀏覽器不支援語音辨識。iPhone/iPad 請用 Safari，電腦請用 Chrome。');
    if (lang) this.lang = lang;
    this.local = local;
    this.mode = mode;
    this.want = true;
    this.needTap = false;
    this.failStreak = 0;
    document.addEventListener('visibilitychange', this._onVis);
    clearInterval(this._wd);
    this._wd = setInterval(() => this._tick(), 1000);
    // 第一次 start() 必須在使用者點擊的同一個事件裡呼叫（iOS 規定），所以這裡直接同步啟動
    this._spawn();
  }

  /** 停止。回傳的 Promise 在最後一句定稿後才 resolve。 */
  stop() {
    this.want = false;
    this.needTap = false;
    clearTimeout(this._restartTimer);
    clearInterval(this._wd);
    document.removeEventListener('visibilitychange', this._onVis);
    const s = this.s;
    if (!s || s.ended) { this._setState('stopped'); return Promise.resolve(); }
    return new Promise((resolve) => {
      this._stopResolve = resolve;
      try { s.rec.stop(); } catch {}
      // Chrome 會在 stop() 後補送最後一句；最多等 1.5 秒
      setTimeout(() => {
        if (this.s === s && !s.ended) {
          this._commitInterim(s);
          this.gen++;
          s.ended = true;
          try { s.rec.abort(); } catch {}
          this._finishStop();
        }
      }, 1500);
    });
  }

  _finishStop() {
    this._setState('stopped');
    const r = this._stopResolve; this._stopResolve = null; r?.();
  }

  /** 錄音中切換語言：先把講到一半的字存下來，再用新語言重開 */
  setLang(lang) {
    if (lang === this.lang) return;
    this.lang = lang;
    if (this.want) { if (this.s) this._commitInterim(this.s); this._hardRestart('切換語言', 80); }
  }

  /** iOS 需要使用者點一下才能重開麥克風時，由按鈕呼叫 */
  resumeFromTap() {
    if (!this.want) return;
    this.needTap = false;
    this.failStreak = 0;
    this._spawn();
  }

  _spawn() {
    clearTimeout(this._restartTimer);
    if (!this.want || this.needTap) return;
    if (isIOS && document.visibilityState === 'hidden') return; // 回到前景時再開
    const gen = ++this.gen;
    let rec;
    try { rec = new SR(); }
    catch (e) { this.want = false; this.cb.error('init', '無法建立語音辨識：' + e.message, true); return; }
    rec.lang = this.lang;
    rec.continuous = this.continuous;
    rec.interimResults = true;
    rec.maxAlternatives = 1;
    if (this.local) {
      if ('processLocally' in rec) rec.processLocally = true;
      else if ('mode' in rec) rec.mode = 'ondevice-only';
    }
    const now = performance.now();
    const s = { gen, rec, lang: this.lang, startedAt: now, lastEventAt: now, lastResultAt: 0, interim: '', committed: new Set(), gotResult: false, ended: false, error: '' };
    this.s = s;
    const alive = () => gen === this.gen;
    rec.onstart = () => { if (!alive()) return; s.lastEventAt = performance.now(); this._setState('listening'); };
    rec.onaudiostart = rec.onsoundstart = rec.onspeechstart = () => { if (alive()) s.lastEventAt = performance.now(); };
    rec.onspeechend = rec.onsoundend = rec.onaudioend = () => { if (alive()) s.lastEventAt = performance.now(); };
    rec.onresult = (e) => { if (alive()) this._onResult(s, e); };
    rec.onerror = (e) => { if (alive()) this._onError(s, e); };
    rec.onend = () => { if (alive()) this._onEnd(s); };
    rec.onnomatch = () => { if (alive()) s.lastEventAt = performance.now(); };
    this._setState(this.stats.sessions ? 'restarting' : 'starting');
    try { rec.start(); this.stats.sessions++; }
    catch (e) { this._log('start() 失敗：' + e.message); this._scheduleRestart(600); }
  }

  _onResult(s, e) {
    const now = performance.now();
    s.lastEventAt = now; s.lastResultAt = now;
    if (!s.gotResult) { s.gotResult = true; this.hadSuccess = true; this.failStreak = 0; }
    let interim = '';
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const r = e.results[i];
      const txt = r && r[0] ? r[0].transcript : '';
      if (r.isFinal) {
        if (!s.committed.has(i)) { s.committed.add(i); this._final(s, txt); }
      } else interim += txt;
    }
    s.interim = interim;
    this.cb.interim(cleanText(interim), s.lang);
    if (this.state !== 'listening') this._setState('listening');
  }

  _final(s, txt) {
    const t = cleanText(txt);
    s.interim = '';
    if (!t) return;
    const now = performance.now();
    // iOS 偶爾把同一句定稿兩次
    if (this.lastFinal && this.lastFinal.text === t && now - this.lastFinal.at < 5000) return;
    this.lastFinal = { text: t, at: now };
    this.cb.final(t, s.lang);
    this.cb.interim('', s.lang);
  }

  _commitInterim(s) {
    if (s && s.interim) { const t = s.interim; s.interim = ''; this._final(s, t); }
  }

  _onError(s, e) {
    const code = e.error || 'unknown';
    s.error = code;
    s.lastEventAt = performance.now();
    this.stats.lastError = code;
    this.stats.errors[code] = (this.stats.errors[code] || 0) + 1;
    if (code === 'no-speech' || code === 'aborted') return; // 正常：安靜太久或我們自己中止，onend 會重開
    // 裝置端辨識沒有語言包時，Chrome 回報 service-not-allowed（MDN），不是麥克風被拒：改用雲端繼續
    if (this.local && (code === 'service-not-allowed' || code === 'language-not-supported')) {
      this.local = false;
      this.cb.error(code, '這個語言還沒有可用的離線語音包，已自動改用雲端辨識（需要網路）。', false);
      return;
    }
    if (code === 'not-allowed' || code === 'service-not-allowed') {
      if (!this.hadSuccess) {
        this.want = false;
        this.cb.error(code, isIOS
          ? '麥克風或語音辨識被拒絕。請到「設定 › 一般 › 鍵盤」開啟聽寫，並在 Safari 網站設定把麥克風設為允許，然後重新整理。'
          : '麥克風被拒絕。請點網址列左邊的圖示，把麥克風改成允許，然後重新整理。', true);
      } else {
        this.needTap = true;
        this.cb.needTap?.();
      }
      return;
    }
    if (code === 'language-not-supported') {
      if (this.local) { this.local = false; this.cb.error(code, '裝置端離線辨識不支援這個語言，已自動改用雲端辨識。', false); }
      else { this.want = false; this.cb.error(code, '這個瀏覽器不支援所選的辨識語言。', true); }
      return;
    }
    if (code === 'network') { this._setState('offline'); this.cb.error(code, '網路中斷，辨識會在網路恢復後自動繼續…', false); return; }
    if (code === 'audio-capture') { this.cb.error(code, '抓不到麥克風（可能被其他 App 占用），持續重試中…', false); return; }
    this.cb.error(code, '辨識發生錯誤（' + code + '），自動重試中…', false);
  }

  _onEnd(s) {
    s.ended = true;
    this._commitInterim(s);
    if (!this.want) { this._finishStop(); return; }
    if (this.needTap) return;
    const dur = performance.now() - s.startedAt;
    let delay;
    if (s.error === 'network' || s.error === 'audio-capture') {
      this.failStreak++;
      delay = Math.min(1000 * 2 ** Math.min(this.failStreak, 4), 15000);
    } else if (!s.gotResult && dur < 1500 && s.error !== 'no-speech') {
      this.failStreak++;
      delay = Math.min(250 * this.failStreak, 3000);
    } else {
      delay = isIOS ? 120 : 50;
    }
    this.stats.restarts++;
    this._setState(s.error === 'network' ? 'offline' : 'restarting');
    this._scheduleRestart(delay);
  }

  _scheduleRestart(ms) {
    clearTimeout(this._restartTimer);
    this._restartTimer = setTimeout(() => this._spawn(), ms);
  }

  /** 丟掉目前的辨識物件（不等它的 onend），稍後開新的 */
  _hardRestart(reason, delay = 350) {
    if (reason) this._log(reason);
    const s = this.s;
    this.gen++;
    if (s && !s.ended) { s.ended = true; try { s.rec.abort(); } catch {} }
    this.stats.restarts++;
    this._setState('restarting');
    this._scheduleRestart(delay);
  }

  _tick() {
    if (!this.want || this.needTap) return;
    const s = this.s;
    if (!s || s.ended) return;
    const now = performance.now();
    if (this.state !== 'listening' && now - s.startedAt > 8000 && !s.gotResult && now - s.lastEventAt > 8000) {
      return this._hardRestart('辨識啟動逾時，重新啟動');
    }
    const stall = isIOS ? 4000 : 9000;
    if (s.interim && s.lastResultAt && now - s.lastResultAt > stall) {
      this._commitInterim(s);
      return this._hardRestart('辨識卡住了，已先存下這句並重新開始', 200);
    }
    const idle = isIOS ? 15000 : 30000;
    if (now - s.lastEventAt > idle) return this._hardRestart('一段時間沒有回應，重新啟動辨識', 200);
  }

  _visibility() {
    if (document.visibilityState === 'hidden') { this.hiddenAt = Date.now(); return; }
    if (!this.want) return;
    const gap = this.hiddenAt ? Date.now() - this.hiddenAt : 0;
    this.hiddenAt = 0;
    const s = this.s;
    const dead = !s || s.ended || performance.now() - s.lastEventAt > 5000;
    if (isIOS || dead) {
      if (isIOS && gap > 2000) this.cb.gap?.(gap);
      if (this.needTap) return;
      this._hardRestart(null, 150);
    }
  }
}
