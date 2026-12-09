// MPAudioCue — renderer entry: app state, show files, master section, keyboard, remote control.
import * as M from '../shared/model.js';
import { AudioLibrary, AnalysisQueue } from './audioLibrary.js';
import { DeckController } from './deck.js';
import { $, toast, status, Vu } from './ui.js';
import { StreamDeckLink } from './streamDeckLink.js';

const api = window.mpac;

// ============================================================ app state
const app = {
  show: M.createShow(),
  filePath: null,
  dirty: false,
  focused: 'A',
  outputs: [], // audio output devices
  muted: false,
  lastSentState: '',
};
const library = new AudioLibrary();
const analysis = new AnalysisQueue(library, onAnalysisError);
const decks = {}; // letter → DeckController
const otherLetter = (l) => (l === 'A' ? 'B' : 'A');
const settings = () => app.show.settings;

let autosaveTimer = null;
function markDirty() {
  app.dirty = true;
  pushAppState();
  clearTimeout(autosaveTimer);
  autosaveTimer = setTimeout(() => {
    api.writeAutosave({ ...M.showToJSON(app.show), __filePath: app.filePath, __autosavedAt: new Date().toISOString() });
  }, 1200);
}

function pushAppState() {
  const playing = Object.values(decks).some((d) => d.engine.state === 'playing');
  const title = `${app.show.name}${app.dirty ? ' •' : ''} — MPAudioCue`;
  const key = `${title}|${playing}|${app.dirty}`;
  if (key === app.lastSentState) return;
  app.lastSentState = key;
  document.title = title;
  if (document.activeElement !== $('#showName')) $('#showName').textContent = app.show.name;
  api.setAppState({ title, dirty: app.dirty, playing });
}

function focusDeck(letter) {
  app.focused = letter;
  for (const d of Object.values(decks)) d.root.classList.toggle('focused', d.letter === letter);
}

function syncDuration(cue, duration) {
  if (cue.duration && Math.abs(cue.duration - duration) < 0.01) return;
  cue.duration = duration;
  M.normalizeTrim(cue);
}

function updatePins() {
  const pins = [];
  for (const d of Object.values(decks)) {
    if (d.selected) pins.push(d.selected.path);
    if (d.engine.cue) pins.push(d.engine.cue.path);
  }
  library.setPinned(pins);
}

// The shell object gives each deck access to app-level services.
const shell = {
  app, library, analysis, markDirty, pushAppState, focusDeck, syncDuration, updatePins,
  showGroupsDialog: () => showGroupsDialog(),
  showMirrorDialog: (deck) => showMirrorDialog(deck),
};

// Analysis results (from decoding or the waveform cache) update every cue using that file.
function onAnalysisError(path, err) {
  if (!err) return;
  for (const d of Object.values(decks)) for (const cue of d.model.cues) if (cue.path === path) d.markLoadError(cue, err);
  toast(`Could not analyse ${M.titleFromPath(path)}: ${err.message}`, 'error', 7000);
}
library.onInfo((path, info) => {
  for (const d of Object.values(decks)) {
    for (const cue of d.model.cues) {
      if (cue.path !== path) continue;
      cue.loadError = undefined;
      syncDuration(cue, info.duration);
      d.updateRow(cue);
      if (cue.id === d.selectedId) d.refreshCueEditor();
    }
  }
});

// ============================================================ master
function applyMaster() {
  const g = app.muted ? 0 : M.faderToGain(settings().masterVolume ?? 0.8);
  for (const d of Object.values(decks)) d.engine.setMaster(g);
  $('#masterFader').value = settings().masterVolume ?? 0.8;
  if (document.activeElement !== $('#masterDb')) $('#masterDb').value = M.gainToDbString(M.faderToGain(settings().masterVolume ?? 0.8)).replace(' dB', '');
  $('#btnMute').classList.toggle('on', app.muted);
  $('#btnMute').textContent = app.muted ? 'Unmute' : 'Mute';
  document.body.classList.toggle('muted', app.muted);
}

/** dB → fader position (inverse of M.faderToGain), found numerically. */
function dbToFader(db) {
  if (!Number.isFinite(db)) return 0;
  let lo = 0, hi = 1;
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2;
    const g = M.faderToGain(mid);
    if (g <= 0 || 20 * Math.log10(g) < db) lo = mid; else hi = mid;
  }
  return Math.round(((lo + hi) / 2) * 1000) / 1000;
}

function toggleMute(force) {
  app.muted = typeof force === 'boolean' ? force : !app.muted;
  applyMaster();
  status(app.muted ? 'MASTER MUTED' : 'Master unmuted');
}

// ============================================================ global transport
function stopAll() {
  for (const d of Object.values(decks)) d.stop();
  status('All decks stopped');
}

