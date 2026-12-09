// Browser version of the bridge that the desktop app gets from Electron (window.mpac).
// Same app code runs on top of it; only file access, menus and system features differ.
import { importAcShow, isAudioPath, showToJSON } from '../shared/model.js';
import { parseLibPath } from './connection.js';
import * as FS from './fileStore.js';

const files = new Map(); // key → File  (keys look like "web:12/Song Name.mp3")
const byName = new Map(); // lowercase file name → key (most recent)
let seq = 0;
let menuHandler = () => {};
let showHandle = null; // File System Access handle of the open show (Chrome/Edge)
let state = { dirty: false, playing: false };

function register(file) {
  for (const [k, f] of files) {
    if (f.name === file.name && f.size === file.size && f.lastModified === file.lastModified) {
      byName.set(file.name.toLowerCase(), k);
      return k;
    }
  }
  const key = `web:${++seq}/${file.name}`;
  files.set(key, file);
  byName.set(file.name.toLowerCase(), key);
  return key;
}
const baseName = (p) => String(p).split(/[\\/]/).pop();

/** Registers a file the page got with a handle, so the browser can find it again next time. */
async function registerHandle(handle, file) {
  const id = await FS.rememberFile(handle, file);
  if (!id) return register(file);
  const key = `fs:${id}/${file.name}`;
  files.set(key, file);
  byName.set(file.name.toLowerCase(), key);
  return key;
}
const sameFile = (f, src) => f && src && f.name.toLowerCase() === String(src.name || '').toLowerCase() && (src.size == null || f.size === src.size);
const segsOf = (p) => String(p || '').split(/[\\/]+/).filter(Boolean);

/** Collects audio files from a dropped / chosen folder, sorted like Finder / Explorer. */
async function audioInFolder(dir, out = [], depth = 0) {
  if (depth > 3) return out;
  const entries = [];
  for await (const e of dir.values()) if (!e.name.startsWith('.')) entries.push(e);
  entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
  for (const e of entries) {
    if (e.kind === 'directory') await audioInFolder(e, out, depth + 1);
    else if (isAudioPath(e.name)) out.push(await registerHandle(e, await e.getFile()));
  }
  return out;
}

/**
 * Finds each cue's audio: files already open in this page, files this browser remembers, then the
 * remembered music folders (by sub-path, then by name + size). Cues whose folder/file needs the user's
 * OK first are counted in needsAccess (the app shows an "Allow access" button for those).
 */
async function resolvePaths(json) {
  let missing = 0;
  const pending = [];
  const folderList = FS.supported ? await FS.folders() : [];
  const folderOk = new Map();
  for (const f of folderList) folderOk.set(f.id, (await FS.permission(f.handle)) === 'granted');
  const searched = new Map(); // folder id → Map(name → hits), built once per open
  for (const d of json.decks || []) {
    for (const c of d.cues || []) {
      if (String(c.path).startsWith('lib:')) { c.missing = false; continue; } // library songs load on demand
      const src = c.source || { name: baseName(c.path) };
      if (!src.name) src.name = baseName(c.path);
      let key = files.has(c.path) ? c.path : null;
      // Already open in this page under another key
      if (!key) for (const [k, f] of files) if (sameFile(f, src)) { key = k; break; }
      if (!key && !src.size) key = byName.get(src.name.toLowerCase()) || null;
      // A file this browser remembers
      let needs = false;
      if (!key && FS.supported) {
        const m = /^fs:([^/]+)\//.exec(String(c.path));
        const rec = (m && await FS.fileRecord(m[1])) || await FS.findFileRecord(src);
        if (rec) {
          const perm = await FS.permission(rec.handle);
          if (perm === 'granted') {
            try {
              const f = await rec.handle.getFile();
              key = `fs:${rec.id}/${f.name}`;
              files.set(key, f);
            } catch { /* file was moved or deleted */ }
          } else if (perm === 'prompt') needs = true;
        }
      }
      // Remembered music folders
      if (!key) {
        const tails = [];
        if (src.rel) tails.push(segsOf(src.rel));
        for (const p of [src.abs, src.unc, c.relativePath]) {
          const r = segsOf(p);
          for (let k = Math.min(4, r.length); k >= 1; k--) tails.push(r.slice(r.length - k));
        }
        const ordered = [...folderList].sort((a, b) => (b.name === src.folder) - (a.name === src.folder));
        for (const f of ordered) {
          if (!folderOk.get(f.id)) { needs = true; continue; }
          for (const t of tails) {
            const hit = await FS.fileAt(f.handle, t);
            if (hit && sameFile(hit.file, src)) { key = await registerHandle(hit.handle, hit.file); break; }
          }
          if (key) break;
        }
        if (!key) {
          for (const f of ordered) {
            if (!folderOk.get(f.id)) continue;
            if (!searched.has(f.id)) {
              const names = new Set();
              for (const dd of json.decks || []) for (const cc of dd.cues || []) names.add(String(cc.source?.name || baseName(cc.path)).toLowerCase());
              searched.set(f.id, await FS.searchFolder(f.handle, names));
            }
            const hit = (searched.get(f.id).get(src.name.toLowerCase()) || []).find((h) => sameFile(h.file, src));
            if (hit) { key = await registerHandle(hit.handle, hit.file); break; }
          }
        }
      }
      if (key) { c.path = key; c.missing = false; } else { c.missing = true; missing++; if (needs) pending.push(c.id); }
    }
  }
  return { missing, needsAccess: pending.length };
}

