// Browser version: remembers the audio files and music folders the user gave the page access to, so a show
// opened later (even after closing the browser) finds its songs again without relinking.
// Uses the File System Access API (Chrome / Edge). Handles are kept in this browser's IndexedDB.
// Other browsers can't remember files; there, songs are found again by choosing their folder.

const DB = 'mpac-files';
let dbP = null;
function db() {
  if (dbP) return dbP;
  dbP = new Promise((resolve, reject) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => {
      const d = r.result;
      if (!d.objectStoreNames.contains('files')) d.createObjectStore('files', { keyPath: 'id' });
      if (!d.objectStoreNames.contains('folders')) d.createObjectStore('folders', { keyPath: 'id' });
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
  return dbP;
}
function tx(store, mode, fn) {
  return db().then((d) => new Promise((resolve, reject) => {
    const t = d.transaction(store, mode);
    const out = fn(t.objectStore(store));
    t.oncomplete = () => resolve(out?.result ?? out);
    t.onerror = () => reject(t.error);
  }));
}
const all = (store) => tx(store, 'readonly', (s) => s.getAll()).catch(() => []);
const rid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);

export const supported = typeof window !== 'undefined' && 'showDirectoryPicker' in window && 'indexedDB' in window;

/** Remembers a file the user picked or dropped. Returns its id (same id if we already know this file). */
export async function rememberFile(handle, file) {
  if (!supported || !handle) return null;
  const known = (await all('files')).find((r) => r.name === file.name && r.size === file.size && r.modified === file.lastModified);
  if (known) {
    // Same file, newer handle (e.g. picked again from another place): keep the newest.
    await tx('files', 'readwrite', (s) => s.put({ ...known, handle })).catch(() => {});
    return known.id;
  }
  const id = rid();
  await tx('files', 'readwrite', (s) => s.put({ id, handle, name: file.name, size: file.size, modified: file.lastModified, added: Date.now() })).catch(() => {});
  return id;
}
export async function fileRecord(id) { return tx('files', 'readonly', (s) => s.get(id)).catch(() => null); }
export async function findFileRecord({ name, size, modified }) {
  const list = (await all('files')).filter((r) => r.name.toLowerCase() === String(name || '').toLowerCase());
  return list.find((r) => r.size === size && (!modified || r.modified === modified)) || list.find((r) => r.size === size) || (size == null ? list[0] : null) || null;
}

/** Music folders the page may search for a show's audio (local, external drive or mounted network share). */
export async function folders() { return (await all('folders')).sort((a, b) => b.added - a.added); }
export async function rememberFolder(handle) {
  if (!supported || !handle) return null;
  for (const f of await folders()) {
    try { if (await f.handle.isSameEntry(handle)) return f.id; } catch { /* ignore */ }
  }
  const id = rid();
  await tx('folders', 'readwrite', (s) => s.put({ id, handle, name: handle.name, added: Date.now() }));
  return id;
}
export async function forgetFolder(id) { await tx('folders', 'readwrite', (s) => s.delete(id)).catch(() => {}); }

/** 'granted' | 'prompt' | 'denied' — read access to a remembered file or folder. */
export async function permission(handle) {
  try { return await handle.queryPermission({ mode: 'read' }); } catch { return 'denied'; }
}
/** Must be called from a click. Returns true if the user allowed it. */
export async function ask(handle) {
  try { return (await handle.requestPermission({ mode: 'read' })) === 'granted'; } catch { return false; }
}

/** The path of a file inside a remembered folder ("Christmas/Song.mp3"), or null. */
export async function pathInFolders(fileHandle) {
  for (const f of await folders()) {
    try {
      const parts = await f.handle.resolve(fileHandle);
      if (parts) return { folder: f.name, rel: parts.join('/') };
    } catch { /* different disk */ }
  }
  return null;
}

/** Gets a file inside a folder by its sub-path. */
export async function fileAt(dir, parts) {
  try {
    let h = dir;
    for (let i = 0; i < parts.length - 1; i++) h = await h.getDirectoryHandle(parts[i]);
    const fh = await h.getFileHandle(parts[parts.length - 1]);
    return { handle: fh, file: await fh.getFile() };
  } catch { return null; }
}

/** Searches a folder for files by name (depth 6, 60 000 entries max). Returns Map(lowercase name → [{handle, file}]). */
export async function searchFolder(dir, names, { maxDepth = 6, maxEntries = 60000 } = {}) {
  const hits = new Map();
  let seen = 0;
  async function walk(h, depth) {
    if (depth > maxDepth || seen > maxEntries) return;
    try {
      for await (const e of h.values()) {
        if (++seen > maxEntries) return;
        if (e.name.startsWith('.')) continue;
        if (e.kind === 'directory') await walk(e, depth + 1);
        else if (names.has(e.name.toLowerCase())) {
          const k = e.name.toLowerCase();
          if (!hits.has(k)) hits.set(k, []);
          hits.get(k).push({ handle: e, file: await e.getFile() });
        }
      }
    } catch { /* unreadable folder */ }
  }
  await walk(dir, 0);
  return hits;
}