async function crossfade(fromLetter) {
  let from = fromLetter;
  if (!from) {
    const a = decks.A.engine.state === 'playing', b = decks.B.engine.state === 'playing';
    if (a && !b) from = 'A';
    else if (b && !a) from = 'B';
    else if (a && b) from = app.focused;
    else { toast('Nothing is playing — start a deck first, or press Play.', 'warn'); return { ok: false, error: 'Nothing playing' }; }
  }
  const src = decks[from], dst = decks[otherLetter(from)];
  const sec = settings().crossfadeSec;
  if (!dst.selected) { toast(`Deck ${dst.letter} has no cue selected to crossfade into.`, 'warn'); return { ok: false, error: 'No cue selected' }; }
  const started = await dst.play({ fadeIn: sec });
  if (!started) return { ok: false, error: 'Could not start target cue' };
  src.fadeOut(sec);
  status(`Crossfade ${from} → ${dst.letter} (${sec}s)`);
  return { ok: true };
}

// ============================================================ show files
function confirmDiscard() {
  if (!app.dirty) return true;
  return window.confirm('The current show has unsaved changes. Discard them?');
}

function loadShowJson(json, filePath, { dirty = false, info = {} } = {}) {
  const show = M.showFromJSON(json);
  const missing = new Set();
  for (const d of json.decks || []) for (const c of d.cues || []) if (c.missing) missing.add(c.id);
  for (const d of show.decks) for (const c of d.cues) if (missing.has(c.id)) c.missing = true;
  stopAll();
  app.show = show;
  app.filePath = filePath;
  app.dirty = dirty;
  app.lastSentState = '';
  applySettingsToUi();
  for (const d of Object.values(decks)) d.onShowLoaded();
  analysis.add(show.decks.flatMap((d) => d.cues.filter((c) => !c.missing).map((c) => c.path)));
  for (const d of Object.values(decks)) d.restoreOutput();
  pushAppState();
  if (dirty) markDirty();
  if (missing.size) reportMissing(info);
}

/** Tells the user what couldn't be found and offers the quickest fix first. Relinking is the last resort. */
function reportMissing(info = {}) {
  const missing = app.show.decks.flatMap((d) => d.cues.filter((c) => c.missing));
  if (!missing.length) return;
  const n = missing.length;
  const actions = [];
  if (info.needsAccess) {
    actions.push({ label: 'Allow access', run: allowAccess });
    toast(`${n} song${n > 1 ? 's' : ''} need your OK: the browser asks again before reading your music folders. Click “Allow access” (choose “Allow on every visit” to skip this next time).`, 'warn', 30000, actions);
    return;
  }
  if (info.offline && info.offline.length) {
    for (const sh of info.offline.slice(0, 2)) actions.push({ label: `Connect to ${sh.replace(/^smb:\/\//, '').replace(/%20/g, ' ')}`, run: () => connectShare(sh) });
    actions.push({ label: 'Check again', run: recheckMissing });
    actions.push({ label: 'Search a folder…', run: findMissing });
    toast(`${n} song${n > 1 ? 's are' : ' is'} on a network location that isn't connected. Connect to it, then click “Check again”.`, 'error', 30000, actions);
    return;
  }
  toast(`${n} song${n > 1 ? 's were' : ' was'} not found at ${n > 1 ? 'their' : 'its'} saved location or nearby. If a drive or network share isn't connected, connect it and click “Check again”; otherwise search the folder that has ${n > 1 ? 'them' : 'it'}.`, 'error', 30000,
    [{ label: 'Check again', run: recheckMissing }, { label: 'Search a folder…', run: findMissing }]);
}

/** Looks for missing songs again (after a drive / share was connected or access was allowed). */
async function recheckMissing() {
  const missing = app.show.decks.flatMap((d) => d.cues.filter((c) => c.missing).map((c) => ({ c, d })));
  if (!missing.length) { toast('All songs are found.'); return; }
  const json = { decks: app.show.decks.map((d) => ({ letter: d.letter, cues: d.cues.filter((c) => c.missing).map((c) => ({ id: c.id, path: c.path, relativePath: c.relativePath, source: c.source })) })) };
  const r = await api.recheck(json, app.filePath);
  let fixed = 0;
  const byId = new Map();
  for (const d of r.json.decks) for (const c of d.cues) byId.set(c.id, c);
  for (const { c } of missing) {
    const n = byId.get(c.id);
    if (n && !n.missing) { c.path = n.path; c.missing = false; fixed++; }
  }
  for (const d of Object.values(decks)) { d.renderList(); d.refreshCueEditor(); }
  analysis.add(missing.filter(({ c }) => !c.missing).map(({ c }) => c.path));
  if (fixed === missing.length) toast(`Found all ${fixed} song${fixed > 1 ? 's' : ''}.`, 'info', 5000);
  else reportMissing(r);
}

