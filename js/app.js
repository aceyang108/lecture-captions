// 講稿即時字幕：主程式（畫面、講稿管理、匯出）。
import {
  $, $$, isIOS, isIOSOtherBrowser, isStandalone, isChromeDesktop, isEdge, isAndroid, UA,
  fmtDur, fmtHuman, fmtDate, fmtClock, fileStamp, latinRatio, hasCJK, uid, pad2,
} from './util.js';
import { Store, itemKey } from './store.js';
import { Translator } from './translate.js';
import { Aggregator } from './aggregator.js';
import { WebSpeechEngine, speechSupported, localSpeechStatus, installLocalSpeech } from './speech.js';
import { WhisperEngine, gpuInfo } from './whisper.js';

const VERSION = '1.0.1';
const RESUME_WINDOW_MS = 30 * 60 * 1000; // 停止後 30 分鐘內再按開始＝同一場講稿

const DEFAULT_PROMPT = `以下是一場講座的逐字稿，由語音辨識自動產生（英文部分已機器翻譯），可能有錯字或斷句不準，請依上下文理解。

請幫我：
1. 用 3～5 句話說明這場講座的主旨。
2. 條列講者的重點（每點一句，盡量保留講者舉的例子與數據）。
3. 列出 3 個適合寫進心得的觀點或啟發。
4. 回答我在最後附上的問題；逐字稿沒有提到的就說沒提到，不要編造。

我的問題：
（貼上老師的題目）`;

const DEFAULTS = {
  engine: 'webspeech', lang: 'zh-TW', local: false, iosMode: 'auto',
  translator: 'google', preview: false,
  whisperLang: 'auto', whisperModel: 'small', noiseSuppression: true, glossary: '',
  fontSize: isIOS || isAndroid ? 20 : 22, showSrc: true, autoScroll: true, theme: 'auto', wakeLock: true,
  aiPrompt: DEFAULT_PROMPT,
  exportFmt: 'zh', exportTs: true, exportStar: false,
};

// ───────── 狀態 ─────────
let settings = loadSettings();
const store = new Store();
const logs = [];
let session = null;          // 目前講稿的基本資料
let items = [];              // 目前講稿的段落
let recording = false;
let busy = false;            // 開始／停止處理中
let engine = null;
let wakeLock = null;
let gpu = null;
let stick = true;
let exportTarget = null;     // 匯出對話框正在處理的講稿 {meta, items}
let previewText = '';
let lastStopAt = 0;
let latinStreak = 0;

const el = {
  app: $('#app'), title: $('#title'), titleInput: $('#titleInput'), pill: $('#pill'), pillText: $('#pillText'),
  timer: $('#timer'), meta: $('#meta'), scroller: $('#scroller'), list: $('#list'), live: $('#live'),
  empty: $('#empty'), banners: $('#banners'), jump: $('#jump'), recBtn: $('#recBtn'),
  langBig: $('#langBig'), langLbl: $('#langLbl'), toast: $('#toast'), blackout: $('#blackout'),
  tap: $('#tapOverlay'),
};

// ───────── 設定 ─────────
function loadSettings() {
  try { return { ...DEFAULTS, ...JSON.parse(localStorage.getItem('lc.settings.v1') || '{}') }; }
  catch { return { ...DEFAULTS }; }
}
function saveSettings() { try { localStorage.setItem('lc.settings.v1', JSON.stringify(settings)); } catch {} }

// ───────── 小工具 ─────────
function mk(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}
function icon(id, cls = 'ic') {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.setAttribute('class', cls);
  const u = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  u.setAttribute('href', '#' + id);
  s.append(u);
  return s;
}
let toastTimer;
function toast(msg, ms = 2600) {
  // 對話框開著時，把提示搬進對話框裡，才不會被遮住
  const host = document.querySelector('dialog[open]') || document.body;
  if (el.toast.parentNode !== host) host.append(el.toast);
  el.toast.textContent = msg;
  el.toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.toast.classList.remove('show'), ms);
}
function log(msg) {
  const line = `${fmtClock(Date.now())} ${msg}`;
  logs.push(line); if (logs.length > 80) logs.shift();
  if ($('#dlgSet').open) renderDiag();
}

// ───────── 講稿 ─────────
function newMeta() {
  const now = Date.now();
  const d = new Date(now);
  return {
    id: uid(), title: `講座 ${d.getMonth() + 1}/${d.getDate()} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`,
    startedAt: now, updatedAt: now, lastSeenAt: now, baseMs: 0, runStartedAt: null, active: false, seq: 0,
    count: 0, chars: 0, version: 1,
  };
}
function totalMs(meta = session) {
  if (!meta) return 0;
  return meta.baseMs + (meta.runStartedAt ? (recording && meta === session ? Date.now() : meta.lastSeenAt) - meta.runStartedAt : 0);
}
function saveMeta() {
  if (!session) return;
  session.updatedAt = Date.now();
  session.count = items.filter((x) => x.kind !== 'system').length;
  session.chars = items.reduce((n, x) => n + (x.text?.length || 0), 0);
  store.queueSession(session);
}
function setSession(meta, list) {
  session = meta;
  items = list || [];
  previewText = '';
  renderAll();
  updateHeader();
}
function ensureSession() {
  if (!session) setSession(newMeta(), []);
  return session;
}

function addItem(partial) {
  ensureSession();
  const seq = ++session.seq;
  const at = partial.at || Date.now();
  const it = {
    key: itemKey(session.id, seq), sid: session.id, seq, kind: 'speech', lang: 'zh', text: '', zh: '', status: 'ok', star: false,
    ...partial, at, t: Math.max(0, at - session.startedAt),
  };
  items.push(it);
  el.empty.hidden = true;
  el.list.append(itemNode(it));
  store.queueItem(it);
  saveMeta();
  maybeScroll();
  return it;
}
function updateItem(it) {
  const n = el.list.querySelector(`[data-key="${CSS.escape(it.key)}"]`);
  if (n) fillItem(n, it);
  store.queueItem(it);
  if ($('#dlgExport').open && exportTarget?.meta === session) renderExportPreview();
}
function addSystem(text) { return addItem({ kind: 'system', text, zh: text, lang: 'zh' }); }

