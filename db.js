/* Journal - IndexedDB storage. Everything stays on this device. */
(function (root) {
  'use strict';
  const NAME = 'journal-app';
  const VERSION = 1;
  let dbPromise = null;

  function open() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(NAME, VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('entries')) {
          const s = db.createObjectStore('entries', { keyPath: 'id' });
          s.createIndex('ts', 'ts');
        }
        if (!db.objectStoreNames.contains('tags')) db.createObjectStore('tags', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('photos')) db.createObjectStore('photos', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'key' });
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => db.close();
        resolve(db);
      };
      req.onerror = () => reject(req.error);
      req.onblocked = () => reject(new Error('The journal is open in another window. Close it and try again.'));
    });
    return dbPromise;
  }

  const asPromise = req => new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });

  const finished = tx => new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('Saving was interrupted.'));
  });

  async function getAll(store) {
    const db = await open();
    return asPromise(db.transaction(store).objectStore(store).getAll());
  }

  async function get(store, key) {
    const db = await open();
    return asPromise(db.transaction(store).objectStore(store).get(key));
  }

  async function count(store) {
    const db = await open();
    return asPromise(db.transaction(store).objectStore(store).count());
  }

  // One atomic write: puts = [[store, value]], dels = [[store, key]].
  async function write({ puts = [], dels = [] }) {
    if (!puts.length && !dels.length) return;
    const db = await open();
    const stores = [...new Set([...puts, ...dels].map(x => x[0]))];
    const tx = db.transaction(stores, 'readwrite');
    puts.forEach(([s, v]) => tx.objectStore(s).put(v));
    dels.forEach(([s, k]) => tx.objectStore(s).delete(k));
    return finished(tx);
  }

  root.JournalDB = { open, getAll, get, count, write };
})(typeof globalThis !== 'undefined' ? globalThis : this);