async function allowAccess() {
  await api.grantAccess?.();
  // Songs remembered one by one (not in a music folder): ask for each, from this same click.
  const missing = app.show.decks.flatMap((d) => d.cues.filter((c) => c.missing));
  for (const c of missing.slice(0, 50)) {
    if (!(await api.grantFile?.(c.path, c.source))) break;
  }
  await recheckMissing();
}

async function connectShare(share) {
  if (!api.connectShare) return;
  await api.connectShare(share);
  toast('Connecting… When the share is open, click “Check again”.', 'info', 20000, [{ label: 'Check again', run: recheckMissing }]);
}

async function manageMusicFolders() {
  const dlg = $('#musicDlg');
  const list = $('#musicList');
  const draw = (folders) => {
    list.textContent = '';
    if (folders == null) { list.innerHTML = '<li class="muted">This browser can\'t remember folders. Use Chrome or Edge, or the desktop app.</li>'; $('#musicAdd').disabled = true; return; }
    if (!folders.length) list.innerHTML = '<li class="muted">No music folders yet.</li>';
    for (const f of folders) {
      const li = document.createElement('li');
      const name = typeof f === 'string' ? f : f.name;
      const t = document.createElement('span'); t.textContent = name; t.title = name;
      const b = document.createElement('button'); b.textContent = 'Remove';
      b.onclick = async () => draw(await api.removeMusicFolder(typeof f === 'string' ? f : f.id));
      li.append(t, b); list.appendChild(li);
    }
  };
  draw(await api.musicFolders());
  $('#musicAdd').onclick = async () => { const r = await api.addMusicFolder(); if (r) draw(r); };
  $('#musicClose').onclick = () => dlg.close();
  dlg.showModal();
}

async function newShow() {
  if (!confirmDiscard()) return;
  loadShowJson(M.showToJSON(M.createShow()), null);
  api.clearAutosave();
  status('New show');
}

async function openShow(givenPath) {
  if (!confirmDiscard()) return;
  try {
    const res = await api.openShow(givenPath);
    if (!res) return;
    if (res.imported) {
      loadShowJson(res.json, null, { dirty: true, info: res });
      toast(`Imported “${res.sourcePath.split(/[\\/]/).pop()}” from MP Audio Cue Standard into deck A. Save it as an MPAudioCue show to keep it.`, 'info', 10000);
    } else {
      loadShowJson(res.json, res.filePath, { info: res });
    }
    status(`Opened ${res.filePath || res.sourcePath}`);
  } catch (err) {
    toast(`Could not open show: ${err.message}`, 'error', 8000);
  }
}

async function saveShow(saveAs = false) {
  try {
    const res = await api.saveShow(M.showToJSON(app.show), app.filePath, saveAs);
    if (!res) return false;
    app.filePath = res.filePath;
    app.dirty = false;
    clearTimeout(autosaveTimer);
    pushAppState();
    status(`Saved ${res.filePath}`);
    return true;
  } catch (err) {
    toast(`Save FAILED: ${err.message}`, 'error', 10000);
    return false;
  }
}

async function collectShow() {
  try {
    const res = await api.collectShow(M.showToJSON(app.show), app.show.name);
    if (!res) return;
    const byId = new Map();
    for (const d of res.json.decks) for (const c of d.cues) byId.set(c.id, c);
    for (const d of app.show.decks) for (const c of d.cues) {
      const n = byId.get(c.id);
      if (n && n.path !== c.path) { c.path = n.path; c.missing = !!n.missing; }
    }
    app.filePath = res.filePath;
    app.dirty = false;
    pushAppState();
    for (const d of Object.values(decks)) d.renderList();
    if (res.errors.length) toast(`Some files could not be copied:\n${res.errors.join('\n')}`, 'error', 15000);
    else toast(`Portable show saved to ${res.filePath}. Copy that whole folder to move the show.`, 'info', 8000);
  } catch (err) {
    toast(`Portable save failed: ${err.message}`, 'error', 10000);
  }
}

async function findMissing() {
  const missing = app.show.decks.flatMap((d) => d.cues.filter((c) => c.missing));
  if (!missing.length) { toast('No missing audio.'); return; }
  const base = (p) => p.split(/[\\/]/).pop();
  const found = await api.findMissing([...new Set(missing.map((c) => base(c.path)))]);
  if (!found) return;
  let fixed = 0;
  for (const c of missing) {
    const p = found[base(c.path).toLowerCase()];
    if (p) { c.path = p; c.missing = false; fixed++; }
  }
  for (const d of Object.values(decks)) { d.renderList(); d.refreshCueEditor(); }
  analysis.add(missing.filter((c) => !c.missing).map((c) => c.path));
  if (fixed) markDirty();
  toast(`Relinked ${fixed} of ${missing.length} missing file${missing.length > 1 ? 's' : ''}.`, fixed === missing.length ? 'info' : 'warn', 8000);
}

