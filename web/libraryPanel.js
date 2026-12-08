// Shared Song Library screen (browser version).
// Tabs: All Songs · My Songs · Song Groups · People & Teams (admins).
import * as L from '../shared/library.js';
import { GROUPS, NO_GROUP, formatTime } from '../shared/model.js';
import { LocalBackend, OneDriveBackend, GoogleDriveBackend, probeDuration, TABLES } from './libraryBackends.js';
import { CONNECTIONS, currentConnection, setCurrentConnection, connectionSettings, saveConnectionSettings, isConfigured, libPath } from './connection.js';
const ROW_H = 34;
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const h = (tag, attrs = {}, ...kids) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (v === true) el.setAttribute(k, '');
    else if (v !== false && v != null) el.setAttribute(k, v);
  }
  for (const k of kids.flat()) if (k != null && k !== false) el.append(k instanceof Node ? k : document.createTextNode(String(k)));
  return el;
};
const fmtDate = (iso) => (iso ? new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '');
const fmtLen = (s) => (Number.isFinite(s) && s > 0 ? formatTime(s, false) : '—');
const colorName = (c) => GROUPS.find((g) => g.code === c)?.name || 'None';

// ---------------------------------------------------------------- state
const lib = {
  conn: 'local',
  notConfigured: false,
  backend: null,
  ready: null, // promise resolved when init finished
  me: null,
  songs: [],
  songsById: new Map(),
  users: [], teams: [], groups: [], assignments: [],
  tab: 'all',
  query: '', sort: 'title',
  selected: new Set(),
  lastClicked: null,
  groupId: null,
  person: null, // { type: 'user'|'team', id }
  busy: '',
  error: null,
  needsSetup: false,
  downloads: 0,
};
const isLocal = () => lib.conn === 'local';
// Local library: one person on one computer, so no people/teams/assignments (unless switched on for practice).
const localPeople = () => { try { return localStorage.getItem('mpac-local-people') === '1'; } catch { return false; } };
const isAdmin = () => !!lib.me && ((isLocal() && !localPeople()) || L.isAdmin(lib.users, lib.me.email));
const showPeople = () => isAdmin() && (!isLocal() || localPeople());
const data = () => ({ users: lib.users, teams: lib.teams, groups: lib.groups, assignments: lib.assignments });
const mpac = () => window.__mpac;
const toast = (msg, kind = 'info') => {
  const el = h('div', { class: `toast ${kind}` }, msg);
  document.getElementById('toasts').appendChild(el);
  setTimeout(() => el.remove(), kind === 'error' ? 9000 : 4500);
};

// ---------------------------------------------------------------- startup
function chooseBackend(conn) {
  if (conn === 'onedrive') return new OneDriveBackend(connectionSettings('onedrive'));
  if (conn === 'google') return new GoogleDriveBackend(connectionSettings('google'));
  return new LocalBackend();
}

async function start() {
  lib.conn = currentConnection();
  lib.notConfigured = !isConfigured(lib.conn);
  lib.backend = lib.notConfigured ? null : chooseBackend(lib.conn);
  window.dispatchEvent(new CustomEvent('mpac-connection', { detail: { conn: lib.conn } }));
  if (!lib.backend) return;
  try {
    const r = await lib.backend.init();
    if (r.signedIn) { lib.me = lib.backend.account; await reload(); }
  } catch (err) {
    lib.error = err.message;
  }
}

/** Loads people, teams, groups, assignments and the song list. */
async function reload() {
  lib.error = null;
  lib.needsSetup = false;
  try {
    setBusy('Loading library…');
    const [users, teams, groups, assignments] = await Promise.all(TABLES.map((t) => lib.backend.loadTable(t)));
    Object.assign(lib, { users, teams, groups, assignments });
    lib.songs = await lib.backend.loadSongs((n) => setBusy(`Loading songs… ${n.toLocaleString()}`));
    lib.songsById = new Map(lib.songs.map((s) => [String(s.id), s]));
  } catch (err) {
    lib.error = err.message;
    lib.needsSetup = !!err.needsSetup || /isn't set up|missing its/.test(err.message);
  } finally {
    setBusy('');
  }
}

function setBusy(msg) {
  lib.busy = msg;
  const el = document.querySelector('#lib .lib-busy');
  if (el) { el.textContent = msg; el.hidden = !msg; }
}

/** Switch Local / OneDrive / Google Drive. */
async function switchConnection(conn) {
  if (!CONNECTIONS[conn]) return;
  setCurrentConnection(conn);
  Object.assign(lib, { me: null, songs: [], songsById: new Map(), users: [], teams: [], groups: [], assignments: [], error: null, needsSetup: false, tab: 'all', person: null, groupId: null });
  lib.selected.clear();
  lib.ready = start().then(() => { updateButton(); render(); });
  await lib.ready;
  toast(`Connection: ${CONNECTIONS[conn].label}${lib.notConfigured ? ' (needs setup)' : ''}`);
  if (lib.notConfigured) connectionSettingsDialog(conn);
  else if (!lib.me) openPanel();
}

// The rest of the app reads library songs through this (cue paths look like "lib:<connection>:<id>/<file name>").
window.mpacLibrary = {
  switchConnection: (c) => switchConnection(c),
  current: () => lib.conn,
  account: () => lib.me,
  open: (tab) => openPanel(tab),
  settings: (c) => connectionSettingsDialog(c || lib.conn),
  async getAudio(id, conn) {
    await lib.ready;
    if (conn && conn !== lib.conn) throw new Error(`This song is in the ${CONNECTIONS[conn]?.label || conn} library. Switch Connection to ${CONNECTIONS[conn]?.label || conn} to play it.`);
    if (!lib.backend) throw new Error(`The ${CONNECTIONS[lib.conn].label} connection isn't set up (Connection → Connection settings…).`);
    if (!lib.me) throw new Error('Sign in to the Library (📚) to load this song.');
    const song = lib.songsById.get(String(id));
    lib.downloads++; updateButton();
    try { return await lib.backend.getAudio(id, song?.eTag); } finally { lib.downloads--; updateButton(); }
  },
};

// ---------------------------------------------------------------- top-bar button + panel shell
function updateButton() {
  const b = document.getElementById('libButton');
  if (b) b.textContent = lib.downloads ? `📚 Library ⬇${lib.downloads}` : '📚 Library';
}

