// Shared song library rules (pure logic, no network) — who is an admin, who sees which songs.
//
// Data (stored in Microsoft 365 / SharePoint lists, or in the browser in Demo mode):
//   songs:       [{ id, title, name, size, durationSec, uploadedBy, uploadedByEmail, uploadedAt }]
//   users:       [{ id, name, email, role: 'admin' | 'operator' }]          ← people added to MPAudioCue
//   teams:       [{ id, name, members: [email, …] }]                       ← user groups
//   groups:      [{ id, name, color, songIds: [id, …], createdBy }]        ← song groups (playlists)
//   assignments: [{ id, targetType: 'user'|'team', targetId: email|teamId, itemType: 'song'|'group', itemId }]

export const ROLES = ['admin', 'operator'];

export const norm = (email) => String(email || '').trim().toLowerCase();

export function findUser(users, email) {
  const e = norm(email);
  return users.find((u) => norm(u.email) === e) || null;
}

/** Admins manage people, teams and assignments. The very first person (empty user list) is admin, so setup can start. */
export function isAdmin(users, email) {
  if (!users.length) return true;
  return findUser(users, email)?.role === 'admin';
}

export function teamsOf(teams, email) {
  const e = norm(email);
  return teams.filter((t) => (t.members || []).some((m) => norm(m) === e));
}

/** Assignments that reach a person directly or through any of their teams. */
export function assignmentsFor(email, { teams, assignments }) {
  const e = norm(email);
  const teamIds = new Set(teamsOf(teams, e).map((t) => String(t.id)));
  return assignments.filter((a) => (a.targetType === 'user' && norm(a.targetId) === e)
    || (a.targetType === 'team' && teamIds.has(String(a.targetId))));
}

/** Song groups assigned to a person (directly or via a team). */
export function myGroups(email, data) {
  const ids = new Set(assignmentsFor(email, data).filter((a) => a.itemType === 'group').map((a) => String(a.itemId)));
  return data.groups.filter((g) => ids.has(String(g.id)));
}

/** All song ids a person has been given: single songs + every song in their assigned groups. */
export function mySongIds(email, data) {
  const out = new Set();
  for (const a of assignmentsFor(email, data)) if (a.itemType === 'song') out.add(String(a.itemId));
  for (const g of myGroups(email, data)) for (const id of g.songIds || []) out.add(String(id));
  return out;
}

/** What has been assigned to one user or team (for the admin's detail view). */
export function assignedTo(targetType, targetId, data) {
  const key = targetType === 'user' ? norm(targetId) : String(targetId);
  const list = data.assignments.filter((a) => a.targetType === targetType && (targetType === 'user' ? norm(a.targetId) : String(a.targetId)) === key);
  return {
    songs: list.filter((a) => a.itemType === 'song'),
    groups: list.filter((a) => a.itemType === 'group'),
  };
}

/** New assignment rows for targets × items, skipping ones that already exist. */
export function newAssignments(targets, items, existing) {
  const have = new Set(existing.map((a) => `${a.targetType}|${a.targetType === 'user' ? norm(a.targetId) : a.targetId}|${a.itemType}|${a.itemId}`));
  const out = [];
  for (const t of targets) {
    for (const it of items) {
      const tid = t.type === 'user' ? norm(t.id) : String(t.id);
      const k = `${t.type}|${tid}|${it.type}|${it.id}`;
      if (have.has(k)) continue;
      have.add(k);
      out.push({ targetType: t.type, targetId: tid, itemType: it.type, itemId: String(it.id) });
    }
  }
  return out;
}

/** When songs are deleted: what to change in groups and which assignments to remove. */
export function cleanupForDeletedSongs(songIds, { groups, assignments }) {
  const gone = new Set(songIds.map(String));
  const groupUpdates = groups
    .filter((g) => (g.songIds || []).some((id) => gone.has(String(id))))
    .map((g) => ({ id: g.id, songIds: g.songIds.filter((id) => !gone.has(String(id))) }));
  const assignmentRemovals = assignments.filter((a) => a.itemType === 'song' && gone.has(String(a.itemId))).map((a) => a.id);
  return { groupUpdates, assignmentRemovals };
}

/** Assignments to remove when a song group, team or person is deleted. */
export function assignmentsReferencing(kind, id, assignments) {
  if (kind === 'group') return assignments.filter((a) => a.itemType === 'group' && String(a.itemId) === String(id)).map((a) => a.id);
  if (kind === 'team') return assignments.filter((a) => a.targetType === 'team' && String(a.targetId) === String(id)).map((a) => a.id);
  if (kind === 'user') return assignments.filter((a) => a.targetType === 'user' && norm(a.targetId) === norm(id)).map((a) => a.id);
  return [];
}

/** Text search over title, file name and uploader; every word must match. */
export function searchSongs(songs, query, sort = 'title') {
  const words = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
  let list = words.length
    ? songs.filter((s) => {
      const hay = `${s.title || ''} ${s.name || ''} ${s.uploadedBy || ''}`.toLowerCase();
      return words.every((w) => hay.includes(w));
    })
    : songs.slice();
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
  const by = {
    title: (a, b) => collator.compare(a.title || a.name, b.title || b.name),
    newest: (a, b) => String(b.uploadedAt || '').localeCompare(String(a.uploadedAt || '')),
    uploader: (a, b) => collator.compare(a.uploadedBy || '', b.uploadedBy || '') || collator.compare(a.title || '', b.title || ''),
    length: (a, b) => (b.durationSec || 0) - (a.durationSec || 0),
  }[sort] || (() => 0);
  list.sort(by);
  return list;
}

export function songTitleFromFile(name) {
  return String(name || '').replace(/\.[^.]+$/, '').replace(/[_]+/g, ' ').trim() || String(name || '');
}

/** Can this person delete this song? Admins: any. Everyone else: only their own uploads. */
export function canDeleteSong(song, email, users) {
  return isAdmin(users, email) || norm(song.uploadedByEmail) === norm(email);
}