function applySettingsToUi() {
  const s = settings();
  $('#jumpStep').value = s.jumpStep;
  $('#fadeSec').value = s.fadeOutSec;
  $('#xfadeSec').value = s.crossfadeSec;
  $('#autoAdvance').checked = s.autoAdvance !== false;
  $('#showName').textContent = app.show.name;
  applyMaster();
}

// ============================================================ dialogs
function showGroupsDialog() {
  const dlg = $('#groupsDialog');
  const table = $('.groups-table', dlg);
  table.textContent = '';
  const head = document.createElement('tr');
  head.innerHTML = '<th></th><th align="left">Name</th><th>Lock A</th><th>Lock B</th>';
  table.appendChild(head);
  for (const g of M.GROUPS) {
    const tr = document.createElement('tr');
    const sw = document.createElement('td');
    const s = document.createElement('span'); s.className = 'sw'; s.style.background = g.code; sw.appendChild(s);
    const nameTd = document.createElement('td');
    const input = document.createElement('input'); input.type = 'text'; input.value = M.groupName(app.show, g.code); input.dataset.code = g.code; input.maxLength = 60;
    nameTd.appendChild(input);
    tr.append(sw, nameTd);
    for (const L of M.DECK_LETTERS) {
      const td = document.createElement('td'); td.align = 'center';
      const cb = document.createElement('input'); cb.type = 'checkbox'; cb.dataset.code = g.code; cb.dataset.deck = L;
      cb.checked = M.isGroupLocked(decks[L].model, g.code);
      td.appendChild(cb); tr.appendChild(td);
    }
    table.appendChild(tr);
  }
  dlg.onclose = () => {
    if (dlg.returnValue !== 'ok') return;
    for (const input of table.querySelectorAll('input[type=text]')) {
      const v = input.value.trim();
      app.show.groupNames[input.dataset.code] = v || M.GROUPS.find((g) => g.code === input.dataset.code).name;
    }
    for (const cb of table.querySelectorAll('input[type=checkbox]')) M.setLocked(decks[cb.dataset.deck].model, cb.dataset.code, cb.checked);
    for (const d of Object.values(decks)) { d.renderList(); d.refreshCueEditor(); }
    markDirty();
  };
  dlg.returnValue = '';
  dlg.showModal();
}

function showMirrorDialog(deck) {
  const dlg = $('#mirrorDialog');
  $('.md-letter', dlg).textContent = deck.letter;
  const list = $('.mirror-list', dlg);
  list.textContent = '';
  const current = new Set(deck.model.mirrors.map((m) => m.deviceId));
  const candidates = app.outputs.filter((o) => o.deviceId !== deck.engine.deviceId);
  if (!candidates.length) list.textContent = 'No other outputs found. Connect another device (USB, HDMI, Dante adapter, headphones) and try again.';
  for (const o of candidates) {
    const label = document.createElement('label');
    const cb = document.createElement('input'); cb.type = 'checkbox'; cb.value = o.deviceId; cb.checked = current.has(o.deviceId);
    label.append(cb, document.createTextNode(o.label));
    list.appendChild(label);
  }
  dlg.onclose = async () => {
    if (dlg.returnValue !== 'ok') return;
    deck.model.mirrors = [...list.querySelectorAll('input:checked')].map((cb) => ({ deviceId: cb.value, label: app.outputs.find((o) => o.deviceId === cb.value)?.label || cb.value }));
    await deck.applyMirrors();
    markDirty();
    status(deck.model.mirrors.length ? `Deck ${deck.letter} mirrored to ${deck.model.mirrors.map((m) => m.label).join(', ')}` : `Deck ${deck.letter} mirroring off`);
  };
  dlg.returnValue = '';
  dlg.showModal();
}

// ============================================================ output devices
async function refreshOutputs() {
  let devices = [];
  try {
    devices = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audiooutput');
  } catch (err) {
    api.log(`enumerateDevices failed: ${err.message}`);
  }
  const list = [];
  const seen = new Set();
  for (const d of devices) {
    if (seen.has(d.deviceId) || d.deviceId === 'communications') continue;
    seen.add(d.deviceId);
    let label = d.label || (d.deviceId === 'default' ? 'System Default' : `Output ${list.length + 1}`);
    if (d.deviceId === 'default' && !/default/i.test(label)) label = `System Default (${label})`;
    list.push({ deviceId: d.deviceId, label });
  }
  if (!list.some((d) => d.deviceId === 'default')) list.unshift({ deviceId: 'default', label: 'System Default' });
  const before = app.outputs.map((d) => d.deviceId).join('|');
  app.outputs = list;
  return before !== list.map((d) => d.deviceId).join('|');
}