/** Saves where each song came from with the show (name, size, music folder and path inside it). */
async function describeSources(json) {
  for (const d of json.decks || []) {
    for (const c of d.cues || []) {
      const f = files.get(c.path);
      if (!f) continue;
      const src = { ...(c.source || {}), name: f.name, size: f.size, modified: f.lastModified };
      const m = /^fs:([^/]+)\//.exec(c.path);
      if (m && FS.supported) {
        const rec = await FS.fileRecord(m[1]);
        const where = rec && await FS.pathInFolders(rec.handle);
        if (where) { src.folder = where.folder; src.rel = where.rel; }
      }
      c.source = src;
    }
  }
  return json;
}

/** Opens the browser's file chooser. Resolves [] if cancelled. */
function pickFiles({ accept = '', multiple = false, directory = false } = {}) {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.multiple = multiple;
    if (directory) input.webkitdirectory = true;
    input.style.display = 'none';
    document.body.appendChild(input);
    const done = (list) => { input.remove(); resolve(list); };
    input.addEventListener('change', () => done([...input.files]));
    input.addEventListener('cancel', () => done([]));
    input.click();
  });
}

const AUDIO_ACCEPT = '.mp3,.wav,.wave,.aif,.aiff,.aifc,.m4a,.aac,.flac,.ogg,.opus,audio/*';

async function walkDirectory(handle, wanted, out, depth = 0) {
  if (depth > 6) return;
  for await (const entry of handle.values()) {
    if (entry.name.startsWith('.')) continue;
    if (entry.kind === 'directory') await walkDirectory(entry, wanted, out, depth + 1);
    else if (wanted.has(entry.name.toLowerCase()) && !out.has(entry.name.toLowerCase())) {
      out.set(entry.name.toLowerCase(), await registerHandle(entry, await entry.getFile()));
    }
  }
}

function download(name, text) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}

// ---- Screen wake lock while the page is open (keeps the laptop from sleeping mid-show)
let wakeLock = null;
async function keepAwake() {
  try {
    if ('wakeLock' in navigator && document.visibilityState === 'visible' && !wakeLock) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    }
  } catch { /* not allowed here */ }
}
document.addEventListener('visibilitychange', keepAwake);
window.addEventListener('pointerdown', keepAwake, { once: true });

// ---- Warn before closing the tab
window.addEventListener('beforeunload', (e) => {
  if (state.dirty || state.playing) { e.preventDefault(); e.returnValue = ''; }
});

// ---- Ctrl/Cmd shortcuts that the desktop app gets from its menu bar
window.addEventListener('keydown', (e) => {
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
  const k = e.key.toLowerCase();
  const map = { s: e.shiftKey ? 'saveAs' : 'save', o: 'open', 1: 'addA', 2: 'addB' };
  if (map[k]) { e.preventDefault(); menuHandler(map[k]); }
});

