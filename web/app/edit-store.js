// The Edit tab's pictures, kept in this browser so a refresh does not lose them.
//
// IndexedDB, because sessionStorage cannot hold pictures. One record per tab,
// so two tabs keep their own; the tab's id is in sessionStorage, which a
// refresh keeps and a closed tab does not. Signing out empties it, and a
// record left by a closed tab goes once its pictures are gone from the server.
// No imports: keep.js and edit.js both call this.
const DB = 'promptforge-edit';
const STORE = 'work';
const TAB = 'promptforge:edit-tab';
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 10);

let opening = null;
function open() {
  opening ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'id' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return opening;
}

/** Run `work` on the store; resolves with its request's result once it is written. */
async function using(mode, work) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const req = work(tx.objectStore(STORE));
    tx.oncomplete = () => resolve(req?.result);
    tx.onerror = tx.onabort = () => reject(tx.error);
  });
}

// Duplicating a tab copies its sessionStorage, id and all. The tab that had
// the id answers, and the copy takes a new one.
const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('promptforge-edit') : null;
let id = null;
channel?.addEventListener('message', ({ data }) => {
  if (data?.ask && data.ask === id) channel.postMessage({ taken: id });
});

async function claimId(old) {
  const taken = old && channel && await new Promise((resolve) => {
    const heard = ({ data }) => { if (data?.taken === old) done(true); };
    const timer = setTimeout(() => done(false), 200);
    const done = (v) => {
      clearTimeout(timer);
      channel.removeEventListener('message', heard);
      resolve(v);
    };
    channel.addEventListener('message', heard);
    channel.postMessage({ ask: old });
  });
  id = old && !taken ? old : newId();
  sessionStorage.setItem(TAB, id);
}

/** What this tab held before a refresh, for this person, or null. */
export async function loadEditWork(user, keepHours = 24) {
  try {
    const old = sessionStorage.getItem(TAB);
    await claimId(old);
    const all = await using('readonly', (s) => s.getAll());
    const before = Date.now() - keepHours * 3600 * 1000;
    for (const r of all) if (r.id !== id && r.at < before) await using('readwrite', (s) => s.delete(r.id));
    // A duplicated tab starts from a copy of what the first one shows.
    const mine = all.find((r) => r.id === old);
    return mine && mine.user === user ? mine.work : null;
  } catch {
    return null; // storage is off or full: a refresh starts clean, as it used to
  }
}

export async function saveEditWork(user, work) {
  if (!id) return;
  try {
    await using('readwrite', (s) => s.put({ id, user, at: Date.now(), work }));
  } catch { /* as above */ }
}

/** Signing out: nobody's pictures stay in the browser. */
export async function dropEditWork() {
  id = null;
  try {
    sessionStorage.removeItem(TAB);
    await using('readwrite', (s) => s.clear());
  } catch { /* nothing was kept */ }
}