function buildShell() {
  const bar = document.getElementById('topbar');
  const btn = h('button', { id: 'libButton', title: 'Shared song library', onclick: () => openPanel() }, '📚 Library');
  const anchor = document.getElementById('showName');
  bar.insertBefore(btn, anchor ? anchor.nextSibling : bar.firstChild);
  const panel = h('div', { id: 'lib', class: 'lib', hidden: true });
  document.body.appendChild(panel);
  panel.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !panel.querySelector('.lib-modal')) closePanel(); e.stopPropagation(); });
  // Drop files anywhere on the panel to upload
  panel.addEventListener('dragover', (e) => { if ([...e.dataTransfer.types].includes('Files') && lib.me) { e.preventDefault(); panel.classList.add('drop'); } });
  panel.addEventListener('dragleave', (e) => { if (!panel.contains(e.relatedTarget)) panel.classList.remove('drop'); });
  panel.addEventListener('drop', (e) => {
    panel.classList.remove('drop');
    if (!lib.me || !e.dataTransfer.files.length) return;
    e.preventDefault(); e.stopPropagation();
    upload([...e.dataTransfer.files]);
  });
}

async function openPanel(tab) {
  const panel = document.getElementById('lib');
  panel.hidden = false;
  if (tab) lib.tab = tab;
  render();
  await lib.ready;
  render();
}
function closePanel() { document.getElementById('lib').hidden = true; }

// ---------------------------------------------------------------- render
function render() {
  const panel = document.getElementById('lib');
  if (panel.hidden) return;
  panel.textContent = '';
  const c = CONNECTIONS[lib.conn];
  const modeLabel = `${c.icon} ${c.label}${isLocal() ? ' — this computer only' : ''}`;
  const tabs = [['all', `All Songs (${lib.songs.length.toLocaleString()})`]];
  if (!isLocal() || localPeople()) tabs.push(['mine', 'My Songs']);
  tabs.push(['groups', `Song Groups (${lib.groups.length})`]);
  if (showPeople()) tabs.push(['people', 'People & Teams']);
  const head = h('div', { class: 'lib-head' },
    h('div', { class: 'lib-title' }, 'Song Library'),
    h('button', { class: `lib-mode ${lib.conn}`, title: 'Change connection', onclick: (e) => connectionMenu(e.currentTarget) }, `${modeLabel} ▾`),
    lib.me ? h('div', { class: 'lib-tabs' }, tabs.map(([k, label]) => h('button', { class: lib.tab === k ? 'on' : '', onclick: () => { lib.tab = k; render(); } }, label))) : null,
    h('div', { class: 'spacer' }),
    lib.me && !isLocal() ? h('span', { class: 'lib-me' }, `${lib.me.name} · ${isAdmin() ? 'Admin' : 'Operator'}`) : null,
    lib.me ? h('button', { onclick: async () => { await reload(); render(); }, title: 'Reload from the library' }, '⟳ Refresh') : null,
    lib.me && !isLocal() ? h('button', { onclick: signOut }, 'Sign out') : null,
    h('button', { class: 'lib-close', onclick: closePanel, title: 'Close (Esc)' }, '✕'),
  );
  const busy = h('div', { class: 'lib-busy', hidden: !lib.busy }, lib.busy);
  panel.append(head, busy);
  const body = h('div', { class: 'lib-body' });
  panel.append(body);

  if (lib.notConfigured) { body.append(renderNotConfigured()); return; }
  if (!lib.backend) { body.append(h('p', {}, 'Starting…')); return; }
  if (!lib.me) { body.append(renderSignIn()); return; }
  if (lib.needsSetup) { body.append(renderSetup()); return; }
  if (lib.error) body.append(h('div', { class: 'lib-error' }, lib.error, ' ', h('button', { onclick: async () => { await reload(); render(); } }, 'Try again')));
  if (lib.tab === 'all') body.append(renderSongsTab(lib.songs, 'all'));
  else if (lib.tab === 'mine') body.append(renderMine());
  else if (lib.tab === 'groups') body.append(renderGroups());
  else if (lib.tab === 'people' && showPeople()) body.append(renderPeople());
}

function renderNotConfigured() {
  const c = CONNECTIONS[lib.conn];
  return h('div', { class: 'lib-card' },
    h('h2', {}, `${c.icon} ${c.label} isn't connected yet`),
    h('p', {}, c.desc),
    h('p', {}, lib.conn === 'onedrive'
      ? 'Your IT team registers MPAudioCue once (about 10 minutes, see LIBRARY-SETUP.md) and gives you two IDs.'
      : 'You create a free Google Cloud “web client” once (about 10 minutes, see LIBRARY-SETUP.md) and paste its Client ID.'),
    h('div', { class: 'lib-form' },
      h('button', { class: 'primary', onclick: () => connectionSettingsDialog(lib.conn) }, 'Enter connection details…'),
      h('button', { onclick: () => switchConnection('local') }, 'Use Local instead')));
}

function renderSignIn() {
  const c = CONNECTIONS[lib.conn];
  const google = lib.conn === 'google';
  return h('div', { class: 'lib-card' },
    h('h2', {}, `${c.icon} Sign in to ${c.label}`),
    h('p', {}, google ? 'Use the Google account that owns the library, or one it was shared with.' : 'Use your company Microsoft account to open the shared song library.'),
    lib.error ? h('div', { class: 'lib-error' }, lib.error) : null,
    h('button', { class: 'primary big', onclick: async () => {
      try { lib.me = await lib.backend.signIn(); lib.tab = 'all'; await reload(); render(); } catch (err) { toast(`Sign-in failed: ${err.errorCode || err.message}`, 'error'); }
    } }, google ? 'Sign in with Google' : 'Sign in with Microsoft'),
    h('p', { class: 'muted' }, 'Wrong place? ', h('a', { href: '#', onclick: (e) => { e.preventDefault(); connectionMenu(e.currentTarget); } }, 'Change connection')));
}