window.mpac = {
  platform: 'web',
  isWeb: true,
  chooseAudioFiles: async () => {
    if (FS.supported && window.showOpenFilePicker) {
      try {
        const hs = await window.showOpenFilePicker({ id: 'mpac-audio', multiple: true, types: [{ description: 'Audio', accept: { 'audio/*': AUDIO_ACCEPT.split(',').filter((x) => x.startsWith('.')) } }] });
        const out = [];
        for (const h of hs) { const f = await h.getFile(); if (isAudioPath(f.name)) out.push(await registerHandle(h, f)); }
        return out;
      } catch (err) { if (err.name === 'AbortError') return []; /* fall back below */ }
    }
    return (await pickFiles({ accept: AUDIO_ACCEPT, multiple: true })).filter((f) => isAudioPath(f.name)).map(register);
  },
  /** Dropped files and folders (Chrome / Edge remember them; a dropped folder becomes a music folder). */
  pathsForDrop: async (dt) => {
    const items = [...(dt.items || [])].filter((i) => i.kind === 'file');
    const handles = FS.supported ? items.map((i) => (i.getAsFileSystemHandle ? i.getAsFileSystemHandle().catch(() => null) : null)) : [];
    const plain = [...dt.files];
    const hs = (await Promise.all(handles)).filter(Boolean);
    if (!hs.length) return plain.filter((f) => f.size > 0).map(register);
    const out = [];
    for (const h of hs) {
      if (h.kind === 'directory') { await FS.rememberFolder(h); await audioInFolder(h, out); }
      else { const f = await h.getFile(); if (isAudioPath(f.name)) out.push(await registerHandle(h, f)); }
    }
    return out;
  },
  expandAudioPaths: async (paths) => paths.filter((p) => isAudioPath(p)),
  readAudio: async (key) => {
    if (!files.has(key) && String(key).startsWith('fs:') && FS.supported) {
      const rec = await FS.fileRecord(/^fs:([^/]+)\//.exec(key)?.[1]);
      if (rec && (await FS.permission(rec.handle)) === 'granted') files.set(key, await rec.handle.getFile());
    }
    if (String(key).startsWith('lib:')) {
      // Song from the shared library (OneDrive / demo): served from this computer's cache, downloaded once if needed.
      if (!window.mpacLibrary) throw new Error('The song library is not available.');
      const { conn, id } = parseLibPath(key);
      return new Uint8Array(await window.mpacLibrary.getAudio(id, conn));
    }
    const f = files.get(key);
    if (!f) throw new Error('This audio file needs to be located again (use “Locate audio folder…”).');
    return new Uint8Array(await f.arrayBuffer());
  },
  filesExist: async (keys) => keys.map((k) => files.has(k) || String(k).startsWith('lib:')),
  recheck: async (json) => ({ json, ...(await resolvePaths(json)) }),
  /** From an "Allow access" click: asks for the remembered music folders / files the show needs. */
  grantAccess: async () => {
    if (!FS.supported) return false;
    let asked = 0;
    for (const f of await FS.folders()) {
      if ((await FS.permission(f.handle)) === 'prompt') { if (!(await FS.ask(f.handle))) return asked > 0; asked++; }
    }
    return true;
  },
  grantFile: async (key, source) => {
    const m = /^fs:([^/]+)\//.exec(String(key));
    const rec = (m && await FS.fileRecord(m[1])) || await FS.findFileRecord(source || { name: baseName(key) });
    return rec ? FS.ask(rec.handle) : false;
  },
  musicFolders: async () => (FS.supported ? (await FS.folders()).map((f) => ({ id: f.id, name: f.name })) : null),
  addMusicFolder: async () => {
    if (!FS.supported) return null;
    try { await FS.rememberFolder(await window.showDirectoryPicker({ id: 'mpac-music', mode: 'read' })); } catch (err) { if (err.name !== 'AbortError') throw err; }
    return (await FS.folders()).map((f) => ({ id: f.id, name: f.name }));
  },
  removeMusicFolder: async (id) => { await FS.forgetFolder(id); return (await FS.folders()).map((f) => ({ id: f.id, name: f.name })); },
  pathForFile: (file) => (file && file.size > 0 ? register(file) : null),

  saveShow: async (json, filePath, saveAs) => {
    await describeSources(json);
    const text = JSON.stringify({ ...json, savedAt: new Date().toISOString() }, null, 2);
    const name = `${(json.name || 'Show').replace(/[\\/:*?"<>|]/g, '')}.mpshow`;
    if (window.showSaveFilePicker) {
      try {
        if (!showHandle || saveAs) showHandle = await window.showSaveFilePicker({ suggestedName: name, types: [{ description: 'MPAudioCue Show', accept: { 'application/json': ['.mpshow'] } }] });
        const w = await showHandle.createWritable();
        await w.write(text);
        await w.close();
        return { filePath: showHandle.name };
      } catch (err) {
        if (err.name === 'AbortError') return null;
        throw err;
      }
    }
    download(name, text);
    return { filePath: name };
  },

  openShow: async () => {
    let file;
    if (window.showOpenFilePicker) {
      try {
        const [h] = await window.showOpenFilePicker({ types: [{ description: 'Shows', accept: { 'application/json': ['.mpshow', '.acshow', '.json'] } }] });
        file = await h.getFile();
        showHandle = file.name.toLowerCase().endsWith('.mpshow') ? h : null;
      } catch (err) { if (err.name === 'AbortError') return null; throw err; }
    } else {
      [file] = await pickFiles({ accept: '.mpshow,.acshow,.json' });
      if (!file) return null;
      showHandle = null;
    }
    const raw = JSON.parse((await file.text()).replace(/^﻿/, ''));
    if (!Array.isArray(raw.decks) && (Array.isArray(raw.Cues) || Array.isArray(raw.cues))) {
      const json = importAcShow(raw);
      return { json, filePath: null, sourcePath: file.name, imported: true, ...(await resolvePaths(json)) };
    }
    return { json: raw, filePath: file.name, ...(await resolvePaths(raw)) };
  },
  collectShow: async () => { throw new Error('Portable shows are only available in the desktop app. In the browser, keep the show file in the same folder as its audio.'); },
  relinkFile: async () => {
    if (FS.supported && window.showOpenFilePicker) {
      try {
        const [h] = await window.showOpenFilePicker({ id: 'mpac-audio' });
        return await registerHandle(h, await h.getFile());
      } catch (err) { if (err.name === 'AbortError') return null; }
    }
    const [f] = await pickFiles({ accept: AUDIO_ACCEPT });
    return f ? register(f) : null;
  },
  /** Ask for the folder that holds the show's audio and match files by name. */
  findMissing: async (names) => {
    const wanted = new Set(names.map((n) => n.toLowerCase()));
    const out = new Map();
    if (window.showDirectoryPicker) {
      try {
        const dir = await window.showDirectoryPicker({ id: 'mpac-music', mode: 'read' });
        await walkDirectory(dir, wanted, out);
        if (out.size) await FS.rememberFolder(dir); // searched automatically next time
      } catch (err) { if (err.name === 'AbortError') return null; throw err; }
    } else {
      const list = await pickFiles({ directory: true, multiple: true });
      if (!list.length) return null;
      for (const f of list) if (wanted.has(f.name.toLowerCase()) && !out.has(f.name.toLowerCase())) out.set(f.name.toLowerCase(), register(f));
    }
    return Object.fromEntries(out);
  },

  peaksGet: async () => null,
  peaksPut: async () => false,

  writeAutosave: async (json) => { try { localStorage.setItem('mpac-autosave', JSON.stringify(json)); } catch { /* storage full */ } },
  readAutosave: async () => {
    try {
      const json = JSON.parse(localStorage.getItem('mpac-autosave') || 'null');
      if (json) await resolvePaths(json);
      return json;
    } catch { return null; }
  },
  clearAutosave: async () => { try { localStorage.removeItem('mpac-autosave'); } catch { /* ignore */ } },

  getSettings: async () => ({}),
  remoteStatus: async () => ({ enabled: false, port: 0, running: false, error: 'Not available in the browser version' }),
  configureRemote: async () => ({ enabled: false, port: 0, running: false, error: 'Not available in the browser version' }),
  replyRemote: () => {},

  setAppState: (s) => { state = { ...state, ...s }; if (s.playing) keepAwake(); },
  quitNow: () => {},
  takePendingOpen: async () => null,
  log: (msg) => console.info('[MPAudioCue]', msg),

  onMenu: (cb) => { menuHandler = cb; },
  onOpenPath: () => {},
  onRemoteCommand: () => {},

  /** Browsers only reveal output-device names after the user allows audio access once. */
  requestOutputAccess: async () => {
    try {
      const s = await navigator.mediaDevices.getUserMedia({ audio: true });
      s.getTracks().forEach((t) => t.stop());
    } catch (err) {
      throw new Error(`The browser did not allow access (${err.message}).`);
    }
    window.dispatchEvent(new Event('mpac-devices'));
  },
};

// ---- Menu bar (the desktop app has the operating system's menu bar instead)
const CONN = { local: '💻 Local', onedrive: '☁️ OneDrive', google: '🟢 Google Drive' };
const lib = () => window.mpacLibrary;

function menuItems(name) {
  const current = lib()?.current?.() || 'local';
  switch (name) {
    case 'File': return [
      ['New Show', () => menuHandler('new'), '⌘N'], ['Open Show… (.mpshow or v4 .acshow)', () => menuHandler('open'), '⌘O'],
      ['Save Show', () => menuHandler('save'), '⌘S'], ['Save Show As…', () => menuHandler('saveAs'), '⇧⌘S'], null,
      ['Add Audio Files to Deck A…', () => menuHandler('addA'), '⌘1'], ['Add Audio Files to Deck B…', () => menuHandler('addB'), '⌘2'],
      ['Locate Missing Audio Folder…', () => menuHandler('findMissing')], ['Music Folders…', () => menuHandler('musicFolders')]];
    case 'Connection': return [
      { header: 'Where the song library lives' },
      [`${current === 'local' ? '●' : '○'} 💻 Local — this computer only`, () => lib()?.switchConnection('local')],
      [`${current === 'onedrive' ? '●' : '○'} ☁️ OneDrive — company Microsoft 365`, () => lib()?.switchConnection('onedrive')],
      [`${current === 'google' ? '●' : '○'} 🟢 Google Drive — personal, shareable`, () => lib()?.switchConnection('google')], null,
      ['Connection settings…', () => lib()?.settings(current === 'local' ? 'onedrive' : current)]];
    case 'Library': return [
      ['Open Song Library', () => lib()?.open('all')], ['My Songs', () => lib()?.open('mine')], ['Song Groups', () => lib()?.open('groups')],
      ['People & Teams', () => lib()?.open('people')], null, ['Name / Lock Deck Color Groups…', () => menuHandler('groups')]];
    case 'View': return [
      ['Choose Audio Outputs…', () => requestOutputs()], ['Full Screen', () => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen()).catch(() => {}), 'F11'],
      ['Keyboard Shortcuts', () => menuHandler('help'), 'F1'], null,
      ['Stream Deck…', () => menuHandler('streamdeck')]];
    case 'Help': return [
      ['Getting Started', () => showGettingStarted(true)], ['Keyboard Shortcuts', () => menuHandler('help')], null,
      ['About MPAudioCue', () => alert('MPAudioCue 0.7 — dual-deck live playback\nBrowser version. Shared song library: Local, OneDrive or Google Drive.')]];
    default: return [];
  }
}

