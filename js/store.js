// 本機儲存：IndexedDB（失敗時退回 localStorage）。
// sessions：每場講稿的基本資料；items：每一段字幕（一段一筆，邊錄邊寫，不用每次重寫整份）。

const DB_NAME = 'lecture-captions';
const DB_VER = 1;

function reqP(req) {
  return new Promise((res, rej) => { req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error); });
}
function txDone(tx) {
  return new Promise((res, rej) => { tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error); tx.onabort = () => rej(tx.error); });
}
export const itemKey = (sid, seq) => `${sid}:${String(seq).padStart(6, '0')}`;

export class Store {
  constructor() {
    this.db = null;
    this.mode = 'none';
    this.pendingItems = new Map();
    this.pendingSessions = new Map();
    this.timer = null;
    this.onError = () => {};
  }

  async init() {
    try {
      if (!('indexedDB' in self)) throw new Error('no indexedDB');
      this.db = await new Promise((res, rej) => {
        const r = indexedDB.open(DB_NAME, DB_VER);
        r.onupgradeneeded = () => {
          const db = r.result;
          if (!db.objectStoreNames.contains('sessions')) db.createObjectStore('sessions', { keyPath: 'id' });
          if (!db.objectStoreNames.contains('items')) {
            const s = db.createObjectStore('items', { keyPath: 'key' });
            s.createIndex('sid', 'sid');
          }
        };
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error);
        r.onblocked = () => rej(new Error('blocked'));
        setTimeout(() => rej(new Error('timeout')), 6000);
      });
      this.db.onversionchange = () => { try { this.db.close(); } catch {} };
      this.mode = 'idb';
    } catch (e) {
      try { localStorage.setItem('lc.test', '1'); localStorage.removeItem('lc.test'); this.mode = 'ls'; }
      catch { this.mode = 'none'; }
    }
    try { await navigator.storage?.persist?.(); } catch {}
    return this.mode;
  }

  /** 排入寫入佇列（每 0.8 秒批次寫一次；切到背景或關頁時立刻寫） */
  queueSession(meta) { this.pendingSessions.set(meta.id, { ...meta }); this._arm(); }
  queueItem(item) { this.pendingItems.set(item.key, { ...item }); this._arm(); }
  _arm() { if (!this.timer) this.timer = setTimeout(() => this.flush(), 800); }

  async flush() {
    clearTimeout(this.timer); this.timer = null;
    if (!this.pendingItems.size && !this.pendingSessions.size) return;
    const items = [...this.pendingItems.values()];
    const sessions = [...this.pendingSessions.values()];
    this.pendingItems.clear(); this.pendingSessions.clear();
    try {
      if (this.mode === 'idb') {
        const tx = this.db.transaction(['sessions', 'items'], 'readwrite');
        const ss = tx.objectStore('sessions'), is = tx.objectStore('items');
        for (const s of sessions) ss.put(s);
        for (const it of items) is.put(it);
        await txDone(tx);
      } else if (this.mode === 'ls') {
        const all = this._lsSessions();
        for (const s of sessions) all[s.id] = s;
        localStorage.setItem('lc.sessions', JSON.stringify(all));
        const bySid = new Map();
        for (const it of items) { if (!bySid.has(it.sid)) bySid.set(it.sid, []); bySid.get(it.sid).push(it); }
        for (const [sid, list] of bySid) {
          const cur = this._lsItems(sid);
          const map = new Map(cur.map((x) => [x.key, x]));
          for (const it of list) map.set(it.key, it);
          localStorage.setItem('lc.items.' + sid, JSON.stringify([...map.values()]));
        }
      }
    } catch (e) {
      // 寫入失敗時放回佇列，稍後再試
      for (const s of sessions) if (!this.pendingSessions.has(s.id)) this.pendingSessions.set(s.id, s);
      for (const it of items) if (!this.pendingItems.has(it.key)) this.pendingItems.set(it.key, it);
      this.onError(e);
      this.timer = setTimeout(() => this.flush(), 4000);
    }
  }

  _lsSessions() { try { return JSON.parse(localStorage.getItem('lc.sessions') || '{}'); } catch { return {}; } }
  _lsItems(sid) { try { return JSON.parse(localStorage.getItem('lc.items.' + sid) || '[]'); } catch { return []; } }

  async getSessions() {
    await this.flush();
    let list = [];
    if (this.mode === 'idb') list = await reqP(this.db.transaction('sessions').objectStore('sessions').getAll());
    else if (this.mode === 'ls') list = Object.values(this._lsSessions());
    return list.sort((a, b) => b.startedAt - a.startedAt);
  }

  async getSession(id) {
    if (this.pendingSessions.has(id)) return this.pendingSessions.get(id);
    if (this.mode === 'idb') return reqP(this.db.transaction('sessions').objectStore('sessions').get(id));
    if (this.mode === 'ls') return this._lsSessions()[id];
    return null;
  }

  async getItems(sid) {
    await this.flush();
    let list = [];
    if (this.mode === 'idb') {
      const idx = this.db.transaction('items').objectStore('items').index('sid');
      list = await reqP(idx.getAll(IDBKeyRange.only(sid)));
    } else if (this.mode === 'ls') list = this._lsItems(sid);
    return list.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  }

  async deleteSession(sid) {
    await this.flush();
    if (this.mode === 'idb') {
      const tx = this.db.transaction(['sessions', 'items'], 'readwrite');
      tx.objectStore('sessions').delete(sid);
      const idx = tx.objectStore('items').index('sid');
      const keys = await reqP(idx.getAllKeys(IDBKeyRange.only(sid)));
      for (const k of keys) tx.objectStore('items').delete(k);
      await txDone(tx);
    } else if (this.mode === 'ls') {
      const all = this._lsSessions(); delete all[sid];
      localStorage.setItem('lc.sessions', JSON.stringify(all));
      localStorage.removeItem('lc.items.' + sid);
    }
  }

  async clearAll() {
    this.pendingItems.clear(); this.pendingSessions.clear();
    if (this.mode === 'idb') {
      const tx = this.db.transaction(['sessions', 'items'], 'readwrite');
      tx.objectStore('sessions').clear(); tx.objectStore('items').clear();
      await txDone(tx);
    } else if (this.mode === 'ls') {
      for (const k of Object.keys(localStorage)) if (k.startsWith('lc.items.') || k === 'lc.sessions') localStorage.removeItem(k);
    }
  }
}