function renderSetup() {
  const google = lib.conn === 'google';
  const where = google ? 'Google Drive' : 'OneDrive';
  const result = h('div');
  return h('div', { class: 'lib-card' },
    h('h2', {}, 'Set up the shared library'),
    h('p', {}, lib.error || ''),
    h('p', {}, `The library owner does this once. It creates an “MPAudioCue” folder (with “Songs” and “_data”) in YOUR ${where}`
      + (google ? '. Then add people under People & Teams — that shares the folder with them.' : ' and a link that lets everyone in your company use it. Use an account that will stay with the company (for example a shared AV account).')),
    h('button', { class: 'primary', onclick: async () => {
      try {
        setBusy('Creating the library folder…');
        const r = await lib.backend.setup();
        const link = r.sharedFolderUrl || r.folderUrl;
        saveConnectionSettings(lib.conn, google ? { folderUrl: link } : { sharedFolderUrl: link });
        result.replaceChildren(
          h('p', {}, `✅ Created. Others need this link (Connection → Connection settings… → Library folder link). To give it to everyone automatically, put it in web/config.js on GitHub.`),
          h('textarea', { class: 'lib-link', readonly: true, rows: 2 }, link || ''),
          h('div', { class: 'lib-form' },
            h('button', { onclick: () => navigator.clipboard.writeText(link || '') }, 'Copy link'),
            h('button', { class: 'primary', onclick: async () => { await reload(); lib.tab = showPeople() ? 'people' : 'all'; render(); } }, 'Open library')));
      } catch (err) { toast(`Setup failed: ${err.message}`, 'error'); } finally { setBusy(''); }
    } }, `Set up library in my ${where}`),
    h('p', { class: 'muted' }, 'Someone else already set it up? Paste the folder link they sent you:'),
    (() => {
      const inp = h('input', { placeholder: google ? 'https://drive.google.com/drive/folders/…' : 'https://…-my.sharepoint.com/:f:/…', style: 'width:440px' });
      return h('div', { class: 'lib-form' }, inp, h('button', { onclick: async () => {
        const v = inp.value.trim();
        if (!v) return;
        saveConnectionSettings(lib.conn, google ? { folderUrl: v } : { sharedFolderUrl: v });
        if (google) lib.backend.config.folderUrl = v; else lib.backend.config.sharedFolderUrl = v;
        lib.backend.rootRef = null;
        await reload(); render();
      } }, 'Use this folder'));
    })(),
    result);
}

/** Connection details (IDs and folder link) for OneDrive or Google Drive, saved in this browser. */
function connectionSettingsDialog(conn) {
  if (conn === 'local') { toast('Local needs no settings — the library stays on this computer.'); return Promise.resolve(null); }
  const s = connectionSettings(conn);
  const fields = conn === 'onedrive'
    ? [['clientId', 'Application (client) ID — from IT', s.clientId, 'xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx'], ['tenantId', 'Directory (tenant) ID — from IT', s.tenantId, 'xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx'], ['sharedFolderUrl', 'Library folder link (leave empty if you will set it up)', s.sharedFolderUrl, 'https://…-my.sharepoint.com/:f:/…']]
    : [['clientId', 'Google OAuth Client ID', s.clientId, '1234567890-abc….apps.googleusercontent.com'], ['folderUrl', 'Library folder link (leave empty if you will set it up)', s.folderUrl, 'https://drive.google.com/drive/folders/…']];
  const inputs = fields.map(([key, label, value, ph]) => [key, label, h('input', { value: value || '', placeholder: ph })]);
  const content = h('div', { class: 'lib-form-col' },
    h('p', { class: 'muted' }, CONNECTIONS[conn].desc),
    inputs.map(([, label, inp]) => h('label', {}, label, inp)),
    h('p', { class: 'muted' }, 'Saved in this browser. Setup steps are in LIBRARY-SETUP.md.'));
  return modal(`${CONNECTIONS[conn].icon} ${CONNECTIONS[conn].label} connection`, content, () => Object.fromEntries(inputs.map(([k, , inp]) => [k, inp.value.trim()])), 'Save & connect')
    .then((v) => {
      if (!v) return null;
      saveConnectionSettings(conn, v);
      return switchConnection(conn);
    });
}

function connectionMenu(anchor) {
  popMenu(anchor, Object.entries(CONNECTIONS).map(([k, c]) => ({
    label: `${k === lib.conn ? '● ' : '○ '}${c.icon} ${c.label}${isConfigured(k) ? '' : ' (needs setup)'}`,
    run: () => (k === lib.conn ? openPanel() : switchConnection(k)),
  })).concat([{ label: '⚙ Connection settings…', run: () => connectionSettingsDialog(lib.conn === 'local' ? 'onedrive' : lib.conn) }]));
}

async function signOut() {
  await lib.backend.signOut();
  lib.me = null;
  Object.assign(lib, { songs: [], songsById: new Map(), users: [], teams: [], groups: [], assignments: [] });
  lib.selected.clear();
  lib.tab = 'all';
  lib.person = null;
  lib.groupId = null;
  render();
}