const agg = new Aggregator({
  onItem: ({ lang, text, at }) => {
    let L = lang;
    if (L === 'zh' && latinRatio(text) > 0.65 && /[A-Za-z]{2,}(?:\W+[A-Za-z]{2,}){2,}/.test(text)) L = 'en';
    else if (L === 'en' && hasCJK(text) && latinRatio(text) < 0.3) L = 'zh';
    const needTr = L === 'en';
    const status = needTr ? (settings.translator === 'off' ? 'none' : 'pending') : 'ok';
    const it = addItem({ kind: 'speech', lang: L, text, zh: needTr ? '' : text, status, at });
    previewText = '';
    if (status === 'pending') translator.enqueue(it);
    // 中文模式卻連續聽到英文：建議切換（英文模式辨識英文準很多）
    latinStreak = lang === 'zh' && L === 'en' ? latinStreak + 1 : 0;
    if (latinStreak >= 2 && settings.engine === 'webspeech' && !settings.lang.startsWith('en') && recording) {
      latinStreak = 0;
      showBanner('suggest-en', '講者好像在講英文。切換成英文辨識會準很多（之後可再按「中／EN」切回來）。', '', [
        ['切換成英文', (b) => { b.remove(); if (!settings.lang.startsWith('en')) $('#langBtn').click(); }, true],
      ]);
    }
  },
  onLive: (live) => renderLive(live),
});

const translator = new Translator(() => settings, log);
translator._failedRef = () => items.filter((x) => x.status === 'failed');
translator.onDone = (it) => updateItem(it);
translator.onFail = (it, e) => { log('翻譯失敗：' + (e.message || e)); updateItem(it); };

// ───────── 畫面 ─────────
function fillItem(a, it) {
  a.className = 'item' + (it.kind !== 'speech' ? ' ' + it.kind : '') + (it.star ? ' starred' : '') + (it.status === 'pending' ? ' pending' : '');
  a.replaceChildren();
  if (it.kind === 'system') { a.append(mk('p', 'zh', it.text)); return; }
  const meta = mk('div', 'meta');
  meta.append(mk('time', '', fmtDur(it.t)));
  if (it.kind === 'note') meta.append(mk('span', 'tag', '筆記'));
  else if (it.lang === 'en') meta.append(mk('span', 'tag', 'EN'));
  const star = mk('button', 'star');
  star.type = 'button';
  star.dataset.act = 'star';
  star.setAttribute('aria-pressed', it.star ? 'true' : 'false');
  star.setAttribute('aria-label', it.star ? '取消重點' : '標成重點');
  star.append(icon('i-star', it.star ? 'ic fill' : 'ic'));
  meta.append(star);
  a.append(meta);
  if (it.kind === 'note' || it.lang === 'zh') { a.append(mk('p', 'zh', it.text)); return; }
  if (it.status === 'ok') a.append(mk('p', 'zh', it.zh));
  else if (it.status === 'pending') a.append(mk('p', 'zh', '翻譯中…'));
  else if (it.status === 'failed') {
    a.append(mk('p', 'zh', '（翻譯失敗，網路恢復後會自動重試）'));
    const b = mk('button', 'retry', '現在重試'); b.type = 'button'; b.dataset.act = 'retry'; a.append(b);
  }
  a.append(mk('p', it.status === 'none' ? 'zh' : 'src', it.text));
}
function itemNode(it) {
  const a = document.createElement('article');
  a.dataset.key = it.key;
  fillItem(a, it);
  return a;
}
function renderAll() {
  const frag = document.createDocumentFragment();
  for (const it of items) frag.append(itemNode(it));
  el.list.replaceChildren(frag);
  el.empty.hidden = items.length > 0;
  renderLive({ buf: '', interim: '' });
  stick = true;
  requestAnimationFrame(() => { el.scroller.scrollTop = el.scroller.scrollHeight; });
}

let previewBusy = false, previewLast = '', previewAt = 0, previewQueued = '';
function schedulePreview(text) {
  previewQueued = text;
  if (previewBusy) return;
  const wait = Math.max(0, 1300 - (Date.now() - previewAt));
  previewBusy = true;
  setTimeout(async () => {
    const t = previewQueued;
    if (!t || t === previewLast) { previewBusy = false; return; }
    previewLast = t; previewAt = Date.now();
    const out = await translator.preview(t, 'en');
    previewBusy = false;
    if (out && previewQueued === t) { previewText = out; renderLive(lastLive); }
    else if (previewQueued && previewQueued !== t) schedulePreview(previewQueued);
  }, wait);
}
let lastLive = { buf: '', interim: '' };
function renderLive(live) {
  lastLive = live;
  const { buf, interim } = live;
  el.live.replaceChildren();
  if (buf) el.live.append(mk('span', 'buf', buf + (interim ? ' ' : '')));
  if (interim) el.live.append(mk('span', 'int', interim));
  const isEn = (buf && live.bufLang === 'en') || (interim && live.interimLang === 'en');
  if (!buf && !interim) previewText = '';
  if (settings.preview && settings.translator !== 'off' && isEn) {
    const t = [buf, interim].filter(Boolean).join(' ');
    if (t.length > 12) schedulePreview(t);
    if (previewText) el.live.append(mk('span', 'prev', previewText));
  }
  el.live.dataset.hint = recording ? '（聆聽中…講者一開口字幕就會出現在這裡）' : '';
  if (recording && $('#blackout').classList.contains('show')) renderBlackout();
  maybeScroll();
}

function nearBottom() { return el.scroller.scrollHeight - el.scroller.scrollTop - el.scroller.clientHeight < 140; }
function maybeScroll() {
  if (settings.autoScroll && stick) el.scroller.scrollTop = el.scroller.scrollHeight;
  else if (!stick && items.length) el.jump.classList.add('show');
}
el.scroller.addEventListener('scroll', () => {
  stick = nearBottom();
  if (stick) el.jump.classList.remove('show');
}, { passive: true });
el.jump.addEventListener('click', () => { stick = true; el.scroller.scrollTop = el.scroller.scrollHeight; el.jump.classList.remove('show'); });

const PILL = {
  idle: '待命', starting: '啟動中…', listening: '聆聽中', heard: '收音中', restarting: '重新接上…',
  offline: '網路中斷，重試中', error: '發生錯誤，重試中', 'need-tap': '請點一下螢幕', loading: '載入模型…', stopped: '已停止',
};
function setPill(s, info) {
  el.pill.dataset.s = s;
  el.pillText.textContent = s === 'loading' && info ? info : PILL[s] || s;
}

