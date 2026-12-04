// 共用小工具：平台偵測、時間格式、文字清理。

export const UA = navigator.userAgent || '';
export const isIOS =
  /iPad|iPhone|iPod/.test(UA) ||
  ((/Macintosh/.test(UA) || navigator.platform === 'MacIntel') && (navigator.maxTouchPoints || 0) > 1);
export const isIOSOtherBrowser = isIOS && /CriOS|FxiOS|EdgiOS|OPiOS|GSA\/|Line\/|FBAN|FBAV|Instagram|MicroMessenger|DuckDuckGo/.test(UA);
export const isStandalone =
  (typeof matchMedia === 'function' && matchMedia('(display-mode: standalone)').matches) || navigator.standalone === true;
export const isEdge = /Edg\//.test(UA);
export const isChromeDesktop = !isIOS && !/Android/.test(UA) && /Chrome\//.test(UA);
export const isAndroid = /Android/.test(UA);

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
export const pad2 = (n) => String(n).padStart(2, '0');

/** 毫秒 → HH:MM:SS */
export function fmtDur(ms) {
  ms = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(ms / 3600), m = Math.floor((ms % 3600) / 60), s = ms % 60;
  return `${pad2(h)}:${pad2(m)}:${pad2(s)}`;
}
/** 毫秒 → 「1 小時 5 分」這種人看的長度 */
export function fmtHuman(ms) {
  const min = Math.round(ms / 60000);
  if (min < 1) return '不到 1 分鐘';
  const h = Math.floor(min / 60), m = min % 60;
  return h ? `${h} 小時${m ? ` ${m} 分` : ''}` : `${m} 分鐘`;
}
export function fmtDate(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}/${pad2(d.getMonth() + 1)}/${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}
export function fmtClock(ts) {
  const d = new Date(ts);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}
export function fileStamp(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}_${pad2(d.getHours())}${pad2(d.getMinutes())}`;
}

/** 拉丁字母（英文）在字母中的比例，用來判斷中文模式裡是不是其實在講英文 */
export function latinRatio(text) {
  const latin = (text.match(/[A-Za-z]/g) || []).length;
  const cjk = (text.match(/[㐀-鿿豈-﫿]/g) || []).length;
  // 一個中文字資訊量約等於 2~3 個英文字母
  return latin + cjk ? latin / (latin + cjk * 2.5) : 0;
}
export const hasCJK = (t) => /[㐀-鿿豈-﫿]/.test(t);

/** 處理 iOS 偶爾把同一句吐兩次（"abc abc"）的情況 */
export function collapseRepeats(text) {
  let t = text.trim();
  const half = Math.floor(t.length / 2);
  if (t.length >= 8) {
    const a = t.slice(0, half).trim(), b = t.slice(half).trim();
    if (a && a === b) t = a;
  }
  // 連續重複 4 次以上的片段（Whisper 偶發的跳針）
  t = t.replace(/(.{2,40}?)(?:\s*\1){3,}/g, '$1');
  return t;
}

export function cleanText(text) {
  return collapseRepeats(String(text || '').replace(/\s+/g, ' ').trim());
}

/** 中文片段的接法：前後都沒標點就補「，」，英文單字之間補空白 */
export function joinParts(parts, lang) {
  if (lang === 'en') return parts.join(' ').replace(/\s+([,.?!;:])/g, '$1').replace(/\s+/g, ' ').trim();
  let out = '';
  for (const p of parts) {
    if (!out) { out = p; continue; }
    const a = out.slice(-1), b = p.slice(0, 1);
    if (/[A-Za-z0-9]/.test(a) && /[A-Za-z0-9]/.test(b)) out += ' ' + p;
    else if (/[，。？！、；：,.?!;:）」』…]/.test(a) || /[，。？！、；：,.?!;:）」』…]/.test(b)) out += p;
    else out += '，' + p;
  }
  return out;
}

export function debounce(fn, ms) {
  let t;
  const d = (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
  d.flush = (...a) => { clearTimeout(t); fn(...a); };
  return d;
}
