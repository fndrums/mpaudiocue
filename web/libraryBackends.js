// Storage for the shared song library.
//  • OneDriveBackend — songs + data in a shared OneDrive folder, sign-in with company Microsoft accounts (MSAL).
//                     Used when web/config.js is filled in.
//  • LocalBackend    — everything kept in this browser only (IndexedDB). No accounts, nothing shared.
//  • GoogleDriveBackend — a personal Google Drive folder shared with chosen people (Google sign-in).
// Both offer the same methods, so the library screen doesn't care which one is in use.
import { norm, songTitleFromFile } from '../shared/library.js';

export const TABLES = ['users', 'teams', 'groups', 'assignments'];

// ---------------------------------------------------------------- IndexedDB helper
function openDb(name, stores) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name, 1);
    req.onupgradeneeded = () => { for (const s of stores) if (!req.result.objectStoreNames.contains(s)) req.result.createObjectStore(s); };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
function idb(db, store, mode, fn) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, mode);
    const st = tx.objectStore(store);
    let result;
    Promise.resolve(fn(st)).then((r) => { result = r; });
    tx.oncomplete = () => resolve(result && typeof result === 'object' && 'result' in result && result instanceof IDBRequest ? result.result : result);
    tx.onerror = () => reject(tx.error);
  });
}
const reqP = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });

/** Local copy of downloaded songs, so a show never depends on the network once loaded. */
export class AudioCache {
  async db() { if (!this._db) this._db = await openDb('mpac-audio-cache', ['audio']); return this._db; }
  async get(id, eTag) {
    const db = await this.db();
    const tx = db.transaction('audio', 'readonly');
    const rec = await reqP(tx.objectStore('audio').get(id));
    if (!rec || (eTag && rec.eTag && rec.eTag !== eTag)) return null;
    return rec.blob;
  }
  async put(id, eTag, blob) {
    const db = await this.db();
    const tx = db.transaction('audio', 'readwrite');
    tx.objectStore('audio').put({ eTag, blob, savedAt: Date.now() }, id);
    await new Promise((r, j) => { tx.oncomplete = r; tx.onerror = () => j(tx.error); });
  }
  async has(id) {
    const db = await this.db();
    const tx = db.transaction('audio', 'readonly');
    return (await reqP(tx.objectStore('audio').getKey(id))) !== undefined;
  }
}

/** AIFF length from its header (browsers can't play AIFF in an audio element). */
async function aiffDuration(file) {
  const b = new Uint8Array(await file.slice(0, 65536).arrayBuffer());
  const tag = (o) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);
  if (b.length < 12 || tag(0) !== 'FORM' || !['AIFF', 'AIFC'].includes(tag(8))) return null;
  const v = new DataView(b.buffer);
  for (let off = 12; off + 26 <= b.length;) {
    const size = v.getUint32(off + 4);
    if (tag(off) === 'COMM') {
      const frames = v.getUint32(off + 10);
      const e = v.getUint16(off + 16) & 0x7fff;
      const rate = v.getUint32(off + 18) * 2 ** (e - 16383 - 31);
      return rate > 0 ? Math.round((frames / rate) * 100) / 100 : null;
    }
    off += 8 + size + (size & 1);
  }
  return null;
}

/** Reads a song's length from the browser's audio element (fast: metadata only). */
export async function probeDuration(file) {
  if (/\.aif[fc]?$/i.test(file.name)) return aiffDuration(file).catch(() => null);
  return probeMedia(file);
}
function probeMedia(file) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const a = new Audio();
    const done = (v) => { URL.revokeObjectURL(url); resolve(Number.isFinite(v) && v > 0 ? Math.round(v * 100) / 100 : null); };
    a.preload = 'metadata';
    a.onloadedmetadata = () => done(a.duration);
    a.onerror = () => done(null);
    setTimeout(() => done(null), 8000);
    a.src = url;
  });
}

// ================================================================= Local (this computer / browser only)
// Songs are stored inside this browser, so they're ready every time without locating files. Not shared.
export const LOCAL_ACCOUNT = { name: 'This computer', email: 'local@this-computer' };
export class LocalBackend {
  constructor() { this.mode = 'local'; this.account = null; this.shared = false; }

  async init() {
    this.dbh = await openDb('mpac-local-library', ['songs', 'blobs', 'tables', 'meta']);
    this.account = { ...LOCAL_ACCOUNT }; // no sign-in on this computer
    return { configured: true, signedIn: true };
  }
  _get(store, key) { const tx = this.dbh.transaction(store, 'readonly'); return reqP(tx.objectStore(store).get(key)); }
  _put(store, key, val) { const tx = this.dbh.transaction(store, 'readwrite'); tx.objectStore(store).put(val, key); return new Promise((r, j) => { tx.oncomplete = r; tx.onerror = () => j(tx.error); }); }
  _del(store, key) { const tx = this.dbh.transaction(store, 'readwrite'); tx.objectStore(store).delete(key); return new Promise((r, j) => { tx.oncomplete = r; tx.onerror = () => j(tx.error); }); }
  _all(store) { const tx = this.dbh.transaction(store, 'readonly'); return reqP(tx.objectStore(store).getAll()); }