function updateHeader() {
  el.title.textContent = session ? session.title : '新講稿';
  el.timer.textContent = fmtDur(totalMs());
  const n = items.filter((x) => x.kind === 'speech').length;
  el.meta.textContent = n ? `· ${n} 段` : '';
  const whisper = settings.engine === 'whisper';
  if (whisper) {
    el.langBig.textContent = { auto: '自動', zh: '中', en: 'EN' }[settings.whisperLang] || '自動';
  } else {
    el.langBig.textContent = settings.lang.startsWith('en') ? 'EN' : '中';
  }
  el.langLbl.textContent = whisper ? 'Whisper 語言' : '講者語言';
  el.app.classList.toggle('recording', recording);
  el.recBtn.setAttribute('aria-label', recording ? '停止錄音' : '開始錄音');
  el.recBtn.disabled = busy;
  el.live.dataset.hint = recording ? '（聆聽中…講者一開口字幕就會出現在這裡）' : '';
}

// 標題改名
el.title.addEventListener('click', () => {
  ensureSession();
  el.title.style.display = 'none';
  el.titleInput.style.display = 'block';
  el.titleInput.value = session.title;
  el.titleInput.focus();
  el.titleInput.select();
});
function commitTitle() {
  if (el.titleInput.style.display !== 'block') return;
  const v = el.titleInput.value.trim();
  if (v && session) { session.title = v; saveMeta(); }
  el.titleInput.style.display = 'none';
  el.title.style.display = '';
  updateHeader();
}
el.titleInput.addEventListener('blur', commitTitle);
el.titleInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); el.titleInput.blur(); } if (e.key === 'Escape') { el.titleInput.value = session.title; el.titleInput.blur(); } });

// 點星號／重試
el.list.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-act]');
  if (!b) return;
  const key = b.closest('.item')?.dataset.key;
  const it = items.find((x) => x.key === key);
  if (!it) return;
  if (b.dataset.act === 'star') { it.star = !it.star; updateItem(it); }
  if (b.dataset.act === 'retry') { it.status = 'pending'; updateItem(it); translator.enqueue(it); }
});

// ───────── 引擎回呼 ─────────
const cb = {
  interim: (text, lang) => agg.setInterim(text, lang),
  final: (text, lang, at) => agg.push(text, lang, at || Date.now()),
  state: (s, info) => { if (recording || s === 'stopped' || s === 'loading') setPill(s, info); },
  error: (code, msg, fatal) => {
    log(`[${code}] ${msg}`);
    if (fatal) {
      toast(msg, 9000);
      showBanner('err-' + code, msg, 'warn');
      if (recording) stopRecording();
      setPill('error');
      el.pillText.textContent = '已停止（錯誤）';
    } else {
      setPill(code === 'network' ? 'offline' : 'error');
      if (code === 'language-not-supported') toast(msg, 5000);
    }
  },
  gap: (ms) => { addSystem(`錄音中斷約 ${fmtHuman(ms)}（切到別的 App 或螢幕被鎖定時，iPhone 會暫停收音）`); },
  log: (m) => log(m),
  needTap: () => { el.tap.classList.add('show'); setPill('need-tap'); },
  progress: (pct, label) => {
    const bar = $('#wProg');
    bar.hidden = false;
    if (pct != null) bar.firstElementChild.style.width = pct.toFixed(1) + '%';
    if (label) { $('#wHint').textContent = label; if (recording) setPill('loading', label.length > 24 ? '載入模型…' : label); }
  },
};
const webSpeech = new WebSpeechEngine(cb);
let whisperEngine = null;
function getWhisper() { return (whisperEngine ??= new WhisperEngine(cb)); }

el.tap.addEventListener('click', () => {
  el.tap.classList.remove('show');
  if (recording && engine === webSpeech) webSpeech.resumeFromTap();
});

// ───────── 錄音控制 ─────────
el.recBtn.addEventListener('click', () => { if (busy) return; recording ? stopRecording() : startRecording(); });

function startRecording() {
  // ⚠️ iOS 規定：第一次 SpeechRecognition.start() 必須在點擊當下同步呼叫，這個函式前半段不能有 await。
  const now = Date.now();
  let resumed = false;
  if (!session) setSession(newMeta(), []);
  else if (items.length && lastStopAt && now - lastStopAt > RESUME_WINDOW_MS && session.runStartedAt == null) {
    toast('距離上次停止超過 30 分鐘，已開一份新講稿（舊的在「歷史」）', 4000);
    setSession(newMeta(), []);
  } else if (items.length) resumed = true;

  const useWhisper = settings.engine === 'whisper';
  let ctx = null;
  try {
    if (useWhisper) {
      ctx = WhisperEngine.makeContext();
      engine = getWhisper();
    } else {
      if (!speechSupported) throw new Error(isIOS ? '請用 Safari 開啟這個網頁才能使用語音辨識。' : '這個瀏覽器不支援內建語音辨識，請改用 Chrome，或在設定改用 Whisper 離線辨識。');
      engine = webSpeech;
      webSpeech.start({ lang: settings.lang, local: settings.local, mode: settings.iosMode });
    }
  } catch (e) {
    toast(e.message, 7000);
    log('無法開始：' + e.message);
    return;
  }
  if (settings.translator === 'chrome' && translator.chromeSupported) {
    translator.prepareChrome('en', (p) => log(`下載離線翻譯 ${(p * 100).toFixed(0)}%`)).catch((e) => log('離線翻譯準備失敗：' + e.message));
  }
  recording = true;
  lastStopAt = 0;
  if (resumed) addSystem(`繼續錄音（${fmtClock(now)}）`);
  session.runStartedAt = now;
  session.lastSeenAt = now;
  session.active = true;
  session.engine = settings.engine;
  saveMeta();
  setPill('starting');
  updateHeader();
  requestWakeLock();
  startTicker();
  if (useWhisper) {
    // 模型載入可能要幾分鐘；期間仍可按停止取消
    (async () => {
      try {
        gpu ??= await gpuInfo();
        if (!gpu.webgpu) toast('這台裝置沒有 WebGPU，Whisper 會非常慢；建議改回「瀏覽器內建辨識」', 6000);
        await engine.start({ lang: settings.whisperLang, model: settings.whisperModel, noiseSuppression: settings.noiseSuppression, glossary: settings.glossary, gpu, ctx });
      } catch (e) {
        if (!recording) return;
        const msg = /Permission|NotAllowed/i.test(e.name + e.message) ? '麥克風被拒絕，請允許麥克風後再試。' : 'Whisper 啟動失敗：' + e.message;
        cb.error('whisper', msg, true);
      }
    })();
  }
}