// ============================================================ keyboard
function onKey(e) {
  const t = e.target;
  if (document.querySelector('dialog[open]')) return;
  if (!$('#ctxMenu').hidden) return;
  if (t && (t.tagName === 'INPUT' || t.tagName === 'SELECT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) {
    if (e.key === 'Escape') t.blur();
    return;
  }
  if (e.metaKey || e.ctrlKey) return; // leave to the menu
  const d = decks[app.focused];
  const step = settings().jumpStep;
  const k = e.key;
  const kl = k.toLowerCase();
  let handled = true;
  switch (true) {
    case k === ' ': if (!e.repeat) d.togglePlay(); break;
    case k === 'Enter': if (!e.repeat) d.play({ fromIn: true }); break;
    case k === 'Escape' && e.shiftKey: stopAll(); break;
    case k === 'Escape' || (kl === 's' && !e.shiftKey): d.stop(); break;
    case k === 'ArrowLeft': d.jump(-(e.altKey ? 0.1 : e.shiftKey ? step * 5 : step)); break;
    case k === 'ArrowRight': d.jump(e.altKey ? 0.1 : e.shiftKey ? step * 5 : step); break;
    case k === 'ArrowUp': d.selectRelative(-1); break;
    case k === 'ArrowDown': d.selectRelative(1); break;
    case k === 'Home': d.seek(d.selected?.inPoint ?? 0); break;
    case k === 'Tab': focusDeck(otherLetter(app.focused)); break;
    case kl === 'i': e.shiftKey ? d.clearIn() : d.setIn(d.displayPosition(), false); break;
    case kl === 'o': e.shiftKey ? d.clearOut() : d.setOut(d.displayPosition(), false); break;
    case kl === 'l': d.toggleLoop(); break;
    case kl === 'f': if (!e.repeat) d.fadeOut(); break;
    case kl === 'x': if (!e.repeat) crossfade(app.focused); break;
    case kl === 'm': if (!e.repeat) toggleMute(); break;
    case k === 'Delete' || k === 'Backspace': d.removeSelected(); break;
    default: handled = false;
  }
  if (handled) e.preventDefault();
}

// ============================================================ remote control
async function handleRemote(cmd) {
  const label = (d, c) => (c ? `${d.letter}${c.number}` : null);
  switch (cmd.type) {
    case 'status':
      return {
        ok: true,
        show: app.show.name,
        muted: app.muted,
        decks: Object.values(decks).map((d) => {
          const c = d.engine.cue;
          const pos = c ? d.engine.position() : 0;
          return {
            deck: d.letter, state: d.engine.state, cue: label(d, c), title: c?.title ?? null,
            elapsed: c ? +(pos - c.inPoint).toFixed(2) : 0,
            remaining: c && Number.isFinite(M.effectiveOut(c)) ? +(M.effectiveOut(c) - pos).toFixed(2) : null,
            selected: label(d, d.selected), volume: Math.round(d.model.volume * 100), autoFollow: !!d.model.autoFollow,
          };
        }),
      };
    case 'stopAll': stopAll(); return { ok: true };
    case 'crossfade':
      if (Number.isFinite(cmd.sec)) settings().crossfadeSec = cmd.sec;
      return crossfade(cmd.from);
    case 'cue': {
      const d = decks[cmd.deck];
      const cue = M.findCueByNumber(d.model, cmd.cue);
      if (!cue) return { ok: false, error: `No cue ${cmd.deck}${cmd.cue}` };
      if (cmd.action === 'stop') { if (d.engine.cue?.id === cue.id) d.stop(); return { ok: true }; }
      if (cmd.action === 'toggle') {
        // Press once: play from IN. Press again while it plays: pause. Again: resume.
        if (d.engine.cue?.id === cue.id && d.engine.state === 'playing') { d.pause(); return { ok: true, state: 'paused' }; }
        if (d.engine.cue?.id === cue.id && d.engine.state === 'paused') { d.select(cue.id, { scroll: false }); return { ok: await d.play(), state: 'playing' }; }
        d.select(cue.id);
        return { ok: await d.play({ fromIn: true }), state: 'playing' };
      }
      d.select(cue.id);
      if (cmd.action === 'play') return { ok: await d.play({ fromIn: true }) };
      return { ok: true };
    }
    case 'deck': {
      const d = decks[cmd.deck];
      switch (cmd.action) {
        case 'play': return { ok: d.engine.state === 'playing' ? true : await d.play() };
        case 'go': return { ok: await d.play({ fromIn: true }) };
        case 'pause': d.pause(); return { ok: true };
        case 'toggle': d.togglePlay(); return { ok: true };
        case 'stop': d.stop(); return { ok: true };
        case 'fadeout': d.fadeOut(Number.isFinite(cmd.sec) ? cmd.sec : undefined); return { ok: true };
        case 'next': d.selectRelative(1); return { ok: true, selected: label(d, d.selected) };
        case 'prev': d.selectRelative(-1); return { ok: true, selected: label(d, d.selected) };
        case 'loop': d.toggleLoop(); return { ok: true, loop: !!d.selected?.loop };
        case 'volume':
          d.model.volume = cmd.value / 100;
          d.el.fader.value = d.model.volume;
          d.applyVolume();
          markDirty();
          return { ok: true };
        default: return { ok: false, error: 'Unknown action' };
      }
    }
    case 'mute': toggleMute(cmd.on); return { ok: true, muted: app.muted };
    case 'master':
      settings().masterVolume = Math.max(0, Math.min(1, cmd.value / 100));
      applyMaster(); markDirty();
      return { ok: true };
    default: return { ok: false, error: 'Unknown command' };
  }
}

// ============================================================ Stream Deck plugin link
const r1 = (v) => Math.round(v * 10) / 10;
function linkStatus() {
  return {
    show: app.show.name,
    muted: app.muted,
    master: Math.round((settings().masterVolume ?? 0.8) * 100),
    xfade: settings().crossfadeSec,
    decks: Object.values(decks).map((d) => {
      const e = d.engine;
      const c = e.cue && (e.state === 'playing' || e.state === 'paused') ? e.cue : null;
      const pos = c ? e.position() : 0;
      const out = c ? M.effectiveOut(c) : 0;
      const sel = d.selected;
      return {
        deck: d.letter,
        state: e.fading ? 'fading' : e.state,
        cue: c ? c.number : null,
        title: c ? c.title : null,
        elapsed: c ? r1(pos - c.inPoint) : 0,
        remaining: c && Number.isFinite(out) ? r1(Math.max(0, out - pos)) : null,
        loop: !!c?.loop,
        selected: sel ? sel.number : null,
        selectedTitle: sel ? sel.title : null,
        volume: Math.round(d.model.volume * 100),
        autoFollow: !!d.model.autoFollow,
      };
    }),
  };
}
function linkCues() {
  const out = {};
  for (const d of Object.values(decks)) {
    out[d.letter] = d.model.cues.slice(0, 500).map((c) => ({ n: c.number, t: c.title, m: c.missing ? 1 : 0 }));
  }
  return out;
}

let sdLink = null;
const SD_KEY = 'mpac-streamdeck';
function streamDeckWanted() {
  try {
    const v = localStorage.getItem(SD_KEY);
    return v == null ? !api.isWeb : v === '1'; // desktop: on by default; browser: you switch it on (Chrome asks once)
  } catch { return !api.isWeb; }
}
function setStreamDeck(on) {
  try { localStorage.setItem(SD_KEY, on ? '1' : '0'); } catch { /* ignore */ }
  if (on) sdLink.enable(); else sdLink.disable();
}
function paintStreamDeckChip(state) {
  const chip = $('#sdChip');
  if (!chip) return;
  const text = { off: 'Stream Deck: off', connecting: 'Stream Deck…', waiting: 'Stream Deck: no plugin', connected: 'Stream Deck ✓' }[state] || state;
  chip.textContent = `🎛 ${text}`;
  chip.className = `sd-chip ${state}`;
  chip.title = {
    off: 'Stream Deck control is off — click to set up',
    connecting: 'Connecting to the MPAudioCue Stream Deck plugin…',
    waiting: 'Waiting for the MPAudioCue Stream Deck plugin (is the Stream Deck app running with the plugin installed?) — click for help',
    connected: 'Stream Deck plugin connected — your keys control this app',
  }[state];
  const st = $('#sdState');
  if (st) st.textContent = text;
}
function showStreamDeckDialog() {
  const dlg = $('#sdDialog');
  $('#sdEnabled').checked = sdLink.enabled;
  paintStreamDeckChip(sdLink.state);
  dlg.showModal();
}

async function refreshRemoteDot() {
  const s = await api.remoteStatus();
  const dot = $('#remoteDot');
  dot.className = `remote-dot ${s.running ? 'on' : s.enabled ? 'err' : ''}`;
  dot.title = s.running ? `Remote control on http://127.0.0.1:${s.port}` : s.enabled ? `Remote control failed: ${s.error}` : 'Remote control off';
  return s;
}

async function showRemoteDialog() {
  const s = await refreshRemoteDot();
  $('#remoteEnabled').checked = s.enabled;
  $('#remotePort').value = s.port;
  $('#remoteState').textContent = s.running ? 'Running' : s.enabled ? `Error: ${s.error}` : 'Off';
  const base = `http://127.0.0.1:${s.port}/api`;
  const rows = [
    ['/deck/A/cue/3/play', 'Play cue A3 from its IN point'],
    ['/deck/A/cue/3/select', 'Select (arm) cue A3'],
    ['/deck/A/go', 'Play deck A\'s selected cue from IN'],
    ['/deck/A/toggle', 'Play / pause deck A'],
    ['/deck/A/stop', 'Stop deck A'],
    ['/deck/A/fadeout?sec=3', 'Fade out deck A'],
    ['/deck/A/next  ·  /deck/A/prev', 'Select next / previous cue'],
    ['/deck/A/volume?value=80', 'Set deck A fader (0–100)'],
    ['/crossfade?from=A&sec=3', 'Crossfade A → B'],
    ['/master?value=80  ·  /mute  ·  /mute?on=0', 'Master fader / mute toggle / unmute'],
    ['/stopall', 'Stop everything'],
    ['/status', 'JSON status of both decks'],
  ];
  const table = $('#remoteRoutes');
  table.textContent = '';
  for (const [p, desc] of rows) {
    const tr = document.createElement('tr');
    const a = document.createElement('td'); const code = document.createElement('code'); code.textContent = base + p; a.appendChild(code);
    const b = document.createElement('td'); b.textContent = desc;
    tr.append(a, b); table.appendChild(tr);
  }
  $('#remoteDialog').showModal();
}

// ============================================================ boot
function buildDecks() {
  const tpl = $('#deckTemplate');
  for (const letter of M.DECK_LETTERS) {
    const root = tpl.content.firstElementChild.cloneNode(true);
    $('#decks').appendChild(root);
    decks[letter] = new DeckController(letter, root, shell);
  }
}

function bindTopBar() {
  $('#btnOpen').onclick = () => openShow();
  $('#btnSave').onclick = () => saveShow(false);
  $('#btnStopAll').onclick = stopAll;
  $('#btnXfade').onclick = () => crossfade();
  $('#remoteDot').onclick = showRemoteDialog;
  $('#btnMute').onclick = () => toggleMute();
  const mf = $('#masterFader');
  mf.addEventListener('input', () => { settings().masterVolume = Number(mf.value); applyMaster(); markDirty(); });
  mf.addEventListener('dblclick', () => { settings().masterVolume = 0.8; applyMaster(); markDirty(); });
  const mdb = $('#masterDb');
  const applyDb = () => {
    const txt = mdb.value.trim().toLowerCase().replace('db', '').trim();
    if (['-inf', '-∞', 'inf', '-infinity'].includes(txt)) settings().masterVolume = 0;
    else if (Number.isFinite(Number(txt)) && txt !== '') settings().masterVolume = dbToFader(Math.min(6, Number(txt)));
    mdb.blur();
    applyMaster(); markDirty();
  };
  mdb.addEventListener('change', applyDb);
  mdb.addEventListener('keydown', (e) => { if (e.key === 'Enter') applyDb(); if (e.key === 'Escape') { mdb.blur(); applyMaster(); } });

  const num = (id, key, lo, hi) => $(id).addEventListener('change', () => {
    const v = Number($(id).value);
    if (Number.isFinite(v)) { settings()[key] = Math.max(lo, Math.min(hi, v)); markDirty(); }
    $(id).value = settings()[key];
  });
  num('#jumpStep', 'jumpStep', 0.1, 60);
  num('#fadeSec', 'fadeOutSec', 0, 60);
  num('#xfadeSec', 'crossfadeSec', 0, 60);
  $('#autoAdvance').addEventListener('change', () => { settings().autoAdvance = $('#autoAdvance').checked; markDirty(); });

  const name = $('#showName');
  name.addEventListener('click', () => {
    name.contentEditable = 'true';
    name.focus();
    document.getSelection().selectAllChildren(name);
  });
  name.addEventListener('blur', () => {
    name.contentEditable = 'false';
    const v = name.textContent.trim();
    if (v && v !== app.show.name) { app.show.name = v; markDirty(); }
    name.textContent = app.show.name;
  });
  name.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === 'Escape') { e.preventDefault(); name.blur(); } });

  // ⚙ Settings drop-down closes when you click elsewhere
  document.addEventListener('pointerdown', (e) => {
    const pop = $('#settingsPop');
    if (pop?.open && !pop.contains(e.target)) pop.open = false;
  });

  $('#remoteApply').onclick = async () => {
    await api.configureRemote({ enabled: $('#remoteEnabled').checked, port: Number($('#remotePort').value) });
    showRemoteDialog();
  };
}

