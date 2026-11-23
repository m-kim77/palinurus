// Translation cache in IndexedDB (service worker): pages and comic chapters
// you come back to are shown at once and cost no model time.

type Store = 'text' | 'image';
const DB_NAME = 'bp-translate';
const LIMITS: Record<Store, number> = { text: 30000, image: 3000 };

let dbPromise: Promise<IDBDatabase> | null = null;

function open(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      for (const name of ['text', 'image'] as Store[]) {
        const s = req.result.createObjectStore(name);
        s.createIndex('at', 'at');
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => {
      dbPromise = null;
      reject(req.error);
    };
  });
  return dbPromise;
}

function done(tx: IDBTransaction) {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

export async function cacheGetMany<T>(store: Store, keys: string[]): Promise<(T | undefined)[]> {
  try {
    const db = await open();
    const tx = db.transaction(store, 'readonly');
    const os = tx.objectStore(store);
    const out = await Promise.all(
      keys.map(
        (k) =>
          new Promise<T | undefined>((resolve) => {
            const r = os.get(k);
            r.onsuccess = () => resolve((r.result as { v: T } | undefined)?.v);
            r.onerror = () => resolve(undefined);
          }),
      ),
    );
    return out;
  } catch {
    return keys.map(() => undefined);
  }
}

let writes = 0;

export async function cacheSetMany<T>(store: Store, entries: [string, T][]): Promise<void> {
  if (!entries.length) return;
  try {
    const db = await open();
    const tx = db.transaction(store, 'readwrite');
    const os = tx.objectStore(store);
    const at = Date.now();
    for (const [k, v] of entries) os.put({ v, at }, k);
    await done(tx);
    writes += entries.length;
    if (writes > 300) {
      writes = 0;
      await prune(store);
    }
  } catch {
    /* a full or unavailable cache only costs speed */
  }
}

/** Deletes the oldest fifth when a store is over its limit. */
async function prune(store: Store) {
  const db = await open();
  const count = await new Promise<number>((resolve) => {
    const r = db.transaction(store).objectStore(store).count();
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => resolve(0);
  });
  if (count <= LIMITS[store]) return;
  let remove = Math.ceil(count - LIMITS[store] * 0.8);
  const tx = db.transaction(store, 'readwrite');
  const cursorReq = tx.objectStore(store).index('at').openCursor();
  cursorReq.onsuccess = () => {
    const c = cursorReq.result;
    if (!c || remove-- <= 0) return;
    c.delete();
    c.continue();
  };
  await done(tx);
}

export async function cacheStats(): Promise<{ text: number; image: number }> {
  try {
    const db = await open();
    const n = (store: Store) =>
      new Promise<number>((resolve) => {
        const r = db.transaction(store).objectStore(store).count();
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => resolve(0);
      });
    return { text: await n('text'), image: await n('image') };
  } catch {
    return { text: 0, image: 0 };
  }
}

export async function cacheClear(): Promise<void> {
  const db = await open();
  const tx = db.transaction(['text', 'image'], 'readwrite');
  tx.objectStore('text').clear();
  tx.objectStore('image').clear();
  await done(tx);
}

/** Short stable key for any list of parts. */
export async function hashKey(parts: (string | number | boolean | undefined)[]): Promise<string> {
  const bytes = new TextEncoder().encode(parts.map((p) => String(p ?? '')).join('␟'));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest).slice(0, 16), (b) => b.toString(16).padStart(2, '0')).join('');
}