// ---------------------------------------------------------------- songs list (virtualised for 10,000+ rows)
function renderSongsTab(source, kind) {
  const wrap = h('div', { class: 'lib-songs' });
  const search = h('input', { class: 'lib-search', placeholder: 'Search title, file or uploader…', value: lib.query });
  const sort = h('select', {}, [['title', 'Title A–Z'], ['newest', 'Newest'], ['uploader', 'Uploader'], ['length', 'Longest']].map(([v, t]) => h('option', { value: v, selected: lib.sort === v }, t)));
  const count = h('span', { class: 'muted' });
  const fileBtn = h('button', { class: 'primary', onclick: async () => {
    const files = await pickAudioFiles();
    if (files.length) upload(files);
  } }, isLocal() ? '+ Add songs' : '⬆ Upload songs');
  const actions = h('div', { class: 'lib-actions' });
  const listBox = h('div', { class: 'lib-list' });
  const spacer = h('div', { class: 'lib-spacer' });
  listBox.append(spacer);
  const header = h('div', { class: 'lib-row lib-row-head' },
    h('input', { type: 'checkbox', title: 'Select all shown', onchange: (e) => { for (const s of items) e.target.checked ? lib.selected.add(String(s.id)) : lib.selected.delete(String(s.id)); draw(); drawActions(); } }),
    h('span', {}, 'Title'), h('span', {}, 'Length'), h('span', {}, 'Uploaded by'), h('span', {}, 'Date'), h('span', {}, ''));
  wrap.append(h('div', { class: 'lib-toolbar' }, search, sort, count, h('div', { class: 'spacer' }), fileBtn), actions, header, listBox);
  if (kind === 'all') wrap.append(h('div', { class: 'muted lib-hint' }, `Tip: drop audio files anywhere here to ${isLocal() ? 'add them' : 'upload'} · click to select, Shift-click for a range · double-click adds to the focused deck`));
  if (kind === 'all' && !source.length) {
    wrap.append(h('div', { class: 'lib-empty' },
      h('div', { class: 'big' }, '🎵'),
      h('b', {}, isLocal() ? 'Your local library is empty' : 'The shared library is empty'),
      h('p', {}, isLocal() ? 'Add songs once and they stay ready on this computer — no need to find the files again before each show.' : 'Upload songs and everyone with access will see them here.'),
      h('button', { class: 'primary', onclick: async () => { const f = await pickAudioFiles(); if (f.length) upload(f); } }, isLocal() ? '+ Add songs' : '⬆ Upload songs')));
  }

  let items = [];
  const mine = kind === 'mine' ? L.mySongIds(lib.me.email, data()) : null;
  const compute = () => {
    items = L.searchSongs(source, lib.query, lib.sort);
    count.textContent = `${items.length.toLocaleString()} song${items.length === 1 ? '' : 's'}`;
    spacer.style.height = `${items.length * ROW_H}px`;
  };
  const rowsEls = new Map();
  const draw = () => {
    const top = listBox.scrollTop;
    const first = Math.max(0, Math.floor(top / ROW_H) - 5);
    const last = Math.min(items.length, Math.ceil((top + listBox.clientHeight) / ROW_H) + 5);
    for (const [i, el] of rowsEls) if (i < first || i >= last) { el.remove(); rowsEls.delete(i); }
    for (let i = first; i < last; i++) {
      const s = items[i];
      let el = rowsEls.get(i);
      if (!el) { el = h('div', { class: 'lib-row' }); el.style.top = `${i * ROW_H}px`; listBox.append(el); rowsEls.set(i, el); }
      if (el.dataset.id !== String(s.id) || el.dataset.sel !== String(lib.selected.has(String(s.id)))) {
        el.dataset.id = s.id;
        el.dataset.sel = String(lib.selected.has(String(s.id)));
        el.classList.toggle('sel', lib.selected.has(String(s.id)));
        el.innerHTML = `<input type="checkbox" ${lib.selected.has(String(s.id)) ? 'checked' : ''}><span class="t" title="${esc(s.name)}">${esc(s.title)}</span><span>${fmtLen(s.durationSec)}</span><span>${esc(s.uploadedBy)}</span><span>${fmtDate(s.uploadedAt)}</span><span class="badge">${mine?.has(String(s.id)) ? 'assigned' : ''}</span>`;
        el.onclick = (e) => clickSong(e, i);
        el.ondblclick = () => addToDeck(mpac()?.app.focused || 'A', [s]);
      }
    }
  };
  const clickSong = (e, i) => {
    const id = String(items[i].id);
    if (e.shiftKey && lib.lastClicked != null) {
      const a = Math.min(lib.lastClicked, i), b = Math.max(lib.lastClicked, i);
      for (let k = a; k <= b; k++) lib.selected.add(String(items[k].id));
    } else if (lib.selected.has(id)) lib.selected.delete(id);
    else lib.selected.add(id);
    lib.lastClicked = i;
    rowsEls.forEach((el) => { el.dataset.sel = ''; });
    draw(); drawActions();
  };
  const drawActions = () => {
    const sel = [...lib.selected].map((id) => lib.songsById.get(id)).filter(Boolean);
    actions.textContent = '';
    if (!sel.length) { actions.hidden = true; return; }
    actions.hidden = false;
    const deletable = sel.filter((s) => L.canDeleteSong(s, lib.me.email, lib.users));
    actions.append(
      h('strong', {}, `${sel.length} selected`),
      h('button', { onclick: () => { addToDeck('A', sel); lib.selected.clear(); render(); } }, '→ Deck A'),
      h('button', { onclick: () => { addToDeck('B', sel); lib.selected.clear(); render(); } }, '→ Deck B'),
      h('button', { onclick: (e) => addToGroupMenu(e, sel) }, '+ Song group ▾'),
      isAdmin() ? h('button', { onclick: async () => { if (await assignDialog(sel.map((s) => ({ type: 'song', id: s.id, label: s.title })))) { lib.selected.clear(); render(); } } }, 'Assign…') : null,
      deletable.length ? h('button', { class: 'danger', onclick: () => deleteSongs(deletable) }, `Delete${deletable.length < sel.length ? ` (${deletable.length} of yours)` : ''}`) : null,
      h('button', { onclick: () => { lib.selected.clear(); rowsEls.forEach((el) => { el.dataset.sel = ''; }); draw(); drawActions(); } }, 'Clear'));
  };
  search.addEventListener('input', () => { lib.query = search.value; lib.lastClicked = null; compute(); rowsEls.forEach((el) => el.remove()); rowsEls.clear(); listBox.scrollTop = 0; draw(); });
  sort.addEventListener('change', () => { lib.sort = sort.value; compute(); rowsEls.forEach((el) => el.remove()); rowsEls.clear(); draw(); });
  listBox.addEventListener('scroll', () => requestAnimationFrame(draw));
  compute();
  requestAnimationFrame(() => { draw(); drawActions(); search.focus(); });
  new ResizeObserver(() => draw()).observe(listBox);
  return wrap;
}

function renderMine() {
  const wrap = h('div', { class: 'lib-mine' });
  const groups = L.myGroups(lib.me.email, data());
  const ids = L.mySongIds(lib.me.email, data());
  wrap.append(h('h3', {}, 'Song groups assigned to you'));
  if (!groups.length) wrap.append(h('p', { class: 'muted' }, 'None yet. An admin can assign song groups to you or your team.'));
  const chips = h('div', { class: 'lib-chips' });
  for (const g of groups) {
    chips.append(h('div', { class: 'lib-chip' },
      h('span', { class: 'sw', style: `background:${g.color && g.color !== NO_GROUP ? g.color : 'transparent'}` }),
      h('b', {}, g.name), h('span', { class: 'muted' }, `${(g.songIds || []).length} songs`),
      h('button', { onclick: () => loadGroup(g, 'A') }, '→ A'), h('button', { onclick: () => loadGroup(g, 'B') }, '→ B')));
  }
  wrap.append(chips, h('h3', {}, `All songs assigned to you (${ids.size})`));
  wrap.append(renderSongsTab(lib.songs.filter((s) => ids.has(String(s.id))), 'mine'));
  return wrap;
}