function openMenu(btn, name) {
  const menu = document.getElementById('ctxMenu');
  menu.textContent = '';
  for (const it of menuItems(name)) {
    const d = document.createElement('div');
    if (!it) { d.className = 'sep'; menu.appendChild(d); continue; }
    if (it.header) { d.className = 'label'; d.textContent = it.header; menu.appendChild(d); continue; }
    d.className = 'item';
    const label = document.createElement('span'); label.textContent = it[0];
    d.appendChild(label);
    if (it[2]) { const k = document.createElement('span'); k.className = 'kbd-hint'; k.textContent = it[2]; d.appendChild(k); }
    d.onclick = () => { menu.hidden = true; document.querySelectorAll('.menubar button.open').forEach((b) => b.classList.remove('open')); it[1](); };
    menu.appendChild(d);
  }
  const r = btn.getBoundingClientRect();
  menu.style.left = `${r.left}px`;
  menu.style.top = `${r.bottom + 2}px`;
  menu.hidden = false;
  document.querySelectorAll('.menubar button.open').forEach((b) => b.classList.remove('open'));
  btn.classList.add('open');
  const close = (e) => {
    if (menu.contains(e.target) || e.target.closest?.('.menubar')) return;
    menu.hidden = true; btn.classList.remove('open');
    window.removeEventListener('pointerdown', close, true);
  };
  setTimeout(() => window.addEventListener('pointerdown', close, true));
}

