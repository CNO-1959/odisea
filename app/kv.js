// Tiny IndexedDB key/value store: folder handle, Dropbox sign-in, and the offline copy of trips.

// The app's first name. Changing it would make browsers forget their folder and unsaved changes.
const DB_NAME = 'trip-planner';

function withStore(mode, fn) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(DB_NAME, 1);
    open.onupgradeneeded = () => open.result.createObjectStore('kv');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction('kv', mode);
      const req = fn(tx.objectStore('kv'));
      tx.oncomplete = () => { db.close(); resolve(req.result); };
      tx.onabort = tx.onerror = () => { db.close(); reject(tx.error); };
    };
  });
}

const prefixRange = (prefix) => IDBKeyRange.bound(prefix, `${prefix}￿`);

export const kvGet = (key) => withStore('readonly', (s) => s.get(key));
export const kvSet = (key, value) => withStore('readwrite', (s) => s.put(value, key));
export const kvDel = (key) => withStore('readwrite', (s) => s.delete(key));
export const kvAll = (prefix) => withStore('readonly', (s) => s.getAll(prefixRange(prefix)));
export const kvClear = (prefix) => withStore('readwrite', (s) => s.delete(prefixRange(prefix)));