async function stopRecording() {
  if (!recording) return;
  recording = false;
  busy = true;
  updateHeader();
  setPill('stopped');
  el.tap.classList.remove('show');
  try { await engine?.stop(); } catch (e) { log('停止時發生錯誤：' + e.message); }
  agg.flush();
  if (session && session.runStartedAt) {
    session.baseMs += Date.now() - session.runStartedAt;
    session.runStartedAt = null;
  }
  if (session) { session.active = false; session.endedAt = Date.now(); saveMeta(); }
  lastStopAt = Date.now();
  busy = false;
  releaseWakeLock();
  stopTicker();
  updateHeader();
  setPill('stopped');
  store.flush();
}

let ticker = null;
function startTicker() {
  stopTicker();
  let n = 0;
  ticker = setInterval(() => {
    el.timer.textContent = fmtDur(totalMs());
    if (++n % 5 === 0 && session) { session.lastSeenAt = Date.now(); saveMeta(); }
    if (el.blackout.classList.contains('show')) renderBlackout();
  }, 1000);
}
function stopTicker() { clearInterval(ticker); ticker = null; }

// 語言切換
$('#langBtn').addEventListener('click', () => {
  if (settings.engine === 'whisper') {
    const order = ['auto', 'zh', 'en'];
    settings.whisperLang = order[(order.indexOf(settings.whisperLang) + 1) % order.length];
    if (recording) getWhisper().setLang(settings.whisperLang);
    toast({ auto: 'Whisper：自動判斷中／英', zh: 'Whisper：中文', en: 'Whisper：英文' }[settings.whisperLang]);
  } else {
    settings.lang = settings.lang.startsWith('en') ? 'zh-TW' : 'en-US';
    if (recording) { agg.flush(); webSpeech.setLang(settings.lang); }
    toast(settings.lang.startsWith('en') ? '講者語言：English（會翻成中文）' : '講者語言：中文');
  }
  saveSettings();
  updateHeader();
  syncSettingsUI();
});

// 重點與筆記
const markBtn = $('#markBtn');
let pressTimer = null, longPressed = false;
markBtn.addEventListener('pointerdown', () => {
  longPressed = false;
  clearTimeout(pressTimer);
  pressTimer = setTimeout(() => { longPressed = true; openNote(); }, 550);
});
['pointerup', 'pointerleave', 'pointercancel'].forEach((t) => markBtn.addEventListener(t, () => clearTimeout(pressTimer)));
markBtn.addEventListener('contextmenu', (e) => e.preventDefault());
markBtn.addEventListener('click', () => {
  if (longPressed) { longPressed = false; return; }
  starLatest();
});
function starLatest() {
  agg.flush();
  const it = [...items].reverse().find((x) => x.kind === 'speech');
  if (!it) { openNote(); return; }
  it.star = !it.star;
  updateItem(it);
  toast(it.star ? '已標成重點 ★（長按這顆可以加筆記）' : '已取消重點');
}
function openNote() { $('#noteText').value = ''; $('#dlgNote').showModal(); setTimeout(() => $('#noteText').focus(), 50); }
$('#noteSave').addEventListener('click', () => {
  const t = $('#noteText').value.trim();
  if (t) { addItem({ kind: 'note', text: t, zh: t, lang: 'zh' }); toast('筆記已加入'); }
  $('#dlgNote').close();
});
$('#noteStar').addEventListener('click', () => { $('#dlgNote').close(); starLatest(); });