// ---------------------------------------------------------------- song groups
function renderGroups() {
  const wrap = h('div', { class: 'lib-split' });
  const left = h('div', { class: 'lib-side' },
    h('button', { class: 'primary', onclick: async () => { const g = await newGroup(); if (g) { lib.groupId = g.id; render(); } } }, '+ New song group'));
  for (const g of [...lib.groups].sort((a, b) => a.name.localeCompare(b.name))) {
    left.append(h('div', { class: `lib-item ${String(lib.groupId) === String(g.id) ? 'on' : ''}`, onclick: () => { lib.groupId = g.id; render(); } },
      h('span', { class: 'sw', style: `background:${g.color && g.color !== NO_GROUP ? g.color : 'transparent'}` }), g.name, h('span', { class: 'muted' }, ` ${(g.songIds || []).length}`)));
  }
  if (!lib.groups.length) left.append(h('p', { class: 'muted' }, 'No song groups yet. Create one, or select songs in All Songs and choose “+ Song group”.'));
  const g = lib.groups.find((x) => String(x.id) === String(lib.groupId));
  const right = h('div', { class: 'lib-detail' });
  if (!g) right.append(h('p', { class: 'muted' }, 'Pick a song group on the left.'));
  else {
    const canEdit = isAdmin() || L.norm(g.createdBy) === L.norm(lib.me.email);
    const name = h('input', { value: g.name, class: 'lib-name', disabled: !canEdit });
    name.addEventListener('change', () => saveGroup(g, { name: name.value.trim() || g.name }));
    const color = h('select', { disabled: !canEdit }, [...GROUPS.map((c) => [c.code, c.name]), [NO_GROUP, 'No color']].map(([v, t]) => h('option', { value: v, selected: (g.color || NO_GROUP) === v }, t)));
    color.addEventListener('change', () => saveGroup(g, { color: color.value }));
    const songs = (g.songIds || []).map((id) => lib.songsById.get(String(id)) || { id, title: '(deleted song)', missing: true });
    const assignedTo = lib.assignments.filter((a) => a.itemType === 'group' && String(a.itemId) === String(g.id));
    right.append(
      h('div', { class: 'lib-toolbar' }, name, h('label', { class: 'muted' }, 'Color ', color), h('div', { class: 'spacer' }),
        h('button', { onclick: () => loadGroup(g, 'A') }, 'Load into Deck A'), h('button', { onclick: () => loadGroup(g, 'B') }, 'Load into Deck B'),
        isAdmin() ? h('button', { onclick: () => assignDialog([{ type: 'group', id: g.id, label: g.name }]) }, 'Assign…') : null,
        canEdit ? h('button', { class: 'danger', onclick: () => deleteGroup(g) }, 'Delete group') : null),
      h('p', { class: 'muted' }, `${songs.length} songs · total ${fmtLen(songs.reduce((t, s) => t + (s.durationSec || 0), 0))} · created by ${g.createdBy || '—'}`
        + (assignedTo.length ? ` · assigned to ${assignedTo.map(targetLabel).join(', ')}` : '')),
    );
    const list = h('div', { class: 'lib-glist' });
    songs.forEach((s, i) => list.append(h('div', { class: `lib-grow ${s.missing ? 'gone' : ''}` },
      h('span', { class: 'n' }, i + 1), h('span', { class: 't' }, s.title), h('span', {}, fmtLen(s.durationSec)),
      canEdit ? h('span', { class: 'btns' },
        h('button', { title: 'Move up', disabled: i === 0, onclick: () => moveInGroup(g, i, -1) }, '▲'),
        h('button', { title: 'Move down', disabled: i === songs.length - 1, onclick: () => moveInGroup(g, i, 1) }, '▼'),
        h('button', { title: 'Remove from group', onclick: () => saveGroup(g, { songIds: g.songIds.filter((_, k) => k !== i) }) }, '✕')) : h('span'))));
    if (!songs.length) list.append(h('p', { class: 'muted' }, 'Empty. Go to All Songs, select songs, then “+ Song group ▾”.'));
    right.append(list);
  }
  wrap.append(left, right);
  return wrap;
}

async function newGroup(songIds = []) {
  const v = await ask('New song group', [{ key: 'name', label: 'Name', placeholder: 'e.g. Gala 2026 – Walk-ins' }]);
  if (!v?.name) return null;
  try {
    const g = await lib.backend.addRow('groups', { name: v.name, color: NO_GROUP, songIds: songIds.map(String), createdBy: lib.me.email });
    lib.groups.push(g);
    toast(`Song group “${g.name}” created${songIds.length ? ` with ${songIds.length} songs` : ''}`);
    return g;
  } catch (err) { toast(`Could not create group: ${err.message}`, 'error'); return null; }
}

async function saveGroup(g, patch) {
  try {
    const updated = await lib.backend.updateRow('groups', g.id, patch, g);
    Object.assign(g, updated);
  } catch (err) { toast(`Could not save: ${err.message}`, 'error'); }
  render();
}

function moveInGroup(g, i, d) {
  const ids = g.songIds.slice();
  [ids[i], ids[i + d]] = [ids[i + d], ids[i]];
  saveGroup(g, { songIds: ids });
}

async function deleteGroup(g) {
  if (!window.confirm(`Delete song group “${g.name}”? (The songs stay in the library.)`)) return;
  try {
    const refs = L.assignmentsReferencing('group', g.id, lib.assignments);
    await lib.backend.deleteRow('groups', g.id);
    if (refs.length) await lib.backend.deleteRows('assignments', refs);
    lib.groups = lib.groups.filter((x) => x !== g);
    lib.assignments = lib.assignments.filter((a) => !refs.includes(a.id));
    lib.groupId = null;
  } catch (err) { toast(`Could not delete: ${err.message}`, 'error'); }
  render();
}

function addToGroupMenu(e, songs) {
  const items = [{ label: '+ New song group…', run: async () => { const g = await newGroup(songs.map((s) => s.id)); if (g) { lib.selected.clear(); render(); } } }];
  for (const g of [...lib.groups].sort((a, b) => a.name.localeCompare(b.name))) {
    const canEdit = isAdmin() || L.norm(g.createdBy) === L.norm(lib.me.email);
    if (!canEdit) continue;
    items.push({ label: g.name, run: async () => {
      const add = songs.map((s) => String(s.id)).filter((id) => !(g.songIds || []).includes(id));
      lib.selected.clear();
      await saveGroup(g, { songIds: [...(g.songIds || []), ...add] });
      toast(`Added ${add.length} song${add.length === 1 ? '' : 's'} to “${g.name}”`);
    } });
  }
  popMenu(e.currentTarget, items);
}

// ---------------------------------------------------------------- people & teams (admins)
const targetLabel = (a) => (a.targetType === 'user'
  ? (L.findUser(lib.users, a.targetId)?.name || a.targetId)
  : `team ${lib.teams.find((t) => String(t.id) === String(a.targetId))?.name || '?'}`);