async function requestOutputs() {
  if (typeof AudioContext.prototype.setSinkId !== 'function') {
    alert('This browser can only play through the system output. Use Chrome or Edge to choose a different output for each deck.');
    return;
  }
  try {
    await window.mpac.requestOutputAccess();
    const n = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audiooutput').length;
    flash(`${n} audio output${n === 1 ? '' : 's'} found — pick one in each deck's Output menu.`);
  } catch (err) {
    alert(`${err.message}\n\nCheck: the site's microphone permission (icon left of the address bar) and, on a Mac, System Settings → Privacy & Security → Microphone → your browser.`);
  }
}

function flash(msg) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = msg;
  document.getElementById('toasts')?.appendChild(el);
  setTimeout(() => el.remove(), 5000);
}

function buildMenuBar() {
  const bar = document.getElementById('topbar');
  if (!bar) return;
  const mb = document.createElement('nav');
  mb.className = 'menubar';
  for (const name of ['File', 'Connection', 'Library', 'View', 'Help']) {
    const b = document.createElement('button');
    b.textContent = name;
    b.id = `menu${name}`;
    b.addEventListener('click', () => openMenu(b, name));
    b.addEventListener('pointerenter', () => { if (document.querySelector('.menubar button.open') && !b.classList.contains('open')) openMenu(b, name); });
    mb.appendChild(b);
  }
  bar.insertBefore(mb, bar.querySelector('.brand')?.nextSibling || bar.firstChild);
  // Connection status chip (click = Connection menu)
  const chip = document.createElement('button');
  chip.id = 'connChip';
  chip.className = 'conn-chip';
  chip.title = 'Song library connection — click to change';
  chip.addEventListener('click', () => openMenu(chip, 'Connection'));
  bar.insertBefore(chip, document.getElementById('remoteDot'));
  const paint = () => {
    const c = lib()?.current?.() || 'local';
    const who = lib()?.account?.();
    chip.textContent = `${CONN[c]}${who && c !== 'local' ? ` · ${who.name}` : ''}`;
    chip.className = `conn-chip ${c}`;
  };
  window.addEventListener('mpac-connection', paint);
  setInterval(paint, 2000);
  paint();
  if (typeof AudioContext !== 'undefined' && typeof AudioContext.prototype.setSinkId !== 'function') document.body.classList.add('no-sink');
}

