// Browser version of the bridge that the desktop app gets from Electron (window.mpac).
// Same app code runs on top of it; only file access, menus and system features differ.
import { importAcShow, isAudioPath, showToJSON } from '../shared/model.js';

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

/** Marks cues whose audio hasn't been given to the page yet; points the rest at the loaded files. */
function resolvePaths(json) {
  let missing = 0;
  for (const d of json.decks || []) {
    for (const c of d.cues || []) {
      const key = files.has(c.path) ? c.path : byName.get(baseName(c.path).toLowerCase());
      if (key) { c.path = key; c.missing = false; } else { c.missing = true; missing++; }
    }
  }
  return missing;
}

async function walkDirectory(handle, wanted, out, depth = 0) {
  if (depth > 6) return;
  for await (const entry of handle.values()) {
    if (entry.name.startsWith('.')) continue;
    if (entry.kind === 'directory') await walkDirectory(entry, wanted, out, depth + 1);
    else if (wanted.has(entry.name.toLowerCase()) && !out.has(entry.name.toLowerCase())) {
      out.set(entry.name.toLowerCase(), register(await entry.getFile()));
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
  chooseAudioFiles: async () => (await pickFiles({ accept: AUDIO_ACCEPT, multiple: true })).filter((f) => isAudioPath(f.name)).map(register),
  expandAudioPaths: async (paths) => paths.filter((p) => isAudioPath(p)),
  readAudio: async (key) => {
    const f = files.get(key);
    if (!f) throw new Error('This audio file needs to be located again (use “Locate audio folder…”).');
    return new Uint8Array(await f.arrayBuffer());
  },
  filesExist: async (keys) => keys.map((k) => files.has(k)),
  pathForFile: (file) => (file && file.size > 0 ? register(file) : null),

  saveShow: async (json, filePath, saveAs) => {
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
      const missing = resolvePaths(json);
      return { json, filePath: null, sourcePath: file.name, imported: true, missing };
    }
    const missing = resolvePaths(raw);
    return { json: raw, filePath: file.name, missing };
  },
  collectShow: async () => { throw new Error('Portable shows are only available in the desktop app. In the browser, keep the show file in the same folder as its audio.'); },
  relinkFile: async () => {
    const [f] = await pickFiles({ accept: AUDIO_ACCEPT });
    return f ? register(f) : null;
  },
  /** Ask for the folder that holds the show's audio and match files by name. */
  findMissing: async (names) => {
    const wanted = new Set(names.map((n) => n.toLowerCase()));
    const out = new Map();
    if (window.showDirectoryPicker) {
      try {
        const dir = await window.showDirectoryPicker({ id: 'mpac-audio', mode: 'read' });
        await walkDirectory(dir, wanted, out);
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
      if (json) resolvePaths(json);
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

// ---- On-page menu (the desktop app has a real menu bar instead)
function buildWebMenu() {
  const bar = document.getElementById('topbar');
  if (!bar) return;
  const btn = document.createElement('button');
  btn.id = 'webMenu';
  btn.textContent = '☰ Menu';
  bar.insertBefore(btn, bar.firstChild);
  const items = [
    ['New Show', 'new'], ['Open Show… (.mpshow or v4 .acshow)', 'open'], ['Save Show', 'save'], ['Save Show As…', 'saveAs'], null,
    ['Add Audio to Deck A…', 'addA'], ['Add Audio to Deck B…', 'addB'], ['Locate audio folder (missing files)…', 'findMissing'], ['Name / Lock Color Groups…', 'groups'], null,
    ['Keyboard Shortcuts', 'help'],
  ];
  btn.addEventListener('click', () => {
    const menu = document.getElementById('ctxMenu');
    menu.textContent = '';
    for (const it of items) {
      const d = document.createElement('div');
      if (!it) { d.className = 'sep'; menu.appendChild(d); continue; }
      d.className = 'item';
      d.textContent = it[0];
      d.onclick = () => { menu.hidden = true; menuHandler(it[1]); };
      menu.appendChild(d);
    }
    const r = btn.getBoundingClientRect();
    menu.style.left = `${r.left}px`;
    menu.style.top = `${r.bottom + 4}px`;
    menu.hidden = false;
    const close = (e) => { if (!menu.contains(e.target) && e.target !== btn) { menu.hidden = true; window.removeEventListener('pointerdown', close, true); } };
    setTimeout(() => window.addEventListener('pointerdown', close, true));
  });

  const out = document.createElement('button');
  out.id = 'webOutputs';
  out.textContent = '🔈 Choose outputs';
  out.title = 'Let the browser list your audio outputs (HDMI, USB, Dante…) so each deck can use its own';
  out.addEventListener('click', async () => {
    try {
      await window.mpac.requestOutputAccess();
      out.textContent = '🔈 Outputs ready';
      out.disabled = true;
    } catch (err) { alert(err.message); }
  });
  bar.insertBefore(out, document.getElementById('remoteDot'));
  if (typeof AudioContext !== 'undefined' && typeof AudioContext.prototype.setSinkId !== 'function') {
    out.title = 'This browser can only use the system output. Use Chrome or Edge to send each deck to a different output.';
    out.textContent = '🔈 System output only';
    out.disabled = true;
  }
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', buildWebMenu);
else buildWebMenu();

export { showToJSON };