// ───────── 匯出 ─────────
function textOf(it) { return it.lang === 'zh' ? it.text : it.status === 'ok' ? it.zh : ''; }
export function buildText(meta, list, { fmt = 'zh', ts = true, starOnly = false, forAI = false } = {}) {
  const out = [];
  const total = totalMs(meta);
  out.push(`講稿：${meta.title}`);
  out.push(`日期：${fmtDate(meta.startedAt)}　長度：${fmtHuman(total)}`);
  out.push(fmt === 'both' ? '（中英對照：EN＝原文，中＝翻譯）' : fmt === 'src' ? '（原文）' : '（英文部分為機器翻譯）');
  out.push('');
  for (const it of list) {
    if (starOnly && !(it.star || it.kind === 'note')) continue;
    const time = ts ? `[${fmtDur(it.t)}] ` : '';
    const star = it.star ? '★ ' : '';
    if (it.kind === 'system') { if (!forAI && !starOnly) out.push(`${time}（${it.text}）`); continue; }
    if (it.kind === 'note') { out.push(`${time}【我的筆記】${it.text}`); continue; }
    const zh = textOf(it);
    if (fmt === 'src') out.push(time + star + it.text);
    else if (fmt === 'zh') out.push(time + star + (zh || it.text));
    else if (it.lang === 'zh') out.push(time + star + it.text);
    else {
      out.push(`${time}${star}EN：${it.text}`);
      out.push(`${' '.repeat(time.length)}${star ? '  ' : ''}中：${zh || '（尚未翻譯）'}`);
    }
  }
  return out.join('\n');
}
function exportOpts() { return { fmt: settings.exportFmt, ts: settings.exportTs, starOnly: settings.exportStar }; }
function safeName(meta) {
  const t = (meta.title || '講稿').replace(/[\\/:*?"<>|\n\r\t]+/g, ' ').trim().slice(0, 60) || '講稿';
  return `${t}_${fileStamp(meta.startedAt)}.txt`;
}
function renderExportPreview() {
  if (!exportTarget) return;
  if (exportTarget.meta === session) exportTarget.items = items;
  const text = buildText(exportTarget.meta, exportTarget.items, exportOpts());
  $('#exPreview').value = text.length > 6000 ? text.slice(0, 6000) + '\n…（預覽只顯示前 6000 字）' : text;
  const its = exportTarget.items.filter((x) => x.kind === 'speech');
  $('#exStats').textContent = `${its.length} 段 · ${text.length.toLocaleString()} 字 · ★ ${its.filter((x) => x.star).length} 個重點`;
  const failed = its.filter((x) => x.status === 'failed' || x.status === 'pending');
  $('#exRetryRow').hidden = !failed.length;
  $('#exRetryText').textContent = failed.length ? `有 ${failed.length} 段還沒翻譯完成` : '';
  $('#exShare').hidden = !navigator.share;
}
async function openExport(meta = session, list = items) {
  agg.flush();
  if (!meta || !list.length) { toast('目前還沒有內容可以匯出'); return; }
  exportTarget = { meta, items: list };
  $$('input[name=fmt]').forEach((r) => (r.checked = r.value === settings.exportFmt));
  $('#exTs').checked = settings.exportTs;
  $('#exStar').checked = settings.exportStar;
  renderExportPreview();
  $('#dlgExport').showModal();
}
$('#exportBtn').addEventListener('click', () => openExport());
$$('input[name=fmt]').forEach((r) => r.addEventListener('change', () => { settings.exportFmt = r.value; saveSettings(); renderExportPreview(); }));
$('#exTs').addEventListener('change', (e) => { settings.exportTs = e.target.checked; saveSettings(); renderExportPreview(); });
$('#exStar').addEventListener('change', (e) => { settings.exportStar = e.target.checked; saveSettings(); renderExportPreview(); });

function copyText(text) {
  // 注意：iOS 需要在點擊事件裡「同步」呼叫 clipboard，所以文字要先準備好
  const fallback = () => {
    const ta = document.createElement('textarea');
    ta.value = text; ta.setAttribute('readonly', ''); ta.style.position = 'fixed'; ta.style.top = '-2000px'; ta.style.opacity = '0';
    document.body.append(ta); ta.focus(); ta.select(); ta.setSelectionRange(0, text.length);
    let ok = false; try { ok = document.execCommand('copy'); } catch {}
    ta.remove();
    return ok;
  };
  if (navigator.clipboard?.writeText) {
    return navigator.clipboard.writeText(text).then(() => true, () => fallback());
  }
  return Promise.resolve(fallback());
}
$('#exCopy').addEventListener('click', () => {
  const text = buildText(exportTarget.meta, exportTarget.items, exportOpts());
  copyText(text).then((ok) => toast(ok ? `已複製 ${text.length.toLocaleString()} 字` : '複製失敗：請長按預覽框手動全選複製'));
});
$('#exAI').addEventListener('click', () => {
  const body = buildText(exportTarget.meta, exportTarget.items, { ...exportOpts(), forAI: true });
  const text = `${settings.aiPrompt.trim()}\n\n===== 講稿開始 =====\n${body}\n===== 講稿結束 =====`;
  copyText(text).then((ok) => toast(ok ? '已複製（含提示詞），去 AI 對話框貼上吧' : '複製失敗：請長按預覽框手動複製', 3500));
});
$('#exDownload').addEventListener('click', () => {
  const text = buildText(exportTarget.meta, exportTarget.items, exportOpts());
  const blob = new Blob(['﻿' + text.replace(/\n/g, '\r\n')], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = safeName(exportTarget.meta);
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
  toast(isIOS ? '已下載：在「檔案」App › 下載項目' : '已下載 ' + a.download, 3500);
});
$('#exShare').addEventListener('click', async () => {
  const text = buildText(exportTarget.meta, exportTarget.items, exportOpts());
  const name = safeName(exportTarget.meta);
  try {
    const file = new File([text], name, { type: 'text/plain' });
    if (navigator.canShare?.({ files: [file] })) await navigator.share({ files: [file], title: name });
    else await navigator.share({ title: name, text });
  } catch (e) { if (e.name !== 'AbortError') toast('分享失敗：' + e.message); }
});
$('#exRetry').addEventListener('click', () => {
  for (const it of exportTarget.items) if (it.status === 'failed') { it.status = 'pending'; updateItem(it); translator.enqueue(it); }
  toast('重新翻譯中…');
});

// ───────── 歷史 ─────────
async function renderHistory() {
  const ul = $('#histList');
  ul.replaceChildren(mk('li', 'hint', '讀取中…'));
  let list = [];
  try { list = await store.getSessions(); } catch (e) { log('讀取歷史失敗：' + e.message); }
  if (session && !list.some((s) => s.id === session.id) && items.length) list.unshift(session);
  ul.replaceChildren();
  if (!list.length) { ul.append(mk('li', 'hint', '還沒有任何講稿。')); }
  for (const m of list) {
    const li = mk('li');
    const main = mk('div', 'h-main');
    const t = mk('div', 'h-title', m.title);
    if (session && m.id === session.id) t.append(mk('span', 'cur', recording ? '錄音中' : '目前'));
    main.append(t, mk('div', 'h-sub', `${fmtDate(m.startedAt)} · ${fmtHuman(totalMs(m))} · ${m.count || 0} 段`));
    const open = mk('button', 'btn small', '開啟'); open.type = 'button';
    const ex = mk('button', 'btn small', '匯出'); ex.type = 'button';
    const del = mk('button', 'btn small danger', '刪除'); del.type = 'button';
    open.onclick = async () => {
      if (recording) { toast('請先停止錄音'); return; }
      if (session && m.id === session.id) { $('#dlgHist').close(); return; }
      const list2 = await store.getItems(m.id);
      setSession(m, list2);
      lastStopAt = 0; // 自己打開的舊講稿：按開始就接著錄
      $('#dlgHist').close();
    };
    ex.onclick = async () => {
      const list2 = session && m.id === session.id ? items : await store.getItems(m.id);
      $('#dlgHist').close();
      openExport(session && m.id === session.id ? session : m, list2);
    };
    del.onclick = async () => {
      if (del.dataset.confirm !== '1') { del.dataset.confirm = '1'; del.textContent = '確定刪除？'; setTimeout(() => { del.dataset.confirm = ''; del.textContent = '刪除'; }, 3000); return; }
      if (recording && session && m.id === session.id) { toast('錄音中的講稿不能刪'); return; }
      await store.deleteSession(m.id);
      if (session && m.id === session.id) setSession(null, []);
      renderHistory();
    };
    const act = mk('div', 'h-act');
    act.append(open, ex, del);
    li.append(main, act);
    ul.append(li);
  }
  try {
    const est = await navigator.storage?.estimate?.();
    $('#storageInfo').textContent = est ? `已使用約 ${(est.usage / 1048576).toFixed(1)} MB（儲存方式：${store.mode === 'idb' ? 'IndexedDB' : store.mode === 'ls' ? 'localStorage' : '無法儲存'}）` : '';
  } catch {}
}
$('#histBtn').addEventListener('click', () => { renderHistory(); $('#dlgHist').showModal(); });
$('#newBtn').addEventListener('click', () => {
  if (recording) { toast('請先停止錄音'); return; }
  setSession(null, []);
  lastStopAt = 0;
  $('#dlgHist').close();
  toast('已準備新講稿，按紅色按鈕開始');
});

// ───────── 設定頁 ─────────
function bindSwitch(id, key, after) {
  const n = $(id);
  n.addEventListener('change', () => { settings[key] = n.checked; saveSettings(); after?.(); });
}
function bindSelect(id, key, after) {
  const n = $(id);
  n.addEventListener('change', () => { settings[key] = n.value; saveSettings(); after?.(); });
}
function applyDisplay() {
  document.documentElement.style.setProperty('--fs', settings.fontSize + 'px');
  if (settings.theme === 'auto') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = settings.theme;
  el.list.classList.toggle('hide-src', !settings.showSrc);
  $('#sFontV').textContent = settings.fontSize + 'px';
}
function syncSettingsUI() {
  $('#sEngine').value = settings.engine;
  $('#sLang').value = settings.lang;
  $('#sLocal').checked = settings.local;
  $('#sWLang').value = settings.whisperLang;
  $('#sWModel').value = settings.whisperModel;
  $('#sNS').checked = settings.noiseSuppression;
  $('#sGloss').value = settings.glossary;
  $('#sTr').value = settings.translator;
  $('#sPreview').checked = settings.preview;
  $('#sFont').value = settings.fontSize;
  $('#sSrc').checked = settings.showSrc;
  $('#sScroll').checked = settings.autoScroll;
  $$('input[name=theme]').forEach((r) => (r.checked = r.value === settings.theme));
  $('#sWake').checked = settings.wakeLock;
  $('#sPrompt').value = settings.aiPrompt;
  $('#sIOS').value = settings.iosMode;
  const w = settings.engine === 'whisper';
  $('#whisperBox').hidden = !w;
  $('#rowLang').hidden = w;
  $('#localBox').hidden = w || !isChromeDesktop;
  $('#engineHint').textContent = w
    ? 'Whisper 在這台裝置上用顯示卡離線辨識，第一次要下載模型。中英文混著講也能自動判斷。手機／平板通常太吃力。'
    : isIOS
      ? 'iPhone/iPad 使用 Apple 的語音辨識（需要網路）。'
      : isEdge ? 'Edge 使用微軟的語音辨識（需要網路）。中文建議改用 Chrome。' : 'Chrome 使用 Google 的語音辨識（需要網路，免費）。';
  updateLocalHint();
  updateTrHint();
  updateWakeHint();
}
async function updateLocalHint() {
  const h = $('#localHint'), b = $('#localInstall');
  if ($('#localBox').hidden) return;
  b.hidden = true;
  const st = await localSpeechStatus(settings.lang);
  const map = {
    unsupported: '這個瀏覽器沒有裝置端辨識（需要電腦版 Chrome 139 以上）。',
    unavailable: '這個語言目前沒有離線語音包。需要離線的話請改用 Whisper。',
    downloadable: '可以下載這個語言的離線語音包（約 60 MB）。',
    downloading: '語音包下載中…',
    available: '已安裝離線語音包，打開開關就能斷網辨識。',
  };
  h.textContent = map[st] || '狀態：' + st;
  h.className = 'hint' + (st === 'available' ? ' ok' : st === 'unavailable' || st === 'unsupported' ? ' warn' : '');
  b.hidden = st !== 'downloadable';
  if (settings.local && st !== 'available' && st !== 'downloading') h.textContent += '（目前開著但還不能用，會自動改用雲端）';
}
async function updateTrHint() {
  const h = $('#trHint');
  const prep = $('#trPrep');
  if (settings.translator === 'chrome') {
    const st = await translator.chromeAvailability('en');
    const map = {
      unsupported: '這個瀏覽器沒有內建翻譯，會自動改用 Google（需要網路）。',
      unavailable: '這台電腦不支援 Chrome 內建翻譯，會自動改用 Google。',
      downloadable: '請按「準備離線翻譯」下載英翻中語言包，之後斷網也能翻。',
      downloading: '語言包下載中…',
      available: '離線翻譯已就緒 ✓',
    };
    h.textContent = map[st] || st;
    prep.hidden = st === 'unsupported' || st === 'unavailable';
  } else if (settings.translator === 'off') {
    h.textContent = '只顯示原文，不翻譯。';
    prep.hidden = true;
  } else {
    h.textContent = '免費、品質好，但需要網路。斷線時會先顯示英文，網路回來後自動補翻。';
    prep.hidden = !translator.chromeSupported;
  }
}
function updateWakeHint() {
  $('#wakeHint').textContent = 'wakeLock' in navigator
    ? (wakeLock ? '螢幕常亮：啟用中 ✓' : '開始錄音時會自動讓螢幕保持常亮。')
    : '這個瀏覽器不支援自動常亮：請把「自動鎖定」設成「永不」再錄音。';
}

bindSelect('#sEngine', 'engine', () => { syncSettingsUI(); updateHeader(); if (recording) toast('下次按開始時才會換引擎'); });
bindSelect('#sLang', 'lang', () => { if (recording && engine === webSpeech) { agg.flush(); webSpeech.setLang(settings.lang); } updateHeader(); updateLocalHint(); });
bindSwitch('#sLocal', 'local', () => { updateLocalHint(); if (recording) toast('下次按開始時生效'); });
bindSelect('#sWLang', 'whisperLang', () => { if (recording && engine === whisperEngine) whisperEngine.setLang(settings.whisperLang); updateHeader(); });
bindSelect('#sWModel', 'whisperModel');
bindSwitch('#sNS', 'noiseSuppression');
$('#sGloss').addEventListener('change', (e) => { settings.glossary = e.target.value; saveSettings(); if (whisperEngine) whisperEngine.glossary = settings.glossary; });
bindSelect('#sTr', 'translator', () => {
  updateTrHint();
  if (settings.translator !== 'off') for (const it of items) if (it.status === 'none') { it.status = 'pending'; updateItem(it); translator.enqueue(it); }
});
bindSwitch('#sPreview', 'preview');
$('#sFont').addEventListener('input', (e) => { settings.fontSize = +e.target.value; saveSettings(); applyDisplay(); });
bindSwitch('#sSrc', 'showSrc', applyDisplay);
bindSwitch('#sScroll', 'autoScroll');
$$('input[name=theme]').forEach((r) => r.addEventListener('change', () => { settings.theme = r.value; saveSettings(); applyDisplay(); }));
bindSwitch('#sWake', 'wakeLock', () => { if (recording) settings.wakeLock ? requestWakeLock() : releaseWakeLock(); });
$('#sPrompt').addEventListener('change', (e) => { settings.aiPrompt = e.target.value || DEFAULT_PROMPT; saveSettings(); });
$('#promptReset').addEventListener('click', () => { settings.aiPrompt = DEFAULT_PROMPT; $('#sPrompt').value = DEFAULT_PROMPT; saveSettings(); toast('已還原'); });
bindSelect('#sIOS', 'iosMode');

$('#localInstall').addEventListener('click', async () => {
  const b = $('#localInstall');
  b.disabled = true; b.textContent = '下載中…';
  try {
    const ok = await installLocalSpeech(settings.lang);
    toast(ok ? '離線語音包已安裝' : '安裝失敗');
  } catch (e) { toast('安裝失敗：' + e.message, 5000); }
  b.disabled = false; b.textContent = '下載這個語言的離線語音包';
  updateLocalHint();
});
$('#trPrep').addEventListener('click', async () => {
  const h = $('#trHint');
  h.textContent = '準備中…';
  try {
    await translator.prepareChrome('en', (p) => { h.textContent = `下載英翻中語言包 ${(p * 100).toFixed(0)}%`; });
    h.textContent = '離線翻譯已就緒 ✓（翻譯方式選「Chrome 內建離線翻譯」就會使用）';
    h.className = 'hint ok';
  } catch (e) { h.textContent = '無法準備離線翻譯：' + e.message; h.className = 'hint warn'; }
});
$('#trTest').addEventListener('click', async () => {
  const h = $('#trHint');
  h.className = 'hint';
  h.textContent = '測試中…';
  const r = await translator.test();
  const names = { gtx: 'Google', dict: 'Google 備用', mymemory: 'MyMemory', chrome: 'Chrome 內建' };
  h.textContent = r.map((x) => `${names[x.name]}：${x.ok ? '✓ ' + (x.ms ? x.ms + 'ms ' : '') + (x.out || '').slice(0, 26) : '✗ ' + (x.err || '')}`).join('\n');
  h.style.whiteSpace = 'pre-wrap';
});
$('#wLoad').addEventListener('click', async () => {
  const b = $('#wLoad');
  b.disabled = true;
  try {
    gpu ??= await gpuInfo();
    $('#wHint').textContent = gpu.webgpu ? `顯示卡：${gpu.desc || 'WebGPU'}${gpu.f16 ? '（支援 fp16）' : ''}` : '沒有 WebGPU：會用 CPU，非常慢，不建議。';
    if (settings.whisperModel === 'turbo' && !gpu.f16) toast('這張顯示卡不支援 fp16，Turbo 模型可能跑不動，建議用 Small', 6000);
    await getWhisper().load(settings.whisperModel, gpu);
    $('#wHint').textContent = '模型已就緒 ✓ 之後斷網也能使用（記得先把這個網頁開過一次）';
    $('#wHint').className = 'hint ok';
  } catch (e) {
    $('#wHint').textContent = '載入失敗：' + e.message;
    $('#wHint').className = 'hint warn';
  } finally { b.disabled = false; }
});

function diagText() {
  const st = webSpeech.stats, w = whisperEngine?.stats;
  return [
    `版本 ${VERSION} · ${location.href}`,
    `UA：${UA}`,
    `平台：${isIOS ? 'iOS/iPadOS' : isAndroid ? 'Android' : '電腦'}${isStandalone ? '（主畫面 App 模式）' : ''}${isIOSOtherBrowser ? '（非 Safari）' : ''}`,
    `語音辨識：${speechSupported ? '有' : '無'} · 安全連線：${self.isSecureContext ? '是' : '否'} · 網路：${navigator.onLine ? '在線' : '離線'}`,
    `內建翻譯：${translator.chromeSupported ? '有' : '無'} · WebGPU：${'gpu' in navigator ? '有' : '無'} · 常亮：${'wakeLock' in navigator ? '支援' : '不支援'} · 儲存：${store.mode}`,
    `辨識：${st.sessions} 次啟動、${st.restarts} 次重開、最後錯誤 ${st.lastError || '無'} ${JSON.stringify(st.errors)}`,
    `翻譯：成功 ${translator.stats.ok}、失敗 ${translator.stats.fail}、${translator.stats.provider || ''} ${translator.stats.last || ''}`,
    w ? `Whisper：${w.gpu} · ${w.jobs} 段、平均 ${w.avgMs}ms、丟掉 ${w.dropped} 段幻聽 ${w.lastError || ''}` : '',
    '— 紀錄 —',
    ...logs.slice(-30),
  ].filter(Boolean).join('\n');
}
function renderDiag() { $('#diag').textContent = diagText(); }
$('#diagCopy').addEventListener('click', () => copyText(diagText()).then((ok) => toast(ok ? '已複製診斷資訊' : '複製失敗')));
$('#updBtn').addEventListener('click', async () => {
  try {
    const reg = await navigator.serviceWorker?.getRegistration();
    if (!reg) { location.reload(); return; }
    await reg.update();
    if (reg.waiting) reg.waiting.postMessage('skipWaiting');
    toast('已檢查更新，重新整理中…');
    setTimeout(() => location.reload(), 900);
  } catch { location.reload(); }
});
$('#wipeBtn').addEventListener('click', async (e) => {
  const b = e.currentTarget;
  if (recording) { toast('請先停止錄音'); return; }
  if (b.dataset.confirm !== '1') { b.dataset.confirm = '1'; b.textContent = '真的要刪除所有講稿？再按一次'; setTimeout(() => { b.dataset.confirm = ''; b.textContent = '清除全部資料'; }, 4000); return; }
  await store.clearAll();
  setSession(null, []);
  b.dataset.confirm = ''; b.textContent = '清除全部資料';
  toast('已清除');
});
$('#setBtn').addEventListener('click', () => { syncSettingsUI(); renderDiag(); $('#verInfo').textContent = `版本 ${VERSION}`; $('#dlgSet').showModal(); });

// 對話框共用：關閉鈕、點背景關閉
$$('dialog').forEach((d) => {
  d.addEventListener('click', (e) => { if (e.target === d) d.close(); });
  $$('[data-close]', d).forEach((b) => b.addEventListener('click', () => d.close()));
});

// ───────── 說明 ─────────
function envAdvice() {
  if (!self.isSecureContext) return '⚠️ 這個網址不是 https，瀏覽器不會給麥克風。請用 GitHub Pages 的 https 網址開啟。';
  if (isIOSOtherBrowser) return '⚠️ 你正在用 App 內建瀏覽器或 iOS 版 Chrome。請點右上角「用 Safari 開啟」，否則不能語音辨識。';
  if (isIOS && isStandalone) return '⚠️ 你是從主畫面 App 模式開的。iOS 在這個模式不給語音辨識，請改用 Safari 開這個網址（加入主畫面時把「以網頁 App 打開」關掉）。';
  if (!speechSupported && settings.engine === 'webspeech') return '⚠️ 這個瀏覽器沒有內建語音辨識。電腦請用 Chrome；或在設定改用 Whisper 離線辨識。';
  if (isIOS) return '✓ 你正在用 Safari，可以直接使用。第一次請允許「語音辨識」和「麥克風」。';
  if (isEdge) return '可以使用。若中文辨識不穩，建議改用 Chrome。';
  if (isChromeDesktop) return '✓ 你正在用 Chrome，可以直接使用。';
  return '可以試試看；若不能辨識，請改用電腦版 Chrome 或 iPhone/iPad 的 Safari。';
}
$('#helpBtn').addEventListener('click', () => {
  const box = $('#helpEnv');
  box.replaceChildren(mk('h4', '', '這台裝置'), mk('p', 'hint', envAdvice()));
  $('#dlgHelp').showModal();
});

// ───────── 提示列 ─────────
function showBanner(id, text, kind = '', actions = []) {
  let b = el.banners.querySelector(`[data-id="${id}"]`);
  if (!b) { b = mk('div', 'banner ' + kind); b.dataset.id = id; el.banners.append(b); }
  b.replaceChildren();
  const t = mk('span', 'grow', text);
  b.append(t);
  for (const [label, fn, primary] of actions) {
    const btn = mk('button', 'btn small' + (primary ? ' primary' : ''), label); btn.type = 'button';
    btn.onclick = () => fn(b);
    b.append(btn);
  }
  const x = mk('button', 'iconbtn'); x.type = 'button'; x.setAttribute('aria-label', '關閉提示'); x.append(icon('i-x'));
  x.onclick = () => b.remove();
  b.append(x);
}

// ───────── 螢幕常亮 ─────────
async function requestWakeLock() {
  if (!settings.wakeLock || !('wakeLock' in navigator) || document.visibilityState !== 'visible') return;
  try {
    wakeLock = await navigator.wakeLock.request('screen');
    wakeLock.addEventListener('release', () => { wakeLock = null; });
  } catch (e) { log('螢幕常亮失敗：' + e.message); }
}
function releaseWakeLock() { try { wakeLock?.release(); } catch {} wakeLock = null; }
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && recording) requestWakeLock();
  if (document.visibilityState === 'hidden') { if (session && recording) { session.lastSeenAt = Date.now(); saveMeta(); } store.flush(); }
});
// iOS 有時回到前景拿不回常亮：使用者一碰螢幕就再要一次
document.addEventListener('pointerdown', () => { if (recording && settings.wakeLock && !wakeLock) requestWakeLock(); }, { passive: true });
addEventListener('pagehide', () => { if (session && recording) { session.lastSeenAt = Date.now(); saveMeta(); } store.flush(); });
addEventListener('online', () => { log('網路恢復'); translator.retryFailed(); });
addEventListener('offline', () => log('網路中斷'));