function renderPeople() {
  const wrap = h('div', { class: 'lib-split' });
  const left = h('div', { class: 'lib-side' });
  left.append(h('div', { class: 'lib-side-head' }, h('b', {}, `People (${lib.users.length})`), h('button', { onclick: addPerson }, '+ Add person')));
  for (const u of [...lib.users].sort((a, b) => a.name.localeCompare(b.name))) {
    left.append(h('div', { class: `lib-item ${lib.person?.type === 'user' && L.norm(lib.person.id) === L.norm(u.email) ? 'on' : ''}`, onclick: () => { lib.person = { type: 'user', id: u.email }; render(); } },
      u.name, h('span', { class: 'muted' }, ` · ${u.role}`)));
  }
  left.append(h('div', { class: 'lib-side-head' }, h('b', {}, `Teams (${lib.teams.length})`), h('button', { onclick: addTeam }, '+ New team')));
  for (const t of [...lib.teams].sort((a, b) => a.name.localeCompare(b.name))) {
    left.append(h('div', { class: `lib-item ${lib.person?.type === 'team' && String(lib.person.id) === String(t.id) ? 'on' : ''}`, onclick: () => { lib.person = { type: 'team', id: t.id }; render(); } },
      t.name, h('span', { class: 'muted' }, ` · ${(t.members || []).length} people`)));
  }
  const right = h('div', { class: 'lib-detail' });
  const p = lib.person;
  if (!p) right.append(h('p', { class: 'muted' }, 'Add the people who use MPAudioCue, put them in teams, then assign song groups or songs. Everyone signed in can see All Songs and upload; assignments decide what shows under “My Songs”.'));
  else if (p.type === 'user') {
    const u = L.findUser(lib.users, p.id);
    if (u) {
      const role = h('select', {}, L.ROLES.map((r) => h('option', { value: r, selected: u.role === r }, r === 'admin' ? 'Admin' : 'Operator')));
      role.addEventListener('change', async () => {
        if (u.role === 'admin' && role.value !== 'admin' && lib.users.filter((x) => x.role === 'admin').length === 1) { toast('There must be at least one admin.', 'warn'); role.value = 'admin'; return; }
        try { Object.assign(u, await lib.backend.updateRow('users', u.id, { role: role.value }, u)); } catch (err) { toast(err.message, 'error'); }
        render();
      });
      right.append(h('div', { class: 'lib-toolbar' }, h('h3', {}, u.name), h('span', { class: 'muted' }, u.email), h('div', { class: 'spacer' }),
        h('label', { class: 'muted' }, 'Role ', role), h('button', { class: 'danger', onclick: () => removePerson(u) }, 'Remove')));
      const teams = L.teamsOf(lib.teams, u.email);
      right.append(h('p', { class: 'muted' }, teams.length ? `Teams: ${teams.map((t) => t.name).join(', ')}` : 'Not in any team.'));
      right.append(renderAssigned('user', u.email));
    }
  } else {
    const t = lib.teams.find((x) => String(x.id) === String(p.id));
    if (t) {
      const name = h('input', { value: t.name, class: 'lib-name' });
      name.addEventListener('change', async () => { try { Object.assign(t, await lib.backend.updateRow('teams', t.id, { name: name.value.trim() || t.name }, t)); } catch (err) { toast(err.message, 'error'); } render(); });
      right.append(h('div', { class: 'lib-toolbar' }, name, h('div', { class: 'spacer' }), h('button', { class: 'danger', onclick: () => removeTeam(t) }, 'Delete team')));
      const members = h('div', { class: 'lib-chips' });
      for (const m of t.members || []) {
        const u = L.findUser(lib.users, m);
        members.append(h('div', { class: 'lib-chip' }, u?.name || m, h('button', { title: 'Remove from team', onclick: async () => {
          try { Object.assign(t, await lib.backend.updateRow('teams', t.id, { members: t.members.filter((x) => L.norm(x) !== L.norm(m)) }, t)); } catch (err) { toast(err.message, 'error'); }
          render();
        } }, '✕')));
      }
      const addSel = h('select', {}, h('option', { value: '' }, '+ Add member…'),
        lib.users.filter((u) => !(t.members || []).some((m) => L.norm(m) === L.norm(u.email))).map((u) => h('option', { value: u.email }, u.name)));
      addSel.addEventListener('change', async () => {
        if (!addSel.value) return;
        try { Object.assign(t, await lib.backend.updateRow('teams', t.id, { members: [...(t.members || []), L.norm(addSel.value)] }, t)); } catch (err) { toast(err.message, 'error'); }
        render();
      });
      right.append(h('h4', {}, `Members (${(t.members || []).length})`), members, addSel, renderAssigned('team', t.id));
    }
  }
  wrap.append(left, right);
  return wrap;
}

function renderAssigned(type, id) {
  const { songs, groups } = L.assignedTo(type, id, data());
  const box = h('div', { class: 'lib-assigned' });
  box.append(h('div', { class: 'lib-toolbar' }, h('h4', {}, 'Assigned'), h('div', { class: 'spacer' }),
    h('button', { onclick: async () => {
      const picked = await pickMany('Assign song groups', lib.groups.map((g) => ({ value: g.id, label: `${g.name} (${(g.songIds || []).length} songs)` })));
      if (picked?.length) await assign([{ type, id }], picked.map((gid) => ({ type: 'group', id: gid })));
    } }, '+ Song groups…')));
  const rm = (a) => h('button', { title: 'Unassign', onclick: async () => {
    try { await lib.backend.deleteRows('assignments', [a.id]); lib.assignments = lib.assignments.filter((x) => x !== a); } catch (err) { toast(err.message, 'error'); }
    render();
  } }, '✕');
  for (const a of groups) {
    const g = lib.groups.find((x) => String(x.id) === String(a.itemId));
    box.append(h('div', { class: 'lib-grow' }, h('span', { class: 't' }, `▦ ${g?.name || '(deleted group)'}`), h('span', { class: 'muted' }, g ? `${(g.songIds || []).length} songs` : ''), rm(a)));
  }
  for (const a of songs) {
    const s = lib.songsById.get(String(a.itemId));
    box.append(h('div', { class: 'lib-grow' }, h('span', { class: 't' }, `♪ ${s?.title || '(deleted song)'}`), h('span', {}, fmtLen(s?.durationSec)), rm(a)));
  }
  if (!songs.length && !groups.length) box.append(h('p', { class: 'muted' }, 'Nothing assigned yet. Use “+ Song groups…”, or select songs in All Songs and click “Assign…”.'));
  return box;
}

