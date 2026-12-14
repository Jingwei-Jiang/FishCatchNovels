/* 摸鱼小说 · IndexedDB 存储层
 *
 * 三类数据：
 *   books    书籍元信息 + 阅读进度（小）
 *   chapters 每章正文（一篇一条，避免一次性把整本书读进内存）
 *   images   EPUB 里的插图 / 封面（Blob）
 */
'use strict';

(function (global) {
  const DB_NAME = 'novel-sidebar';
  const DB_VERSION = 1;
  let dbPromise = null;

  function openDB() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('books')) {
          db.createObjectStore('books', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('chapters')) {
          const s = db.createObjectStore('chapters', { keyPath: ['bookId', 'idx'] });
          s.createIndex('bookId', 'bookId');
        }
        if (!db.objectStoreNames.contains('images')) {
          const s = db.createObjectStore('images', { keyPath: ['bookId', 'path'] });
          s.createIndex('bookId', 'bookId');
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbPromise;
  }

  function reqToPromise(req) {
    return new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  function txDone(t) {
    return new Promise((resolve, reject) => {
      t.oncomplete = () => resolve();
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  }

  async function getBooks() {
    const db = await openDB();
    const list = await reqToPromise(db.transaction('books').objectStore('books').getAll());
    list.sort((a, b) => (b.lastReadAt || b.addedAt || 0) - (a.lastReadAt || a.addedAt || 0));
    return list;
  }

  async function getBook(id) {
    const db = await openDB();
    return reqToPromise(db.transaction('books').objectStore('books').get(id));
  }

  async function putBook(book) {
    const db = await openDB();
    const t = db.transaction('books', 'readwrite');
    t.objectStore('books').put(book);
    await txDone(t);
    return book;
  }

  /** progress: { ch, top, ratio, p, o, co, r, at } —— 结构化锚点整份存下来，供精确恢复 */
  async function saveProgress(bookId, progress) {
    const db = await openDB();
    const t = db.transaction('books', 'readwrite');
    const store = t.objectStore('books');
    const getReq = store.get(bookId);
    const p = progress || {};
    getReq.onsuccess = () => {
      const b = getReq.result;
      if (!b) return;
      b.lastChapter = Math.max(0, Math.round(p.ch) || 0);
      b.lastScroll = Math.max(0, Math.round(p.top) || 0);
      b.lastRatio = Math.min(1, Math.max(0, p.ratio || 0));
      b.progress = p;
      b.lastReadAt = Date.now();
      store.put(b);
    };
    await txDone(t);
  }

  async function deleteBook(id) {
    const db = await openDB();
    const t = db.transaction(['books', 'chapters', 'images'], 'readwrite');
    t.objectStore('books').delete(id);
    for (const name of ['chapters', 'images']) {
      const store = t.objectStore(name);
      const req = store.index('bookId').openKeyCursor(IDBKeyRange.only(id));
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) return;
        store.delete(cursor.primaryKey);
        cursor.continue();
      };
    }
    await txDone(t);
  }

  async function putChapters(bookId, chapters, onProgress) {
    const db = await openDB();
    const CHUNK = 30;
    for (let i = 0; i < chapters.length; i += CHUNK) {
      const t = db.transaction('chapters', 'readwrite');
      const store = t.objectStore('chapters');
      const end = Math.min(i + CHUNK, chapters.length);
      for (let j = i; j < end; j++) {
        const ch = chapters[j];
        store.put({ bookId, idx: j, title: ch.title || '', text: ch.text || '', html: ch.html || '' });
      }
      await txDone(t);
      if (onProgress) onProgress(end, chapters.length);
      await new Promise((r) => setTimeout(r, 0));
    }
  }

  async function getChapter(bookId, idx) {
    const db = await openDB();
    return reqToPromise(db.transaction('chapters').objectStore('chapters').get([bookId, idx]));
  }

  async function putImages(bookId, images, onProgress) {
    if (!images || !images.length) return;
    const db = await openDB();
    const CHUNK = 20;
    for (let i = 0; i < images.length; i += CHUNK) {
      const t = db.transaction('images', 'readwrite');
      const store = t.objectStore('images');
      const end = Math.min(i + CHUNK, images.length);
      for (let j = i; j < end; j++) {
        const im = images[j];
        const blob = im.bytes instanceof Blob ? im.bytes : new Blob([im.bytes], { type: im.type || 'application/octet-stream' });
        store.put({ bookId, path: im.path, blob, type: im.type || blob.type || '' });
      }
      await txDone(t);
      if (onProgress) onProgress(end, images.length);
      await new Promise((r) => setTimeout(r, 0));
    }
  }

  async function getImages(bookId) {
    const db = await openDB();
    return reqToPromise(db.transaction('images').objectStore('images').index('bookId').getAll(bookId));
  }

  global.NovelDB = {
    open: openDB,
    getBooks,
    getBook,
    putBook,
    saveProgress,
    deleteBook,
    putChapters,
    getChapter,
    putImages,
    getImages
  };
})(typeof window !== 'undefined' ? window : globalThis);