// ───────── 黑幕省電 ─────────
function renderBlackout() {
  const last = [...items].reverse().find((x) => x.kind === 'speech');
  const live = [lastLive.buf, lastLive.interim].filter(Boolean).join(' ');
  $('#boLast').textContent = live || (last ? textOf(last) || last.text : '');
  const st = $('#boSt');
  st.replaceChildren();
  if (recording) st.append(mk('b', '', '● 錄音中 '));
  st.append(document.createTextNode(`${fmtDur(totalMs())} · ${items.filter((x) => x.kind === 'speech').length} 段 · ${PILL[el.pill.dataset.s] || ''}`));
}
$('#blackBtn').addEventListener('click', () => { renderBlackout(); el.blackout.classList.add('show'); toast('黑幕模式：錄音照常進行，點兩下離開', 2500); });
let lastTap = 0;
el.blackout.addEventListener('click', () => {
  const now = Date.now();
  if (now - lastTap < 450) { el.blackout.classList.remove('show'); lastTap = 0; }
  else lastTap = now;
});

// ───────── Service worker（離線開啟） ─────────
function registerSW() {
  if (!('serviceWorker' in navigator) || !self.isSecureContext || self.__LC_TEST?.noSW) return;
  navigator.serviceWorker.register('sw.js').then((reg) => {
    reg.addEventListener('updatefound', () => {
      const nw = reg.installing;
      nw?.addEventListener('statechange', () => {
        if (nw.state === 'installed' && navigator.serviceWorker.controller) {
          showBanner('upd', '有新版本可用。', '', [['重新整理', () => { if (recording) { toast('錄音結束後再更新'); return; } nw.postMessage('skipWaiting'); setTimeout(() => location.reload(), 300); }, true]]);
        }
      });
    });
  }).catch((e) => log('Service worker 註冊失敗：' + e.message));
}