async function addPerson() {
  const person = await peoplePicker();
  if (!person) return;
  if (L.findUser(lib.users, person.email)) { toast(`${person.name} is already added.`, 'warn'); return; }
  try {
    const role = lib.users.length ? 'operator' : 'admin';
    const u = await lib.backend.addRow('users', { name: person.name, email: L.norm(person.email), role });
    lib.users.push(u);
    if (lib.backend.share && L.norm(person.email) !== L.norm(lib.me.email)) {
      try { await lib.backend.share(person.email); toast(`Shared the library folder with ${person.email}.`); } catch (err) { toast(`Added, but sharing the Google Drive folder failed: ${err.message}`, 'warn'); }
    }
    lib.person = { type: 'user', id: u.email };
  } catch (err) { toast(`Could not add: ${err.message}`, 'error'); }
  render();
}

async function removePerson(u) {
  if (u.role === 'admin' && lib.users.filter((x) => x.role === 'admin').length === 1) { toast('You can\'t remove the last admin.', 'warn'); return; }
  if (!window.confirm(`Remove ${u.name} from MPAudioCue? Their assignments are removed too (their uploads stay).`)) return;
  try {
    const refs = L.assignmentsReferencing('user', u.email, lib.assignments);
    await lib.backend.deleteRow('users', u.id);
    if (refs.length) await lib.backend.deleteRows('assignments', refs);
    for (const t of L.teamsOf(lib.teams, u.email)) Object.assign(t, await lib.backend.updateRow('teams', t.id, { members: t.members.filter((m) => L.norm(m) !== L.norm(u.email)) }, t));
    lib.users = lib.users.filter((x) => x !== u);
    lib.assignments = lib.assignments.filter((a) => !refs.includes(a.id));
    lib.person = null;
    if (lib.backend.unshare) await lib.backend.unshare(u.email).catch(() => toast('Removed, but could not remove their access to the Google Drive folder. Do it in Google Drive → Share.', 'warn'));
  } catch (err) { toast(err.message, 'error'); }
  render();
}

async function addTeam() {
  const v = await ask('New team', [{ key: 'name', label: 'Team name', placeholder: 'e.g. Audio Team East' }]);
  if (!v?.name) return;
  try {
    const t = await lib.backend.addRow('teams', { name: v.name, members: [] });
    lib.teams.push(t);
    lib.person = { type: 'team', id: t.id };
  } catch (err) { toast(err.message, 'error'); }
  render();
}

async function removeTeam(t) {
  if (!window.confirm(`Delete team “${t.name}”? Its assignments are removed (people stay).`)) return;
  try {
    const refs = L.assignmentsReferencing('team', t.id, lib.assignments);
    await lib.backend.deleteRow('teams', t.id);
    if (refs.length) await lib.backend.deleteRows('assignments', refs);
    lib.teams = lib.teams.filter((x) => x !== t);
    lib.assignments = lib.assignments.filter((a) => !refs.includes(a.id));
    lib.person = null;
  } catch (err) { toast(err.message, 'error'); }
  render();
}

async function assignDialog(items) {
  const options = [
    ...lib.teams.map((t) => ({ value: `team|${t.id}`, label: `👥 ${t.name} (${(t.members || []).length})` })),
    ...lib.users.map((u) => ({ value: `user|${u.email}`, label: `${u.name} — ${u.email}` })),
  ];
  if (!options.length) { toast('Add people or teams first (People & Teams tab).', 'warn'); return; }
  const what = items.length === 1 ? `“${items[0].label}”` : `${items.length} songs`;
  const picked = await pickMany(`Assign ${what} to…`, options);
  if (!picked?.length) return false;
  await assign(picked.map((v) => { const [type, ...rest] = v.split('|'); return { type, id: rest.join('|') }; }), items);
  return true;
}

async function assign(targets, items) {
  const rows = L.newAssignments(targets, items, lib.assignments);
  if (!rows.length) { toast('Already assigned.'); return; }
  try {
    const added = await lib.backend.addRows('assignments', rows);
    lib.assignments.push(...added);
    toast(`Assigned (${rows.length} new).`);
  } catch (err) { toast(`Could not assign: ${err.message}`, 'error'); }
  render();
}

// ---------------------------------------------------------------- upload / delete
function pickAudioFiles() {
  return new Promise((resolve) => {
    const inp = h('input', { type: 'file', multiple: true, accept: '.mp3,.wav,.wave,.aif,.aiff,.aifc,.m4a,.aac,.flac,.ogg,.opus,audio/*', style: 'display:none' });
    document.body.append(inp);
    inp.addEventListener('change', () => { resolve([...inp.files]); inp.remove(); });
    inp.addEventListener('cancel', () => { resolve([]); inp.remove(); });
    inp.click();
  });
}

async function upload(files) {
  const audio = files.filter((f) => /\.(mp3|wav|wave|aif|aiff|aifc|m4a|aac|flac|ogg|opus)$/i.test(f.name));
  if (!audio.length) { toast('No audio files in that selection.', 'warn'); return; }
  let done = 0;
  const failed = [];
  for (const f of audio) {
    try {
      const durationSec = await probeDuration(f);
      const song = await lib.backend.uploadSong(f, { durationSec }, (p) => setBusy(`Uploading ${done + 1} of ${audio.length}: ${f.name} — ${Math.round(p * 100)}%`));
      lib.songs.push(song);
      lib.songsById.set(String(song.id), song);
      lib.backend.cache?.put(song.id, song.eTag, f).catch(() => {});
      done++;
    } catch (err) {
      failed.push(`${f.name}: ${err.message}`);
    }
    setBusy(`Uploading… ${done} of ${audio.length} done`);
  }
  setBusy('');
  if (failed.length) toast(`${failed.length} upload${failed.length > 1 ? 's' : ''} failed: ${failed.slice(0, 3).join('; ')}`, 'error');
  toast(`${isLocal() ? 'Added' : 'Uploaded'} ${done} song${done === 1 ? '' : 's'} to the library.`);
  render();
}

