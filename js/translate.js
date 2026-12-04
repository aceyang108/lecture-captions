// 翻譯：英文 → 繁體中文（台灣）。
// 1) Google 免費端點（不需金鑰，會自動換備用端點）  2) Chrome 內建 Translator API（離線）  3) MyMemory（最後備援）

const TL_GOOGLE = 'zh-TW';
const TL_CHROME = 'zh-Hant';

async function fetchJSON(url, ms = 9000) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), ms);
  try {
    const r = await fetch(url, { signal: ac.signal, credentials: 'omit', referrerPolicy: 'no-referrer' });
    if (!r.ok) { const e = new Error('HTTP ' + r.status); e.status = r.status; throw e; }
    return await r.json();
  } finally { clearTimeout(t); }
}

const ENDPOINTS = {
  gtx: {
    url: (q, sl) => `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${sl}&tl=${TL_GOOGLE}&dt=t&q=${encodeURIComponent(q)}`,
    parse: (j) => (Array.isArray(j?.[0]) ? j[0].map((s) => (Array.isArray(s) ? s[0] || '' : '')).join('') : ''),
  },
  dict: {
    url: (q, sl) => `https://clients5.google.com/translate_a/t?client=dict-chrome-ex&sl=${sl}&tl=${TL_GOOGLE}&q=${encodeURIComponent(q)}`,
    parse: (j) => {
      if (j && Array.isArray(j.sentences)) return j.sentences.map((s) => s.trans || '').join('');
      if (Array.isArray(j)) {
        const a = j[0];
        if (typeof a === 'string') return a;
        if (Array.isArray(a)) {
          if (typeof a[0] === 'string') return a[0];
          if (Array.isArray(a[0])) return a.map((s) => s[0] || '').join('');
        }
      }
      return '';
    },
  },
  mymemory: {
    url: (q, sl) => `https://api.mymemory.translated.net/get?q=${encodeURIComponent(q)}&langpair=${sl}|${TL_GOOGLE}`,
    parse: (j) => {
      const t = j?.responseData?.translatedText || '';
      if (/MYMEMORY WARNING|QUERY LENGTH LIMIT/i.test(t)) throw new Error('MyMemory 額度用完');
      return t;
    },
  },
};

export class Translator {
  constructor(getSettings, log = () => {}) {
    this.getSettings = getSettings;
    this.log = log;
    this.order = ['gtx', 'dict', 'mymemory'];
    this.chrome = new Map(); // sourceLang -> Translator instance
    this.queue = [];
    this.active = 0;
    this.maxActive = 2;
    this.cooldownUntil = 0;
    this.onDone = () => {};
    this.onFail = () => {};
    this.stats = { ok: 0, fail: 0, last: '', provider: '' };
    addEventListener('online', () => this.retryFailed());
  }

  get chromeSupported() { return 'Translator' in self; }

  async chromeAvailability(sl = 'en') {
    if (!this.chromeSupported) return 'unsupported';
    try { return await self.Translator.availability({ sourceLanguage: sl, targetLanguage: TL_CHROME }); }
    catch (e) { return 'unavailable'; }
  }

  /** 建立（必要時下載）Chrome 內建翻譯模型。下載需要使用者剛點過按鈕，所以請在 click 裡呼叫。 */
  async prepareChrome(sl = 'en', onProgress = () => {}) {
    if (!this.chromeSupported) throw new Error('這個瀏覽器沒有內建翻譯（需要電腦版 Chrome 138 以上）');
    if (this.chrome.has(sl)) return this.chrome.get(sl);
    const p = self.Translator.create({
      sourceLanguage: sl,
      targetLanguage: TL_CHROME,
      monitor(m) { m.addEventListener('downloadprogress', (e) => onProgress(e.loaded)); },
    });
    this.chrome.set(sl, p);
    try { const t = await p; this.chrome.set(sl, t); return t; }
    catch (e) { this.chrome.delete(sl); throw e; }
  }

  async _viaChrome(text, sl) {
    const t = await this.prepareChrome(sl);
    return await t.translate(text);
  }

