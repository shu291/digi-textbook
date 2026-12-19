// IndexedDB まわり（教科書・ページ・画像・書き込み・設定の保存）
const DB_NAME = 'digi-textbook';
const DB_VER = 1;
let dbPromise = null;

export function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VER);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('books')) {
        db.createObjectStore('books', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('pages')) {
        const s = db.createObjectStore('pages', { keyPath: ['bookId', 'pageNo'] });
        s.createIndex('byBook', 'bookId');
      }
      if (!db.objectStoreNames.contains('images')) {
        const s = db.createObjectStore('images', { keyPath: ['bookId', 'pageNo'] });
        s.createIndex('byBook', 'bookId');
      }
      if (!db.objectStoreNames.contains('strokes')) {
        const s = db.createObjectStore('strokes', { keyPath: ['bookId', 'pageNo'] });
        s.createIndex('byBook', 'bookId');
      }
      if (!db.objectStoreNames.contains('prefs')) {
        db.createObjectStore('prefs', { keyPath: 'key' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function reqProm(req) {
  return new Promise((res, rej) => {
    req.onsuccess = () => res(req.result);
    req.onerror = () => rej(req.error);
  });
}

async function store(name, mode = 'readonly') {
  const db = await openDb();
  return db.transaction(name, mode).objectStore(name);
}

export async function dbGet(name, key) { return reqProm((await store(name)).get(key)); }
export async function dbPut(name, val) { return reqProm((await store(name, 'readwrite')).put(val)); }
export async function dbDel(name, key) { return reqProm((await store(name, 'readwrite')).delete(key)); }
export async function dbAll(name) { return reqProm((await store(name)).getAll()); }
export async function dbAllByBook(name, bookId) {
  return reqProm((await store(name)).index('byBook').getAll(bookId));
}
export async function dbKeysByBook(name, bookId) {
  return reqProm((await store(name)).index('byBook').getAllKeys(bookId));
}

export async function dbDelByBook(name, bookId) {
  const s = await store(name, 'readwrite');
  return new Promise((res, rej) => {
    const cur = s.index('byBook').openKeyCursor(IDBKeyRange.only(bookId));
    cur.onsuccess = () => {
      const c = cur.result;
      if (c) { s.delete(c.primaryKey); c.continue(); } else res();
    };
    cur.onerror = () => rej(cur.error);
  });
}

// 同期用: 「目次・しおり・学習記録・名前」が変わった時刻（metaAt）を、保存のたびに自動で付ける。
// metaSig が無い古いデータは時刻を 0（＝いつ変えたか不明）にして、同期の初回に中身を合流させる。
function metaSig(b) {
  return JSON.stringify([b.title, b.subject, b.toc || [], b.bookmarks || [], b.study || []]);
}

export const Books = {
  get: id => dbGet('books', id),
  all: () => dbAll('books'),
  async put(b) {
    const sig = metaSig(b);
    if (b.metaSig !== sig) {
      b.metaAt = b.metaSig === undefined ? (b.metaAt || 0) : Date.now();
      b.metaSig = sig;
    }
    try {
      return await dbPut('books', b);
    } catch (e) {
      // iPhone では、保存済みの表紙の画像データが壊れていて、本の記録ごと書き戻せなくなることがある
      // （"Error preparing Blob/File data to be stored in object store"）。表紙だけ外して保存し、
      // 表紙は本棚を開いたときに1ページ目から作り直す。
      if (!b.cover || !/blob|file data/i.test(String(e?.message))) throw e;
      delete b.cover;
      return dbPut('books', b);
    }
  },
  async remove(id) {
    await dbDelByBook('images', id);
    await dbDelByBook('pages', id);
    await dbDelByBook('strokes', id);
    await dbDel('prefs', `calc:${id}`);
    await dbDel('prefs', `notes:${id}`);
    await dbDel('books', id);
  },
};

export const Pages = {
  get: (bookId, pageNo) => dbGet('pages', [bookId, pageNo]),
  byBook: bookId => dbAllByBook('pages', bookId), // pageNo 昇順で返る
  put: p => dbPut('pages', p),
};

export const Images = {
  get: (bookId, pageNo) => dbGet('images', [bookId, pageNo]),
  put: r => dbPut('images', r),
};

export const Strokes = {
  get: (bookId, pageNo) => dbGet('strokes', [bookId, pageNo]),
  byBook: bookId => dbAllByBook('strokes', bookId),
  // 同期のため、書き込みには更新時刻を付ける。消したときは空の記録（墓標）を残し、他の端末にも消えたことを伝える。
  put: r => dbPut('strokes', { ...r, updatedAt: Date.now() }),
  putRaw: r => dbPut('strokes', r), // 同期で受け取った記録をそのまま置く（時刻を変えない）
  del: (bookId, pageNo) => dbPut('strokes', { bookId, pageNo, list: [], updatedAt: Date.now() }),
  rawDel: (bookId, pageNo) => dbDel('strokes', [bookId, pageNo]),
};

export const Prefs = {
  async get(key, fallback = null) {
    const r = await dbGet('prefs', key);
    return r ? r.value : fallback;
  },
  putRaw: (key, value) => dbPut('prefs', { key, value }), // 同期で受け取った値をそのまま置く（付箋の時刻を進めない）
  async set(key, value) {
    await dbPut('prefs', { key, value });
    // 付箋が変わった時刻（同期用）
    if (key.startsWith('notes:')) await dbPut('prefs', { key: 'notesAt:' + key.slice(6), value: Date.now() });
  },
};