async function deleteSongs(songs) {
  const where = { local: 'this computer\'s library', onedrive: 'the shared library for EVERYONE (they go to the OneDrive recycle bin)', google: 'the shared library for EVERYONE (they go to the uploader\'s Google Drive trash)' }[lib.conn];
  if (!window.confirm(`Delete ${songs.length} song${songs.length > 1 ? 's' : ''} from ${where}?`)) return;
  const ids = songs.map((s) => String(s.id));
  const failed = [];
  for (const s of songs) {
    try { setBusy(`Deleting ${s.title}…`); await lib.backend.deleteSong(s.id); } catch (err) { failed.push(s.title); ids.splice(ids.indexOf(String(s.id)), 1); }
  }
  try {
    const { groupUpdates, assignmentRemovals } = L.cleanupForDeletedSongs(ids, data());
    for (const u of groupUpdates) {
      const g = lib.groups.find((x) => x.id === u.id);
      Object.assign(g, await lib.backend.updateRow('groups', g.id, { songIds: u.songIds }, g));
    }
    if (assignmentRemovals.length) {
      await lib.backend.deleteRows('assignments', assignmentRemovals);
      lib.assignments = lib.assignments.filter((a) => !assignmentRemovals.includes(a.id));
    }
  } catch (err) { toast(`Songs deleted, but cleaning up groups failed: ${err.message}`, 'warn'); }
  lib.songs = lib.songs.filter((s) => !ids.includes(String(s.id)));
  lib.songsById = new Map(lib.songs.map((s) => [String(s.id), s]));
  ids.forEach((id) => lib.selected.delete(id));
  setBusy('');
  if (failed.length) toast(`Could not delete: ${failed.join(', ')}`, 'error');
  render();
}

// ---------------------------------------------------------------- send songs to the decks
function addToDeck(letter, songs, color = NO_GROUP) {
  const app = mpac();
  if (!app) return;
  const d = app.decks[letter];
  const created = d.addPaths(songs.map((s) => libPath(lib.conn, s)), undefined, color);
  created.forEach((c, i) => {
    c.title = songs[i].title;
    if (songs[i].durationSec) c.duration = songs[i].durationSec;
  });
  d.renderList();
  d.refreshCueEditor();
  toast(`Added ${created.length} song${created.length === 1 ? '' : 's'} to Deck ${letter}${isLocal() ? '' : ' (downloading to this computer…)'}`);
}

function loadGroup(g, letter) {
  const songs = (g.songIds || []).map((id) => lib.songsById.get(String(id))).filter(Boolean);
  if (!songs.length) { toast('That group has no songs.', 'warn'); return; }
  const app = mpac();
  const deck = app.decks[letter].model;
  // Use the group's color; name the deck's color group after the song group.
  const color = g.color && g.color !== NO_GROUP ? g.color : NO_GROUP;
  if (color !== NO_GROUP) app.app.show.groupNames[color] = g.name;
  if (deck.lockedGroups.includes(color)) { toast(`Deck ${letter}'s ${colorName(color)} group is locked.`, 'warn'); return; }
  addToDeck(letter, songs, color);
}

// ---------------------------------------------------------------- small dialogs
function modal(title, content, onOk, okLabel = 'OK') {
  return new Promise((resolve) => {
    const box = h('div', { class: 'lib-modal' });
    const close = (v) => { box.remove(); resolve(v); };
    const ok = h('button', { class: 'primary', onclick: () => close(onOk()) }, okLabel);
    box.append(h('div', { class: 'lib-modal-card' }, h('h3', {}, title), content, h('div', { class: 'lib-modal-btns' }, h('button', { onclick: () => close(null) }, 'Cancel'), ok)));
    box.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(null); } if (e.key === 'Enter' && e.target.tagName === 'INPUT' && e.target.type !== 'checkbox') ok.click(); });
    document.body.append(box);
    box.querySelector('input,select')?.focus();
  });
}

function ask(title, fields) {
  const inputs = fields.map((f) => [f.key, h('input', { placeholder: f.placeholder || '', value: f.value || '' })]);
  const content = h('div', { class: 'lib-form-col' }, inputs.map(([k, inp], i) => h('label', {}, fields[i].label, inp)));
  return modal(title, content, () => Object.fromEntries(inputs.map(([k, inp]) => [k, inp.value.trim()])));
}

function pickMany(title, options) {
  const filter = h('input', { placeholder: 'Filter…' });
  const list = h('div', { class: 'lib-pick' });
  const boxes = options.map((o) => {
    const cb = h('input', { type: 'checkbox', value: o.value });
    const row = h('label', {}, cb, o.label);
    list.append(row);
    return [o, cb, row];
  });
  filter.addEventListener('input', () => { const q = filter.value.toLowerCase(); for (const [o, , row] of boxes) row.hidden = !o.label.toLowerCase().includes(q); });
  return modal(title, h('div', {}, filter, list), () => boxes.filter(([, cb]) => cb.checked).map(([o]) => o.value), 'Assign');
}

function peoplePicker() {
  const q = h('input', { placeholder: lib.conn === 'onedrive' ? 'Search your company directory…' : 'Type the person\'s full email address' });
  const results = h('div', { class: 'lib-pick' });
  let chosen = null;
  let timer;
  q.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      if (q.value.trim().length < 2) { results.textContent = ''; return; }
      try {
        const people = await lib.backend.searchPeople(q.value.trim());
        results.textContent = '';
        for (const p of people) {
          const rb = h('input', { type: 'radio', name: 'person' });
          rb.addEventListener('change', () => { chosen = p; });
          results.append(h('label', {}, rb, `${p.name} — ${p.email}`));
        }
        if (!people.length) results.append(h('p', { class: 'muted' }, 'No one found.'));
      } catch (err) { results.textContent = err.message; }
    }, 300);
  });
  return modal('Add a person', h('div', {}, q, results), () => chosen, 'Add');
}

function popMenu(anchor, items) {
  const menu = document.getElementById('ctxMenu');
  menu.textContent = '';
  for (const it of items) menu.append(h('div', { class: 'item', onclick: () => { menu.hidden = true; it.run(); } }, it.label));
  const r = anchor.getBoundingClientRect();
  menu.style.left = `${r.left}px`;
  menu.style.top = `${r.bottom + 4}px`;
  menu.style.zIndex = 300;
  menu.hidden = false;
  const close = (e) => { if (!menu.contains(e.target)) { menu.hidden = true; window.removeEventListener('pointerdown', close, true); } };
  setTimeout(() => window.addEventListener('pointerdown', close, true));
}

// ---------------------------------------------------------------- boot
function boot() {
  buildShell();
  lib.ready = start().then(() => { updateButton(); render(); });
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
else boot();

// For automated tests
window.__mpacLib = { lib, reload, render, openPanel, addToDeck, loadGroup, assign, upload, switchConnection };