async function boot() {
  if (api.platform === 'darwin') document.body.classList.add('mac');
  buildDecks();
  bindTopBar();
  focusDeck('A');
  for (const d of Object.values(decks)) { d.applyVolume(); d.renderList(); d.afterSelect(); }
  applySettingsToUi();
  const masterVu = new Vu($('#masterVu'));

  document.addEventListener('dragover', (e) => e.preventDefault());
  document.addEventListener('drop', (e) => e.preventDefault());
  document.addEventListener('keydown', onKey);
  window.addEventListener('error', (e) => { api.log(`error: ${e.message} @ ${e.filename}:${e.lineno}`); toast(`Internal error: ${e.message}`, 'error'); });
  window.addEventListener('unhandledrejection', (e) => { api.log(`unhandled: ${e.reason?.stack || e.reason}`); });

  api.onMenu(async (action) => {
    switch (action) {
      case 'new': return newShow();
      case 'open': return openShow();
      case 'save': return saveShow(false);
      case 'saveAs': return saveShow(true);
      case 'collect': return collectShow();
      case 'addA': return decks.A.addFromDialog();
      case 'addB': return decks.B.addFromDialog();
      case 'findMissing': return findMissing();
      case 'musicFolders': return manageMusicFolders();
      case 'groups': return showGroupsDialog();
      case 'help': return $('#helpDialog').showModal();
      case 'remoteInfo': return showRemoteDialog();
      case 'streamdeck': return showStreamDeckDialog();
      case 'saveAndQuit': if (await saveShow(false)) api.quitNow(); return undefined;
      default: return undefined;
    }
  });
  api.onOpenPath((p) => openShow(p));
  api.onRemoteCommand(async (id, cmd) => {
    let result;
    try { result = await handleRemote(cmd); } catch (err) { result = { ok: false, error: err.message }; }
    api.replyRemote(id, result);
  });

  sdLink = new StreamDeckLink({
    kind: api.isWeb ? 'web' : 'desktop', version: '0.6',
    status: linkStatus, cues: linkCues, handle: handleRemote,
    onState: paintStreamDeckChip,
  });
  $('#sdChip').onclick = showStreamDeckDialog;
  $('#sdEnabled').addEventListener('change', () => setStreamDeck($('#sdEnabled').checked));
  if (streamDeckWanted()) sdLink.enable(); else paintStreamDeckChip('off');

  await refreshOutputs();
  for (const d of Object.values(decks)) d.populateOutputs();
  // Browser version: device names appear after the user allows access (see web/webapi.js).
  window.addEventListener('mpac-devices', async () => {
    await refreshOutputs();
    for (const d of Object.values(decks)) await d.restoreOutput();
    status(`${app.outputs.length} audio output${app.outputs.length === 1 ? '' : 's'} available`);
  });
  if (api.isWeb) document.body.classList.add('web');
  navigator.mediaDevices?.addEventListener?.('devicechange', async () => {
    const changed = await refreshOutputs();
    if (!changed) return;
    for (const d of Object.values(decks)) {
      const ok = app.outputs.some((o) => o.deviceId === d.model.output.deviceId || o.label === d.model.output.label);
      if (!ok) toast(`Deck ${d.letter}: output “${d.model.output.label}” was disconnected!`, 'error', 15000);
      await d.restoreOutput();
    }
  });
  refreshRemoteDot();

  const frame = () => {
    const master = [0, 0];
    for (const d of Object.values(decks)) {
      try {
        d.tick();
        master[0] = Math.max(master[0], d.levels?.[0] || 0);
        master[1] = Math.max(master[1], d.levels?.[1] || 0);
      } catch (err) { api.log(`tick error: ${err.stack || err}`); }
    }
    masterVu.update(master);
    pushAppState();
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);

  const pending = await api.takePendingOpen();
  const autosave = await api.readAutosave();
  if (autosave && window.confirm(`MPAudioCue found unsaved work from ${autosave.__autosavedAt ? new Date(autosave.__autosavedAt).toLocaleString() : 'a previous session'} (“${autosave.name}”). Restore it?`)) {
    loadShowJson(autosave, autosave.__filePath || null, { dirty: true });
    toast('Unsaved show restored. Save it to keep it.', 'warn', 8000);
  } else {
    if (autosave) api.clearAutosave();
    if (pending) await openShow(pending);
  }
  status('Ready');
}

boot().catch((err) => {
  api.log(`boot failed: ${err.stack || err}`);
  document.body.textContent = `MPAudioCue failed to start: ${err.message}`;
});

// Used by the browser version's library screen (web/libraryPanel.js) and by automated tests.
window.__mpac = { app, decks, library, M, crossfade, stopAll, handleRemote, loadShowJson, toggleMute, streamDeck: () => sdLink, setStreamDeck, linkStatus };