// ---- Getting started (first visit, and Help → Getting Started)
function showGettingStarted(force) {
  try { if (!force && localStorage.getItem('mpac-welcome-done')) return; } catch { /* ignore */ }
  const d = document.createElement('dialog');
  d.id = 'welcome';
  d.innerHTML = `
    <h2>Welcome to MPAudioCue</h2>
    <ol class="steps">
      <li><b>Pick where your songs live</b> — <i>Connection</i> menu: <b>Local</b> (this computer), <b>OneDrive</b> (company) or <b>Google Drive</b> (personal, shareable).</li>
      <li><b>Add songs</b> — drag audio files onto a deck, or open <b>📚 Library</b> and send songs or a whole song group to Deck A / B.</li>
      <li><b>Choose outputs</b> — <i>View → Choose Audio Outputs…</i>, then pick each deck's Output (headphones, HDMI, USB, Dante…).</li>
      <li><b>Run the show</b> — click a deck, then <kbd>Space</kbd> play/pause · <kbd>Enter</kbd> play from IN · <kbd>Esc</kbd> stop · <kbd>Shift</kbd>+<kbd>Esc</kbd> stop all. Click the waveform to set the start point; drag the green/red flags for IN/OUT.</li>
    </ol>
    <p class="muted">Tip: hover any button to see what it does. Help → Getting Started shows this again.</p>
    <form method="dialog"><label class="field check"><input type="checkbox" id="welcomeHide" checked> Don't show at startup</label> <button class="primary">Let's go</button></form>`;
  document.body.appendChild(d);
  d.addEventListener('close', () => { try { if (d.querySelector('#welcomeHide').checked) localStorage.setItem('mpac-welcome-done', '1'); } catch { /* ignore */ } d.remove(); });
  d.showModal();
}

function bootWebUi() {
  buildMenuBar();
  setTimeout(() => showGettingStarted(false), 600);
  window.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey || document.querySelector('dialog[open], .lib-modal') || !document.getElementById('lib')?.hidden) return;
    if (/^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName)) return;
    if (e.key === 'F1') { e.preventDefault(); menuHandler('help'); }
  });
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bootWebUi);
else bootWebUi();

export { showToJSON };