  /** Local library: optionally act as a named person (used to try out people/teams before connecting a cloud drive). */
  async signIn({ name, email } = {}) {
    this.account = email ? { name: name || email.split('@')[0], email: norm(email) } : { ...LOCAL_ACCOUNT };
    return this.account;
  }
  async signOut() { this.account = { ...LOCAL_ACCOUNT }; }

  async loadSongs() { return (await this._all('songs')).sort((a, b) => String(a.title).localeCompare(String(b.title))); }

  async uploadSong(file, { durationSec, title } = {}, onProgress) {
    const id = `demo-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const song = {
      id, name: file.name, title: title || songTitleFromFile(file.name), size: file.size, durationSec: durationSec ?? null,
      uploadedBy: this.account?.name, uploadedByEmail: this.account?.email, uploadedAt: new Date().toISOString(), eTag: id,
    };
    await this._put('blobs', id, file);
    await this._put('songs', id, song);
    onProgress?.(1);
    return song;
  }
  async deleteSong(id) { await this._del('songs', id); await this._del('blobs', id); }
  async getAudio(id) {
    const blob = await this._get('blobs', id);
    if (!blob) throw new Error('This song is no longer in the library');
    return blob.arrayBuffer();
  }

  async loadTable(name) { return (await this._get('tables', name)) || []; }
  async _saveTable(name, rows) { await this._put('tables', name, rows); }
  async addRow(name, obj) {
    const rows = await this.loadTable(name);
    const row = { ...obj, id: `${name[0]}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}` };
    rows.push(row);
    await this._saveTable(name, rows);
    return row;
  }
  async updateRow(name, id, patch) {
    const rows = await this.loadTable(name);
    const i = rows.findIndex((r) => String(r.id) === String(id));
    if (i < 0) throw new Error('Not found');
    rows[i] = { ...rows[i], ...patch, id: rows[i].id };
    await this._saveTable(name, rows);
    return rows[i];
  }
  async deleteRow(name, id) { return this.deleteRows(name, [id]); }
  async addRows(name, objs) {
    const rows = await this.loadTable(name);
    const added = objs.map((o, i) => ({ ...o, id: `${name[0]}${Date.now().toString(36)}${i}${Math.random().toString(36).slice(2, 6)}` }));
    await this._saveTable(name, [...rows, ...added]);
    return added;
  }
  async deleteRows(name, ids) {
    const gone = new Set(ids.map(String));
    const rows = await this.loadTable(name);
    await this._saveTable(name, rows.filter((r) => !gone.has(String(r.id))));
  }
  async searchPeople(q) {
    const users = await this.loadTable('users');
    const s = q.toLowerCase();
    const found = users.filter((u) => `${u.name} ${u.email}`.toLowerCase().includes(s)).map((u) => ({ name: u.name, email: u.email }));
    if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(q.trim()) && !found.some((f) => norm(f.email) === norm(q))) {
      found.push({ name: q.trim().split('@')[0], email: norm(q) });
    }
    return found;
  }
  async setup() { return { created: [] }; }
}

// ================================================================= Microsoft 365 — OneDrive
// Library = one folder in an admin's OneDrive, shared with the team through an "organization, can edit" link:
//   MPAudioCue/Songs/…         the audio files (anyone signed in can upload)
//   MPAudioCue/_data/*.json    users, teams, groups, assignments, songmeta (titles + lengths)
// Everyone opens it through that link (web/config.js → sharedFolderUrl), so no per-person sharing is needed.
const GRAPH = 'https://graph.microsoft.com/v1.0';
const SCOPES = ['User.Read', 'User.ReadBasic.All', 'Files.ReadWrite.All'];

/** Graph's /shares id for a sharing URL: "u!" + base64url(url) */
export function shareId(url) {
  const b64 = btoa(unescape(encodeURIComponent(url))).replace(/=+$/, '').replace(/\//g, '_').replace(/\+/g, '-');
  return `u!${b64}`;
}

export class OneDriveBackend {
  constructor(config) {
    this.mode = 'onedrive';
    this.shared = true;
    this.config = config;
    this.account = null;
    this.cache = new AudioCache();
    this.etags = {}; // data file → eTag (to detect two people saving at once)
  }

  async init() {
    if (!window.msal) throw new Error('Sign-in library did not load (vendor/msal-browser.min.js).');
    const here = new URL('.', location.href);
    this.pca = new window.msal.PublicClientApplication({
      auth: {
        clientId: this.config.clientId,
        authority: `https://login.microsoftonline.com/${this.config.tenantId || 'organizations'}`,
        redirectUri: new URL('redirect.html', here).href,
        postLogoutRedirectUri: new URL('redirect.html', here).href,
      },
      cache: { cacheLocation: 'localStorage' },
    });
    await this.pca.initialize();
    const acct = this.pca.getAllAccounts()[0];
    if (acct) this._setAccount(acct);
    return { configured: true, signedIn: !!this.account };
  }

  _setAccount(acct) {
    this.msalAccount = acct;
    this.account = { name: acct.name || acct.username, email: norm(acct.username) };
  }

  async signIn() {
    const r = await this.pca.loginPopup({ scopes: SCOPES, prompt: 'select_account' });
    this._setAccount(r.account);
    return this.account;
  }

  async signOut() {
    const acct = this.msalAccount;
    this.account = null;
    this.msalAccount = null;
    if (acct) await this.pca.logoutPopup({ account: acct }).catch(() => {});
  }

  async token() {
    if (!this.msalAccount) throw new Error('Please sign in first.');
    try {
      return (await this.pca.acquireTokenSilent({ scopes: SCOPES, account: this.msalAccount })).accessToken;
    } catch {
      return (await this.pca.acquireTokenPopup({ scopes: SCOPES, account: this.msalAccount })).accessToken;
    }
  }

  /** Graph request with retry on throttling (429/503). */
  async graph(path, { method = 'GET', body, headers = {}, raw = false } = {}) {
    const url = path.startsWith('http') ? path : `${GRAPH}${path}`;
    const isBinary = body instanceof Blob || typeof body === 'string';
    for (let attempt = 0; ; attempt++) {
      const res = await fetch(url, {
        method,
        headers: { Authorization: `Bearer ${await this.token()}`, ...(body && !isBinary ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: body && !isBinary ? JSON.stringify(body) : body,
      });
      if ((res.status === 429 || res.status === 503 || res.status === 504) && attempt < 4) {
        await new Promise((r) => setTimeout(r, (Number(res.headers.get('Retry-After')) || 2 ** attempt) * 1000));
        continue;
      }
      if (!res.ok) {
        let msg = `${res.status} ${res.statusText}`;
        try { const j = await res.json(); msg = j.error?.message || msg; } catch { /* not json */ }
        const err = new Error(msg);
        err.status = res.status;
        throw err;
      }
      if (raw) return res;
      return res.status === 204 ? null : res.json();
    }
  }

  async _all(path) {
    const out = [];
    let next = path;
    while (next) {
      const page = await this.graph(next);
      out.push(...(page.value || []));
      next = page['@odata.nextLink'] || null;
    }
    return out;
  }

  /** Finds the shared MPAudioCue folder and its Songs / _data subfolders. */
  async root() {
    if (this.rootRef) return this.rootRef;
    if (!this.config.sharedFolderUrl) {
      const err = new Error('The library folder isn\'t set up yet. An admin needs to click “Set up library”.');
      err.needsSetup = true;
      throw err;
    }
    let item;
    try {
      item = await this.graph(`/shares/${shareId(this.config.sharedFolderUrl)}/driveItem?$select=id,name,parentReference,folder`);
    } catch (err) {
      if (err.status === 403 || err.status === 404) throw new Error('You don\'t have access to the MPAudioCue folder. Ask the admin to check the sharing link in config.js (it must be “People in your organization – can edit”).');
      throw err;
    }
    const driveId = item.parentReference.driveId;
    const kids = await this._all(`/drives/${driveId}/items/${item.id}/children?$select=id,name,folder`);
    const songs = kids.find((k) => k.name === 'Songs' && k.folder);
    const data = kids.find((k) => k.name === '_data' && k.folder);
    if (!songs || !data) throw new Error('The shared MPAudioCue folder is missing its “Songs” or “_data” folder. An admin can click “Set up library” to repair it.');
    this.rootRef = { driveId, rootId: item.id, songsId: songs.id, dataId: data.id };
    return this.rootRef;
  }

  /**
   * One-time setup by the admin, in THEIR OneDrive: creates MPAudioCue/Songs and MPAudioCue/_data,
   * makes an "organization – can edit" sharing link, and returns it for web/config.js.
   */
  async setup() {
    const me = await this.graph('/me/drive?$select=id');
    const ensure = async (parentPath, name) => {
      try {
        return await this.graph(`/me/drive/root:${parentPath}${parentPath.endsWith('/') ? '' : '/'}${encodeURIComponent(name)}`);
      } catch (err) {
        if (err.status !== 404) throw err;
        const parent = parentPath === '/' ? '/me/drive/root' : `/me/drive/root:${parentPath}:`;
        return this.graph(`${parent}/children`, { method: 'POST', body: { name, folder: {}, '@microsoft.graph.conflictBehavior': 'fail' } });
      }
    };
    const root = await ensure('/', 'MPAudioCue');
    await ensure('/MPAudioCue', 'Songs');
    await ensure('/MPAudioCue', '_data');
    const link = await this.graph(`/drives/${me.id}/items/${root.id}/createLink`, { method: 'POST', body: { type: 'edit', scope: 'organization' } });
    const url = link.link?.webUrl;
    if (url && !this.config.sharedFolderUrl) { this.config.sharedFolderUrl = url; this.rootRef = null; }
    return { created: ['MPAudioCue', 'MPAudioCue/Songs', 'MPAudioCue/_data'], sharedFolderUrl: url };
  }

  // ---- data files (JSON) with conflict protection
  async _readData(name) {
    const { driveId, dataId } = await this.root();
    try {
      const meta = await this.graph(`/drives/${driveId}/items/${dataId}:/${name}.json?$select=id,eTag,@microsoft.graph.downloadUrl`);
      const res = await fetch(meta['@microsoft.graph.downloadUrl']);
      const json = await res.json();
      this.etags[name] = meta.eTag;
      return json;
    } catch (err) {
      if (err.status === 404) { this.etags[name] = null; return name === 'songmeta' ? {} : []; }
      throw err;
    }
  }

  async _writeData(name, value) {
    const { driveId, dataId } = await this.root();
    const headers = { 'Content-Type': 'application/json' };
    if (this.etags[name]) headers['If-Match'] = this.etags[name];
    const item = await this.graph(`/drives/${driveId}/items/${dataId}:/${name}.json:/content${this.etags[name] ? '' : '?@microsoft.graph.conflictBehavior=fail'}`, { method: 'PUT', body: JSON.stringify(value), headers });
    this.etags[name] = item.eTag;
  }

  /** Read → change → write; if someone else saved in between, re-read and apply the change again. */
  async _update(name, change) {
    for (let attempt = 0; attempt < 5; attempt++) {
      const current = await this._readData(name);
      const { next, result } = change(current);
      try {
        await this._writeData(name, next);
        return result;
      } catch (err) {
        if (err.status !== 412 && err.status !== 409) throw err; // 412/409 = changed by someone else
      }
    }
    throw new Error('Someone else is saving at the same time. Please try again.');
  }

  async loadTable(name) { const v = await this._readData(name); return Array.isArray(v) ? v : []; }
  /** Adds several rows in one save. */
  async addRows(name, objs) {
    const rows = objs.map((o, i) => ({ ...o, id: `${name[0]}${Date.now().toString(36)}${i}${Math.random().toString(36).slice(2, 6)}` }));
    return this._update(name, (cur) => ({ next: [...(Array.isArray(cur) ? cur : []), ...rows], result: rows }));
  }
  async deleteRows(name, ids) {
    const gone = new Set(ids.map(String));
    return this._update(name, (cur) => ({ next: (Array.isArray(cur) ? cur : []).filter((r) => !gone.has(String(r.id))), result: null }));
  }
  async addRow(name, obj) {
    const row = { ...obj, id: `${name[0]}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}` };
    return this._update(name, (rows) => ({ next: [...(Array.isArray(rows) ? rows : []), row], result: row }));
  }
  async updateRow(name, id, patch) {
    return this._update(name, (rows) => {
      const list = Array.isArray(rows) ? rows : [];
      const i = list.findIndex((r) => String(r.id) === String(id));
      if (i < 0) throw new Error('That item was removed by someone else.');
      const next = list.slice();
      next[i] = { ...list[i], ...patch, id: list[i].id };
      return { next, result: next[i] };
    });
  }
  async deleteRow(name, id) {
    return this._update(name, (rows) => ({ next: (Array.isArray(rows) ? rows : []).filter((r) => String(r.id) !== String(id)), result: null }));
  }

  // ---- songs
  async loadSongs(onProgress) {
    const { driveId, songsId } = await this.root();
    const meta = await this._readData('songmeta');
    const out = [];
    let next = `/drives/${driveId}/items/${songsId}/children?$top=999&$select=id,name,size,eTag,file,createdBy,createdDateTime`;
    while (next) {
      const page = await this.graph(next);
      for (const it of page.value || []) {
        if (!it.file) continue;
        const m = meta[it.id] || {};
        out.push({
          id: it.id, name: it.name, title: m.title || songTitleFromFile(it.name), size: it.size, durationSec: m.durationSec ?? null,
          uploadedBy: it.createdBy?.user?.displayName || '', uploadedByEmail: norm(it.createdBy?.user?.email || m.uploadedByEmail || ''),
          uploadedAt: it.createdDateTime, eTag: it.eTag,
        });
      }
      onProgress?.(out.length);
      next = page['@odata.nextLink'] || null;
    }
    return out;
  }

  async uploadSong(file, { durationSec, title } = {}, onProgress) {
    const { driveId, songsId } = await this.root();
    const safeName = file.name.replace(/[#%*:<>?/\\|"]/g, '_');
    const target = `/drives/${driveId}/items/${songsId}:/${encodeURIComponent(safeName)}:`;
    let item;
    if (file.size <= 4 * 1024 * 1024) {
      item = await this.graph(`${target}/content?@microsoft.graph.conflictBehavior=rename`, { method: 'PUT', body: file, headers: { 'Content-Type': file.type || 'application/octet-stream' } });
      onProgress?.(1);
    } else {
      const session = await this.graph(`${target}/createUploadSession`, { method: 'POST', body: { item: { '@microsoft.graph.conflictBehavior': 'rename' } } });
      const CHUNK = 320 * 1024 * 16; // 5 MiB (Microsoft requires multiples of 320 KiB)
      for (let start = 0; start < file.size; start += CHUNK) {
        const end = Math.min(file.size, start + CHUNK);
        let res;
        for (let attempt = 0; attempt < 4; attempt++) {
          res = await fetch(session.uploadUrl, { method: 'PUT', headers: { 'Content-Range': `bytes ${start}-${end - 1}/${file.size}` }, body: file.slice(start, end) });
          if (res.ok) break;
          await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
        }
        if (!res.ok) throw new Error(`Upload failed (${res.status})`);
        onProgress?.(end / file.size);
        if (end === file.size) item = await res.json();
      }
    }
    const songTitle = title || songTitleFromFile(file.name);
    await this._update('songmeta', (m) => ({ next: { ...(m && !Array.isArray(m) ? m : {}), [item.id]: { title: songTitle, durationSec: durationSec ?? null, uploadedByEmail: this.account?.email } }, result: null })).catch(() => {});
    return {
      id: item.id, name: item.name, title: songTitle, size: item.size, durationSec: durationSec ?? null,
      uploadedBy: this.account?.name, uploadedByEmail: this.account?.email, uploadedAt: item.createdDateTime || new Date().toISOString(), eTag: item.eTag,
    };
  }

  async deleteSong(id) {
    const { driveId } = await this.root();
    await this.graph(`/drives/${driveId}/items/${id}`, { method: 'DELETE' }); // goes to the owner's OneDrive recycle bin
    await this._update('songmeta', (m) => { const n = { ...(m || {}) }; delete n[id]; return { next: n, result: null }; }).catch(() => {});
  }

  /** Song audio: from the local cache if possible, otherwise downloaded once and cached. */
  async getAudio(id, eTag) {
    const cached = await this.cache.get(id, eTag).catch(() => null);
    if (cached) return cached.arrayBuffer();
    const { driveId } = await this.root();
    const meta = await this.graph(`/drives/${driveId}/items/${id}?$select=id,eTag,@microsoft.graph.downloadUrl`);
    const url = meta['@microsoft.graph.downloadUrl'];
    if (!url) throw new Error('No download link returned for this song');
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Download failed (${res.status})`);
    const blob = await res.blob();
    await this.cache.put(id, meta.eTag, blob).catch(() => {});
    return blob.arrayBuffer();
  }

  /** Company directory search (people picker). */
  async searchPeople(q) {
    const s = encodeURIComponent(q.replace(/"/g, ''));
    const res = await this.graph(`/users?$search="displayName:${s}" OR "mail:${s}"&$select=displayName,mail,userPrincipalName&$top=15`, { headers: { ConsistencyLevel: 'eventual' } });
    return (res.value || []).map((u) => ({ name: u.displayName, email: norm(u.mail || u.userPrincipalName) }));
  }
}

export { LocalBackend as DemoBackend };

// ================================================================= Google Drive (personal account, shareable)
// Library = a "MPAudioCue" folder in the owner's My Drive (Songs/ + _data/), shared with each person the admin adds.
// Sign-in uses Google Identity Services (token model); files use the Drive API v3 over HTTPS.
const GDRIVE = 'https://www.googleapis.com/drive/v3';
const GUPLOAD = 'https://www.googleapis.com/upload/drive/v3';
const GSCOPES = 'https://www.googleapis.com/auth/drive openid email profile';
const FOLDER = 'application/vnd.google-apps.folder';
const GACCOUNT_KEY = 'mpac-google-account';
const GTOKEN_KEY = 'mpac-google-token';

/** Folder id from a Drive link ("…/folders/<id>", "…?id=<id>") or a bare id. */
export function driveFolderId(link) {
  const s = String(link || '').trim();
  const m = /\/folders\/([\w-]{10,})/.exec(s) || /[?&]id=([\w-]{10,})/.exec(s);
  if (m) return m[1];
  return /^[\w-]{10,}$/.test(s) ? s : null;
}

function loadScript(src) {
  return new Promise((resolve, reject) => {
    if ([...document.scripts].some((s) => s.src === src)) { resolve(); return; }
    const el = document.createElement('script');
    el.src = src; el.async = true;
    el.onload = () => resolve();
    el.onerror = () => reject(new Error(`Could not load ${src}. Is the internet (or accounts.google.com) blocked?`));
    document.head.appendChild(el);
  });
}

export class GoogleDriveBackend {
  constructor(config) {
    this.mode = 'google';
    this.shared = true;
    this.config = config; // { clientId, folderUrl }
    this.account = null;
    this.cache = new AudioCache();
    this.versions = {};
    this.dataIds = {};
  }

  async init() {
    if (!window.google?.accounts?.oauth2) await loadScript('https://accounts.google.com/gsi/client');
    this.tokenClient = window.google.accounts.oauth2.initTokenClient({
      client_id: this.config.clientId,
      scope: GSCOPES,
      callback: () => {},
    });
    try {
      const acc = JSON.parse(localStorage.getItem(GACCOUNT_KEY) || 'null');
      const tok = JSON.parse(sessionStorage.getItem(GTOKEN_KEY) || 'null');
      if (acc && tok && tok.expires > Date.now() + 60000) { this.account = acc; this.tok = tok; }
      this.rememberedEmail = acc?.email || null;
    } catch { /* ignore */ }
    return { configured: true, signedIn: !!this.account };
  }

  _request(prompt) {
    return new Promise((resolve, reject) => {
      this.tokenClient.callback = (resp) => {
        if (resp.error) { reject(new Error(resp.error_description || resp.error)); return; }
        this.tok = { token: resp.access_token, expires: Date.now() + (Number(resp.expires_in) || 3600) * 1000 };
        try { sessionStorage.setItem(GTOKEN_KEY, JSON.stringify(this.tok)); } catch { /* ignore */ }
        resolve(this.tok.token);
      };
      this.tokenClient.error_callback = (err) => reject(new Error(err?.message || err?.type || 'Google sign-in was closed'));
      const opts = { prompt };
      if (this.rememberedEmail) opts.login_hint = this.rememberedEmail;
      this.tokenClient.requestAccessToken(opts);
    });
  }

  async signIn() {
    await this._request(this.rememberedEmail ? '' : 'select_account');
    const me = await (await fetch('https://www.googleapis.com/oauth2/v3/userinfo', { headers: { Authorization: `Bearer ${this.tok.token}` } })).json();
    this.account = { name: me.name || me.email, email: norm(me.email) };
    this.rememberedEmail = this.account.email;
    localStorage.setItem(GACCOUNT_KEY, JSON.stringify(this.account));
    return this.account;
  }

  async signOut() {
    try { if (this.tok) window.google.accounts.oauth2.revoke(this.tok.token, () => {}); } catch { /* ignore */ }
    this.tok = null; this.account = null; this.rememberedEmail = null;
    localStorage.removeItem(GACCOUNT_KEY); sessionStorage.removeItem(GTOKEN_KEY);
  }

  async token() {
    if (this.tok && this.tok.expires > Date.now() + 60000) return this.tok.token;
    if (!this.account) throw new Error('Please sign in with Google first.');
    try { return await this._request(''); } catch (err) {
      throw new Error(`Google sign-in expired — open the Library and click “Sign in with Google”. (${err.message})`);
    }
  }

  async api(url, { method = 'GET', body, headers = {}, raw = false } = {}) {
    const full = url.startsWith('http') ? url : `${GDRIVE}${url}`;
    const isBinary = body instanceof Blob || typeof body === 'string';
    for (let attempt = 0; ; attempt++) {
      const res = await fetch(full, {
        method,
        headers: { Authorization: `Bearer ${await this.token()}`, ...(body && !isBinary ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: body && !isBinary ? JSON.stringify(body) : body,
      });
      if ((res.status === 429 || res.status >= 500 || (res.status === 403 && /rate/i.test(res.statusText))) && attempt < 4) {
        await new Promise((r) => setTimeout(r, 2 ** attempt * 1000));
        continue;
      }
      if (!res.ok) {
        let msg = `${res.status} ${res.statusText}`;
        try { const j = await res.json(); msg = j.error?.message || msg; } catch { /* not json */ }
        const err = new Error(msg); err.status = res.status; throw err;
      }
      if (raw) return res;
      return res.status === 204 ? null : res.json();
    }
  }

  async _list(q, fields) {
    const out = [];
    let pageToken = '';
    do {
      const u = `/files?q=${encodeURIComponent(q)}&fields=${encodeURIComponent(`nextPageToken,files(${fields})`)}&pageSize=1000&supportsAllDrives=true&includeItemsFromAllDrives=true${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`;
      const r = await this.api(u);
      out.push(...(r.files || []));
      pageToken = r.nextPageToken || '';
    } while (pageToken);
    return out;
  }

  async root() {
    if (this.rootRef) return this.rootRef;
    const id = driveFolderId(this.config.folderUrl);
    if (!id) {
      const err = new Error('The Google Drive library folder isn\'t set up yet.');
      err.needsSetup = true;
      throw err;
    }
    try { await this.api(`/files/${id}?fields=id,name&supportsAllDrives=true`); } catch (err) {
      if (err.status === 404 || err.status === 403) throw new Error('You don\'t have access to the MPAudioCue Google Drive folder. Ask the library owner to add you under People & Teams (that shares the folder with you).');
      throw err;
    }
    const kids = await this._list(`'${id}' in parents and mimeType='${FOLDER}' and trashed=false`, 'id,name');
    const songs = kids.find((k) => k.name === 'Songs');
    const data = kids.find((k) => k.name === '_data');
    if (!songs || !data) throw new Error('The MPAudioCue folder is missing its “Songs” or “_data” folder. The owner can click “Set up library” to repair it.');
    this.rootRef = { rootId: id, songsId: songs.id, dataId: data.id };
    return this.rootRef;
  }

  async _ensureFolder(name, parent) {
    const found = await this._list(`name='${name}' and '${parent}' in parents and mimeType='${FOLDER}' and trashed=false`, 'id,name');
    if (found[0]) return found[0].id;
    return (await this.api('/files?fields=id', { method: 'POST', body: { name, mimeType: FOLDER, parents: [parent] } })).id;
  }

  /** One-time setup in the signed-in person's My Drive. Returns the folder link to share. */
  async setup() {
    const rootId = driveFolderId(this.config.folderUrl) || await this._ensureFolder('MPAudioCue', 'root');
    await this._ensureFolder('Songs', rootId);
    await this._ensureFolder('_data', rootId);
    const folderUrl = `https://drive.google.com/drive/folders/${rootId}`;
    this.config.folderUrl = folderUrl;
    this.rootRef = null;
    return { created: ['MPAudioCue', 'MPAudioCue/Songs', 'MPAudioCue/_data'], folderUrl };
  }

  /** Gives a person edit access to the library folder (Google emails them a notice). */
  async share(email) {
    const { rootId } = await this.root();
    await this.api(`/files/${rootId}/permissions?sendNotificationEmail=true&supportsAllDrives=true`, { method: 'POST', body: { type: 'user', role: 'writer', emailAddress: email } });
  }

  async unshare(email) {
    const { rootId } = await this.root();
    const r = await this.api(`/files/${rootId}/permissions?fields=permissions(id,emailAddress,role)&supportsAllDrives=true`);
    const p = (r.permissions || []).find((x) => norm(x.emailAddress) === norm(email) && x.role !== 'owner');
    if (p) await this.api(`/files/${rootId}/permissions/${p.id}?supportsAllDrives=true`, { method: 'DELETE' });
  }

  // ---- data files
  async _dataFile(name) {
    if (this.dataIds[name]) return this.dataIds[name];
    const { dataId } = await this.root();
    const f = (await this._list(`name='${name}.json' and '${dataId}' in parents and trashed=false`, 'id,version'))[0];
    if (f) this.dataIds[name] = f.id;
    return f?.id || null;
  }

  async _readData(name) {
    const id = await this._dataFile(name);
    if (!id) { this.versions[name] = null; return name === 'songmeta' ? {} : []; }
    const meta = await this.api(`/files/${id}?fields=version`);
    const res = await this.api(`/files/${id}?alt=media`, { raw: true });
    this.versions[name] = meta.version;
    return res.json();
  }

  async _writeData(name, value) {
    const id = await this._dataFile(name);
    const body = JSON.stringify(value);
    if (id) {
      const now = await this.api(`/files/${id}?fields=version`);
      if (this.versions[name] && now.version !== this.versions[name]) { const e = new Error('changed'); e.status = 412; throw e; }
      const r = await this.api(`${GUPLOAD}/files/${id}?uploadType=media&fields=id,version`, { method: 'PATCH', body, headers: { 'Content-Type': 'application/json' } });
      this.versions[name] = r.version;
      return;
    }
    const { dataId } = await this.root();
    const boundary = `mpac${Date.now()}`;
    const multipart = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({ name: `${name}.json`, parents: [dataId], mimeType: 'application/json' })}\r\n--${boundary}\r\nContent-Type: application/json\r\n\r\n${body}\r\n--${boundary}--`;
    const r = await this.api(`${GUPLOAD}/files?uploadType=multipart&fields=id,version`, { method: 'POST', body: multipart, headers: { 'Content-Type': `multipart/related; boundary=${boundary}` } });
    this.dataIds[name] = r.id;
    this.versions[name] = r.version;
  }

  async _update(name, change) {
    for (let attempt = 0; attempt < 5; attempt++) {
      const current = await this._readData(name);
      const { next, result } = change(current);
      try { await this._writeData(name, next); return result; } catch (err) { if (err.status !== 412) throw err; }
    }
    throw new Error('Someone else is saving at the same time. Please try again.');
  }

  loadTable(name) { return this._readData(name).then((v) => (Array.isArray(v) ? v : [])); }
  addRow(name, obj) { return this.addRows(name, [obj]).then((r) => r[0]); }
  async addRows(name, objs) {
    const rows = objs.map((o, i) => ({ ...o, id: `${name[0]}${Date.now().toString(36)}${i}${Math.random().toString(36).slice(2, 6)}` }));
    return this._update(name, (cur) => ({ next: [...(Array.isArray(cur) ? cur : []), ...rows], result: rows }));
  }
  updateRow(name, id, patch) {
    return this._update(name, (rows) => {
      const list = Array.isArray(rows) ? rows : [];
      const i = list.findIndex((r) => String(r.id) === String(id));
      if (i < 0) throw new Error('That item was removed by someone else.');
      const next = list.slice();
      next[i] = { ...list[i], ...patch, id: list[i].id };
      return { next, result: next[i] };
    });
  }
  deleteRow(name, id) { return this.deleteRows(name, [id]); }
  deleteRows(name, ids) {
    const gone = new Set(ids.map(String));
    return this._update(name, (cur) => ({ next: (Array.isArray(cur) ? cur : []).filter((r) => !gone.has(String(r.id))), result: null }));
  }

  // ---- songs (title / length / uploader kept in the file's appProperties)
  async loadSongs(onProgress) {
    const { songsId } = await this.root();
    const files = await this._list(`'${songsId}' in parents and trashed=false and mimeType!='${FOLDER}'`, 'id,name,size,createdTime,version,md5Checksum,owners(displayName,emailAddress),appProperties');
    onProgress?.(files.length);
    return files.map((f) => ({
      id: f.id, name: f.name,
      title: f.appProperties?.title || songTitleFromFile(f.name),
      size: Number(f.size) || 0,
      durationSec: f.appProperties?.durationSec ? Number(f.appProperties.durationSec) : null,
      uploadedBy: f.appProperties?.uploadedBy || f.owners?.[0]?.displayName || '',
      uploadedByEmail: norm(f.appProperties?.uploadedByEmail || f.owners?.[0]?.emailAddress || ''),
      uploadedAt: f.createdTime,
      eTag: f.md5Checksum || f.version,
    }));
  }

  async uploadSong(file, { durationSec, title } = {}, onProgress) {
    const { songsId } = await this.root();
    const songTitle = (title || songTitleFromFile(file.name)).slice(0, 90);
    const meta = {
      name: file.name, parents: [songsId],
      appProperties: { title: songTitle, uploadedBy: String(this.account?.name || '').slice(0, 60), uploadedByEmail: this.account?.email || '', ...(Number.isFinite(durationSec) ? { durationSec: String(durationSec) } : {}) },
    };
    const start = await this.api(`${GUPLOAD}/files?uploadType=resumable&supportsAllDrives=true&fields=id,name,size,createdTime,version,md5Checksum`, {
      method: 'POST', body: meta, raw: true,
      headers: { 'X-Upload-Content-Type': file.type || 'application/octet-stream', 'X-Upload-Content-Length': String(file.size) },
    });
    const session = start.headers.get('Location');
    if (!session) throw new Error('Google Drive did not return an upload address');
    const CHUNK = 256 * 1024 * 20; // 5 MiB; Google requires multiples of 256 KiB
    let item = null;
    for (let s = 0; s < file.size || (file.size === 0 && !item); s += CHUNK) {
      const e = Math.min(file.size, s + CHUNK);
      let res;
      for (let attempt = 0; attempt < 4; attempt++) {
        res = await fetch(session, { method: 'PUT', headers: { 'Content-Range': file.size ? `bytes ${s}-${e - 1}/${file.size}` : 'bytes */0' }, body: file.slice(s, e) });
        if (res.ok || res.status === 308) break;
        await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
      }
      if (!(res.ok || res.status === 308)) throw new Error(`Upload failed (${res.status})`);
      onProgress?.(file.size ? e / file.size : 1);
      if (res.ok) { item = await res.json(); break; }
    }
    return {
      id: item.id, name: item.name, title: songTitle, size: Number(item.size) || file.size, durationSec: durationSec ?? null,
      uploadedBy: this.account?.name, uploadedByEmail: this.account?.email, uploadedAt: item.createdTime || new Date().toISOString(), eTag: item.md5Checksum || item.version,
    };
  }

  /** Moves the song to the uploader's trash; if you don't own it, removes it from the library folder instead. */
  async deleteSong(id) {
    const { songsId } = await this.root();
    try {
      await this.api(`/files/${id}?supportsAllDrives=true`, { method: 'PATCH', body: { trashed: true } });
    } catch (err) {
      if (err.status !== 403) throw err;
      await this.api(`/files/${id}?removeParents=${songsId}&supportsAllDrives=true`, { method: 'PATCH', body: {} });
    }
  }

  async getAudio(id, eTag) {
    const cached = await this.cache.get(id, eTag).catch(() => null);
    if (cached) return cached.arrayBuffer();
    const res = await this.api(`/files/${id}?alt=media&supportsAllDrives=true`, { raw: true });
    const blob = await res.blob();
    await this.cache.put(id, eTag, blob).catch(() => {});
    return blob.arrayBuffer();
  }

  /** Personal Google accounts have no company directory: type the person's email. */
  async searchPeople(q) {
    const s = q.trim();
    return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s) ? [{ name: s.split('@')[0], email: norm(s) }] : [];
  }
}