// ───────── 啟動 ─────────
async function boot() {
  applyDisplay();
  syncSettingsUI();
  updateHeader();
  $('#emptyEnv').textContent = envAdvice();
  store.onError = (e) => log('儲存失敗：' + (e?.message || e));
  const mode = await store.init();
  if (mode === 'none') showBanner('nostore', '這個瀏覽器無法儲存資料（可能是無痕模式），關掉網頁後講稿會消失，記得匯出。', 'warn');
  if (isIOSOtherBrowser || (isIOS && isStandalone) || !self.isSecureContext || (!speechSupported && settings.engine === 'webspeech')) showBanner('env', envAdvice(), 'warn');

  try {
    const list = await store.getSessions();
    const latest = list[0];
    const unfinished = list.filter((s) => s.active);
    for (const s of unfinished) {
      if (s.runStartedAt) { s.baseMs += Math.max(0, (s.lastSeenAt || s.runStartedAt) - s.runStartedAt); s.runStartedAt = null; }
      s.active = false;
      store.queueSession(s);
    }
    if (latest && (unfinished.includes(latest) || Date.now() - (latest.updatedAt || 0) < RESUME_WINDOW_MS)) {
      const its = await store.getItems(latest.id);
      setSession(latest, its);
      lastStopAt = latest.lastSeenAt || latest.updatedAt || Date.now();
      if (unfinished.includes(latest) && its.length) {
        showBanner('recover', `上次的「${latest.title}」沒有正常結束，已保存的 ${its.filter((x) => x.kind === 'speech').length} 段都在。按紅色按鈕可以接著錄。`, '');
      }
      // 沒翻完的段落重新排隊
      for (const it of its) if (it.status === 'pending' || it.status === 'failed') translator.enqueue(it);
    }
  } catch (e) { log('讀取講稿失敗：' + e.message); }

  registerSW();
  if (!localStorage.getItem('lc.seenHelp')) {
    try { localStorage.setItem('lc.seenHelp', '1'); } catch {}
    $('#helpBtn').click();
  }
  setPill('idle');
}

// 給測試和除錯用
self.__lc = { get session() { return session; }, get items() { return items; }, get recording() { return recording; }, store, translator, webSpeech, agg, buildText, get settings() { return settings; }, getWhisper };

boot();
