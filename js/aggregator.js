// 把辨識器吐出來的「一小句一小句」合併成適合閱讀與翻譯的段落。
// 規則：遇到句尾標點且夠長、太長、或講者停頓 1.5 秒，就收成一段。
import { joinParts, cleanText } from './util.js';

export class Aggregator {
  constructor({ onItem, onLive, pauseMs = 1500 }) {
    this.onItem = onItem;
    this.onLive = onLive;
    this.pauseMs = pauseMs;
    this.buf = null;
    this.interim = '';
    this.interimLang = 'zh';
    this.timer = null;
  }

  static langOf(code) { return String(code || '').toLowerCase().startsWith('en') ? 'en' : 'zh'; }

  push(text, langCode, at = Date.now()) {
    const lang = Aggregator.langOf(langCode);
    text = cleanText(text);
    if (!text) return;
    if (this.buf && this.buf.lang !== lang) this.flush();
    if (!this.buf) this.buf = { lang, parts: [], at };
    this.buf.parts.push(text);
    this._arm();
    if (this._full()) this.flush();
    else this._live();
  }

  setInterim(text, langCode) {
    this.interim = text || '';
    this.interimLang = Aggregator.langOf(langCode);
    // 還有人在講話時延後收段
    if (this.interim && this.buf) this._arm();
    this._live();
  }

  _joined() { return this.buf ? joinParts(this.buf.parts, this.buf.lang) : ''; }

  _full() {
    const t = this._joined();
    const L = t.length;
    if (this.buf.lang === 'en') return (L >= 40 && /[.?!]["')\]]?$/.test(t)) || L >= 150;
    return (L >= 18 && /[。？！?!]$/.test(t)) || L >= 90;
  }

  _arm() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), this.pauseMs);
  }

  flush() {
    clearTimeout(this.timer); this.timer = null;
    if (!this.buf) return;
    const text = this._joined();
    const { lang, at } = this.buf;
    this.buf = null;
    if (text) this.onItem({ lang, text, at });
    this._live();
  }

  _live() {
    this.onLive({ buf: this._joined(), bufLang: this.buf?.lang || this.interimLang, interim: this.interim, interimLang: this.interimLang });
  }
}