  async _viaWeb(text, sl) {
    let lastErr;
    for (const name of this.order) {
      try {
        const out = ENDPOINTS[name].parse(await fetchJSON(ENDPOINTS[name].url(text, sl)));
        if (!out) throw new Error('空的翻譯結果');
        if (this.order[0] !== name) this.order = [name, ...this.order.filter((n) => n !== name)];
        this.stats.provider = name === 'mymemory' ? 'MyMemory' : 'Google';
        return out;
      } catch (e) {
        lastErr = e;
        if (e.status === 429) this.cooldownUntil = Date.now() + 15000;
      }
    }
    throw lastErr || new Error('翻譯失敗');
  }

  /** 翻譯一段文字。provider：google / chrome；失敗會自動換另一種。 */
  async translate(text, sl = 'en', provider = this.getSettings().translator) {
    sl = sl.startsWith('en') ? 'en' : sl;
    if (provider === 'chrome' && this.chromeSupported) {
      try { const r = await this._viaChrome(text, sl); this.stats.provider = 'Chrome 內建'; return r; }
      catch (e) { this.log('Chrome 內建翻譯失敗，改用 Google：' + e.message); }
    }
    try { return await this._viaWeb(text, sl); }
    catch (e) {
      if (provider !== 'chrome' && this.chrome.size) {
        const inst = this.chrome.get(sl);
        if (inst && typeof inst.translate === 'function') { this.stats.provider = 'Chrome 內建'; return await inst.translate(text); }
      }
      throw e;
    }
  }

  /** 排隊翻譯一個段落（item.text → item.zh） */
  enqueue(item) {
    if (this.getSettings().translator === 'off') return;
    if (!this.queue.includes(item)) this.queue.push(item);
    this._pump();
  }

  _pump() {
    while (this.active < this.maxActive && this.queue.length) {
      const wait = this.cooldownUntil - Date.now();
      if (wait > 0) { setTimeout(() => this._pump(), wait + 50); return; }
      const item = this.queue.shift();
      this.active++;
      this.translate(item.text, item.lang)
        .then((zh) => { item.zh = zh; item.status = 'ok'; item.tries = 0; this.stats.ok++; this.onDone(item); })
        .catch((e) => {
          item.status = 'failed'; item.tries = (item.tries || 0) + 1; this.stats.fail++; this.stats.last = String(e.message || e);
          this.onFail(item, e);
          // 自動重試：5 秒、20 秒、60 秒…（離線時等網路回來）
          const delay = [5000, 20000, 60000, 120000][Math.min(item.tries - 1, 3)];
          setTimeout(() => { if (item.status === 'failed' && navigator.onLine !== false) this.enqueue(item); }, delay);
        })
        .finally(() => { this.active--; this._pump(); });
    }
  }

  retryFailed(items) {
    for (const it of items || this._failedRef?.() || []) if (it.status === 'failed') this.enqueue(it);
  }

  /** 講到一半的預覽翻譯：失敗就算了 */
  async preview(text, sl) {
    try { return await this.translate(text, sl); } catch { return ''; }
  }

  /** 設定頁的「測試翻譯」 */
  async test() {
    const sample = 'Today we will talk about network security and machine learning.';
    const report = [];
    for (const name of ['gtx', 'dict', 'mymemory']) {
      const t0 = performance.now();
      try {
        const out = ENDPOINTS[name].parse(await fetchJSON(ENDPOINTS[name].url(sample, 'en'), 8000));
        report.push({ name, ok: !!out, ms: Math.round(performance.now() - t0), out });
      } catch (e) { report.push({ name, ok: false, err: String(e.message || e) }); }
    }
    if (this.chromeSupported) {
      const av = await this.chromeAvailability('en');
      if (av === 'available') {
        try { const out = await this._viaChrome(sample, 'en'); report.push({ name: 'chrome', ok: true, out }); }
        catch (e) { report.push({ name: 'chrome', ok: false, err: String(e.message || e) }); }
      } else report.push({ name: 'chrome', ok: false, err: '狀態：' + av });
    }
    return report;
  }
}
