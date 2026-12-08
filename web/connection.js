// Which library connection this browser uses (Local / OneDrive / Google Drive) and its settings.
// Defaults come from web/config.js (for everyone); the Connection settings dialog can override them per browser.
import config from './config.js';

export const CONNECTIONS = {
  local: { label: 'Local', icon: '💻', short: 'Local', desc: 'This computer only. Songs you add to the library are kept in this browser; nothing is shared.' },
  onedrive: { label: 'OneDrive', icon: '☁️', short: 'OneDrive', desc: 'Company Microsoft 365. Everyone signs in with their work account; songs live in a shared OneDrive folder.' },
  google: { label: 'Google Drive', icon: '🟢', short: 'Google Drive', desc: 'A personal Google account. Songs live in your Drive folder, shared with the people you add.' },
};
const KEY = 'mpac-connection';
const SETTINGS_KEY = 'mpac-connection-settings';

export function currentConnection() {
  const c = localStorage.getItem(KEY) || config.defaultConnection || 'local';
  return CONNECTIONS[c] ? c : 'local';
}
export function setCurrentConnection(c) { localStorage.setItem(KEY, c); }

function overrides() { try { return JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}'); } catch { return {}; } }

/** Settings for one connection: config.js values, overridden by anything saved in this browser. */
export function connectionSettings(c) {
  const o = overrides()[c] || {};
  if (c === 'onedrive') {
    const legacyFolder = localStorage.getItem('mpac-library-folder') || '';
    return {
      clientId: o.clientId || config.clientId || '',
      tenantId: o.tenantId || config.tenantId || '',
      sharedFolderUrl: o.sharedFolderUrl || config.sharedFolderUrl || legacyFolder,
    };
  }
  if (c === 'google') return { clientId: o.clientId || config.google?.clientId || '', folderUrl: o.folderUrl || config.google?.folderUrl || '' };
  return {};
}

export function saveConnectionSettings(c, values) {
  const all = overrides();
  all[c] = { ...(all[c] || {}), ...values };
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(all));
}

export function isConfigured(c) {
  const s = connectionSettings(c);
  return c === 'local' || !!s.clientId;
}

/** Cue paths for library songs: "lib:<connection>:<songId>/<file name>". */
export function libPath(conn, song) { return `lib:${conn}:${song.id}/${song.name}`; }
export function parseLibPath(p) {
  const rest = String(p).slice(4); // after "lib:"
  const slash = rest.indexOf('/');
  const head = slash < 0 ? rest : rest.slice(0, slash);
  const colon = head.indexOf(':');
  return colon > 0 && CONNECTIONS[head.slice(0, colon)] ? { conn: head.slice(0, colon), id: head.slice(colon + 1) } : { conn: null, id: head };
}
