// Pure show/cue logic. No DOM, no Node APIs — used by the renderer and by unit tests.

export const MIN_RANGE = 0.05; // seconds; smallest allowed IN→OUT span
export const DECK_LETTERS = ['A', 'B'];
export const AUDIO_EXTENSIONS = ['mp3', 'wav', 'wave', 'aif', 'aiff', 'aifc', 'm4a', 'aac', 'flac', 'ogg', 'opus', 'caf'];

// ---- Color groups (same palette as MP Audio Cue Standard v4.38) ------------
export const NO_GROUP = 'none';
export const GROUPS = [
  { code: '#EF4444', name: 'Red' },
  { code: '#F97316', name: 'Orange' },
  { code: '#FACC15', name: 'Yellow' },
  { code: '#22C55E', name: 'Green' },
  { code: '#38BDF8', name: 'Blue' },
  { code: '#A78BFA', name: 'Purple' },
  { code: '#F472B6', name: 'Pink' },
];
export const DEFAULT_GROUP_ORDER = [...GROUPS.map((g) => g.code), NO_GROUP];
export function isGroupCode(c) { return c === NO_GROUP || GROUPS.some((g) => g.code === c); }
export function defaultGroupNames() { return Object.fromEntries(GROUPS.map((g) => [g.code, g.name])); }
export function normalizeColorCode(c) {
  if (typeof c !== 'string' || !c.trim()) return NO_GROUP;
  const up = c.trim().toUpperCase();
  const hex = up.startsWith('#') ? up : `#${up}`;
  const byCode = GROUPS.find((g) => g.code === hex || `#FF${g.code.slice(1)}` === hex);
  if (byCode) return byCode.code;
  const byName = GROUPS.find((g) => g.name.toUpperCase() === up);
  return byName ? byName.code : NO_GROUP;
}
function sanitizeGroupOrder(order) {
  const out = Array.isArray(order) ? order.filter((c, i) => isGroupCode(c) && order.indexOf(c) === i) : [];
  for (const c of DEFAULT_GROUP_ORDER) if (!out.includes(c)) out.push(c);
  return out;
}
export const MAX_FADE = 60;
export function clampFade(v) { return Number.isFinite(v) ? Math.max(0, Math.min(MAX_FADE, v)) : 0; }

let idCounter = 0;
export function newId() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  idCounter += 1;
  return `id-${Date.now().toString(36)}-${idCounter}-${Math.random().toString(36).slice(2, 8)}`;
}

export function isAudioPath(p) {
  const m = /\.([a-z0-9]+)$/i.exec(p || '');
  return !!m && AUDIO_EXTENSIONS.includes(m[1].toLowerCase());
}

export function titleFromPath(p) {
  const base = String(p).split(/[\\/]/).pop() || String(p);
  return base.replace(/\.[^.]+$/, '');
}

export function createDeck(letter) {
  return {
    letter,
    nextNumber: 1,
    volume: 0.8, // fader position 0..1
    output: { deviceId: 'default', label: 'System Default', channelOffset: 0 },
    mirrors: [], // extra outputs that receive a copy of this deck: [{ deviceId, label }]
    autoFollow: false, // play the next cue automatically when one ends
    groupOrder: [...DEFAULT_GROUP_ORDER],
    lockedGroups: [],
    cues: [],
  };
}

export function createShow(name = 'Untitled Show') {
  return {
    format: 'MPAudioCue Show',
    version: 1,
    name,
    settings: { crossfadeSec: 3, fadeOutSec: 3, jumpStep: 1, autoAdvance: true, masterVolume: 0.8 },
    groupNames: defaultGroupNames(),
    decks: DECK_LETTERS.map(createDeck),
  };
}

export function createCue(deck, path, extra = {}) {
  const cue = {
    id: newId(),
    number: deck.nextNumber,
    title: titleFromPath(path),
    path,
    duration: null, // filled in once the file is analysed
    inPoint: 0,
    outPoint: null, // null = end of file
    loop: false,
    gainDb: 0,
    fadeIn: 0, // seconds, applied when the cue starts from IN
    fadeOut: 0, // seconds, ends exactly at OUT
    color: NO_GROUP,
    ...extra,
  };
  deck.nextNumber = Math.max(deck.nextNumber, cue.number) + 1;
  return cue;
}

/** Adds files to a deck. Numbers are assigned once and never reused, so external triggers stay valid. */
export function addCues(deck, paths, atIndex = deck.cues.length, color = NO_GROUP) {
  const idx = Math.max(0, Math.min(atIndex ?? deck.cues.length, deck.cues.length));
  const c = deck.lockedGroups?.includes(color) || !isGroupCode(color) ? NO_GROUP : color;
  const created = paths.map((p) => createCue(deck, p, { color: c }));
  deck.cues.splice(idx, 0, ...created);
  if (deck.groupOrder) orderByGroup(deck);
  return created;
}

/** Moves a cue in the list. Cue numbers are NOT changed. `toIndex` is the index in the list before removal. */
export function moveCue(deck, fromIndex, toIndex) {
  const n = deck.cues.length;
  if (fromIndex < 0 || fromIndex >= n) return false;
  let target = Math.max(0, Math.min(toIndex, n));
  if (target > fromIndex) target -= 1; // account for the removed element
  if (target === fromIndex) return false;
  const [cue] = deck.cues.splice(fromIndex, 1);
  deck.cues.splice(target, 0, cue);
  return true;
}

export function removeCue(deck, id) {
  const i = deck.cues.findIndex((c) => c.id === id);
  if (i < 0) return null;
  return deck.cues.splice(i, 1)[0];
}

export function findCue(deck, id) {
  return deck.cues.find((c) => c.id === id) || null;
}

export function findCueByNumber(deck, number) {
  const n = Number(number);
  return deck.cues.find((c) => c.number === n) || null;
}

export function renumberCue(deck, id, number) {
  const n = Number(number);
  if (!Number.isInteger(n) || n < 1 || n > 9999) throw new Error('Cue number must be a whole number from 1 to 9999.');
  const cue = findCue(deck, id);
  if (!cue) throw new Error('Cue not found.');
  const other = findCueByNumber(deck, n);
  if (other && other.id !== id) throw new Error(`Cue ${deck.letter}${n} already exists ("${other.title}").`);
  cue.number = n;
  deck.nextNumber = Math.max(deck.nextNumber, n + 1);
  return cue;
}

export function cueLabel(deck, cue) {
  return `${deck.letter}${cue.number}`;
}

// ---- Trim (IN / OUT) ------------------------------------------------------

export function effectiveOut(cue) {
  const d = cue.duration ?? Infinity;
  return cue.outPoint == null ? d : Math.min(cue.outPoint, d);
}

/** Repairs any inconsistent trim (e.g. from an older show file or a file whose length changed). */
export function normalizeTrim(cue) {
  const d = cue.duration;
  let inP = Number.isFinite(cue.inPoint) ? Math.max(0, cue.inPoint) : 0;
  let outP = cue.outPoint == null || !Number.isFinite(cue.outPoint) ? null : cue.outPoint;
  if (Number.isFinite(d)) {
    if (outP != null && outP >= d - 0.001) outP = null;
    const out = outP ?? d;
    if (inP > out - MIN_RANGE) inP = Math.max(0, out - MIN_RANGE);
  } else if (outP != null && inP > outP - MIN_RANGE) {
    inP = Math.max(0, outP - MIN_RANGE);
  }
  cue.inPoint = inP;
  cue.outPoint = outP;
  return cue;
}

export function setIn(cue, t) {
  const out = effectiveOut(cue);
  let v = Math.max(0, Number(t) || 0);
  if (Number.isFinite(out)) v = Math.min(v, out - MIN_RANGE);
  cue.inPoint = Math.max(0, v);
  return cue.inPoint;
}

export function setOut(cue, t) {
  let v = Number(t);
  if (!Number.isFinite(v)) return effectiveOut(cue);
  v = Math.max(v, cue.inPoint + MIN_RANGE);
  if (Number.isFinite(cue.duration) && v >= cue.duration - 0.001) {
    cue.outPoint = null;
  } else {
    cue.outPoint = v;
  }
  return effectiveOut(cue);
}

export function clearIn(cue) { cue.inPoint = 0; }
export function clearOut(cue) { cue.outPoint = null; }

export function clampToRange(cue, t) {
  const out = effectiveOut(cue);
  const hi = Number.isFinite(out) ? out : Number.MAX_SAFE_INTEGER;
  return Math.max(cue.inPoint, Math.min(Number(t) || 0, hi));
}

// ---- Show (de)serialisation ----------------------------------------------

const CUE_KEYS = ['id', 'number', 'title', 'path', 'relativePath', 'source', 'duration', 'inPoint', 'outPoint', 'loop', 'gainDb', 'fadeIn', 'fadeOut', 'color'];

/** Produces a clean, JSON-safe copy (drops runtime-only fields like `missing`). */
export function showToJSON(show) {
  return {
    format: 'MPAudioCue Show',
    version: 1,
    name: show.name,
    settings: { ...show.settings },
    groupNames: { ...show.groupNames },
    decks: show.decks.map((d) => ({
      letter: d.letter,
      nextNumber: d.nextNumber,
      volume: d.volume,
      output: { ...d.output },
      mirrors: d.mirrors.map((m) => ({ ...m })),
      autoFollow: !!d.autoFollow,
      groupOrder: [...d.groupOrder],
      lockedGroups: [...d.lockedGroups],
      cues: d.cues.map((c) => {
        const o = {};
        for (const k of CUE_KEYS) if (c[k] !== undefined) o[k] = c[k];
        return o;
      }),
    })),
  };
}

/**
 * Where a cue's audio came from, saved with the show so it can be found again without relinking:
 * name/size/modified identify the file; abs = full path; unc = Windows network path (\\server\share\…);
 * share = network share it lives on (smb://server/share); folder/rel = the remembered music folder and the path inside it.
 */
export function sanitizeSource(src) {
  if (!src || typeof src !== 'object') return undefined;
  const out = {};
  for (const k of ['name', 'abs', 'unc', 'share', 'folder', 'rel']) if (typeof src[k] === 'string' && src[k] && src[k].length < 4096) out[k] = src[k];
  if (Number.isFinite(src.size) && src.size >= 0) out.size = src.size;
  if (Number.isFinite(src.modified) && src.modified > 0) out.modified = src.modified;
  return Object.keys(out).length ? out : undefined;
}

/** Validates and repairs a parsed show file. Throws on anything that isn't a show. */
export function showFromJSON(data) {
  if (!data || typeof data !== 'object' || !Array.isArray(data.decks)) {
    throw new Error('This file is not an MPAudioCue show.');
  }
  if (data.version && data.version > 1) {
    throw new Error(`This show was saved by a newer version of MPAudioCue (format ${data.version}).`);
  }
  const show = createShow(typeof data.name === 'string' ? data.name : 'Untitled Show');
  Object.assign(show.settings, sanitizeSettings(data.settings));
  if (data.groupNames && typeof data.groupNames === 'object') {
    for (const g of GROUPS) if (typeof data.groupNames[g.code] === 'string') show.groupNames[g.code] = data.groupNames[g.code].slice(0, 60);
  }
  for (const letter of DECK_LETTERS) {
    const src = data.decks.find((d) => d && d.letter === letter);
    if (!src) continue;
    const deck = show.decks.find((d) => d.letter === letter);
    deck.volume = clamp01(src.volume, 0.8);
    if (src.output && typeof src.output === 'object') {
      deck.output = {
        deviceId: typeof src.output.deviceId === 'string' ? src.output.deviceId : 'default',
        label: typeof src.output.label === 'string' ? src.output.label : 'System Default',
        channelOffset: Number.isInteger(src.output.channelOffset) && src.output.channelOffset >= 0 ? src.output.channelOffset : 0,
      };
    }
    if (Array.isArray(src.mirrors)) {
      deck.mirrors = src.mirrors
        .filter((m) => m && typeof m.deviceId === 'string')
        .map((m) => ({ deviceId: m.deviceId, label: typeof m.label === 'string' ? m.label : m.deviceId }))
        .slice(0, 8);
    }
    deck.autoFollow = !!src.autoFollow;
    deck.groupOrder = sanitizeGroupOrder(src.groupOrder);
    deck.lockedGroups = Array.isArray(src.lockedGroups) ? src.lockedGroups.filter(isGroupCode) : [];
    const seenIds = new Set();
    const seenNumbers = new Set();
    let maxNum = 0;
    for (const c of Array.isArray(src.cues) ? src.cues : []) {
      if (!c || typeof c.path !== 'string') continue;
      let id = typeof c.id === 'string' && !seenIds.has(c.id) ? c.id : newId();
      seenIds.add(id);
      let number = Number.isInteger(c.number) && c.number > 0 && !seenNumbers.has(c.number) ? c.number : null;
      const cue = {
        id,
        number,
        title: typeof c.title === 'string' ? c.title : titleFromPath(c.path),
        path: c.path,
        relativePath: typeof c.relativePath === 'string' ? c.relativePath : undefined,
        source: sanitizeSource(c.source),
        duration: Number.isFinite(c.duration) && c.duration > 0 ? c.duration : null,
        inPoint: Number.isFinite(c.inPoint) ? c.inPoint : 0,
        outPoint: Number.isFinite(c.outPoint) ? c.outPoint : null,
        loop: !!c.loop,
        gainDb: Number.isFinite(c.gainDb) ? Math.max(-60, Math.min(12, c.gainDb)) : 0,
        fadeIn: clampFade(c.fadeIn),
        fadeOut: clampFade(c.fadeOut),
        color: isGroupCode(c.color) ? c.color : NO_GROUP,
      };
      if (number != null) { seenNumbers.add(number); maxNum = Math.max(maxNum, number); }
      normalizeTrim(cue);
      deck.cues.push(cue);
    }
    // Any cue with a missing/duplicate number gets a fresh one after the highest.
    for (const cue of deck.cues) {
      if (cue.number == null) { maxNum += 1; cue.number = maxNum; }
    }
    const savedNext = Number.isInteger(src.nextNumber) ? src.nextNumber : 1;
    deck.nextNumber = Math.max(savedNext, maxNum + 1);
    orderByGroup(deck);
  }
  return show;
}

export function sanitizeSettings(s) {
  const out = {};
  if (!s || typeof s !== 'object') return out;
  if (Number.isFinite(s.crossfadeSec)) out.crossfadeSec = Math.max(0, Math.min(60, s.crossfadeSec));
  if (Number.isFinite(s.fadeOutSec)) out.fadeOutSec = Math.max(0, Math.min(60, s.fadeOutSec));
  if (Number.isFinite(s.jumpStep)) out.jumpStep = Math.max(0.1, Math.min(60, s.jumpStep));
  if (typeof s.autoAdvance === 'boolean') out.autoAdvance = s.autoAdvance;
  if (Number.isFinite(s.masterVolume)) out.masterVolume = Math.max(0, Math.min(1, s.masterVolume));
  return out;
}

function clamp01(v, dflt) {
  return Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : dflt;
}

// ---- Formatting helpers ---------------------------------------------------

export function formatTime(sec, withTenths = true) {
  if (!Number.isFinite(sec)) return '--:--';
  const neg = sec < 0;
  let s = Math.abs(sec);
  const m = Math.floor(s / 60);
  s -= m * 60;
  const whole = Math.floor(s);
  const str = `${m}:${String(whole).padStart(2, '0')}`;
  const res = withTenths ? `${str}.${Math.floor((s - whole) * 10)}` : str;
  return neg ? `-${res}` : res;
}

/** Parses "1:23.4", "83.4", "1:02:03" → seconds. Returns NaN if invalid. */
export function parseTime(str) {
  const t = String(str).trim();
  if (!t) return NaN;
  if (!/^[0-9:.]+$/.test(t)) return NaN;
  const parts = t.split(':');
  if (parts.length > 3) return NaN;
  let total = 0;
  for (const p of parts) {
    if (p === '' || isNaN(Number(p))) return NaN;
    total = total * 60 + Number(p);
  }
  return total;
}

export function faderToGain(x) {
  const v = Math.max(0, Math.min(1, x));
  // Fader at 0.8 ≈ 0 dB, top ≈ +6 dB, audio-taper curve below.
  if (v === 0) return 0;
  const db = v >= 0.8 ? (v - 0.8) * 30 : -60 * Math.pow((0.8 - v) / 0.8, 1.6);
  return Math.pow(10, db / 20);
}

export function gainToDbString(g) {
  if (g <= 0.000001) return '-∞ dB';
  const db = 20 * Math.log10(g);
  return `${db >= 0 ? '+' : ''}${db.toFixed(1)} dB`;
}

export function dbToGain(db) {
  return Math.pow(10, (Number(db) || 0) / 20);
}

// ---- Groups / multi-cue operations ---------------------------------------

export function deckUsesGroups(deck) { return deck.cues.some((c) => c.color !== NO_GROUP); }
export function isGroupLocked(deck, code) { return deck.lockedGroups.includes(code); }
export function groupName(show, code) {
  return code === NO_GROUP ? 'No Group' : (show.groupNames?.[code] || GROUPS.find((g) => g.code === code)?.name || code);
}

/** Keeps the playlist in group order (stable inside each group). */
export function orderByGroup(deck) {
  deck.groupOrder = sanitizeGroupOrder(deck.groupOrder);
  const rank = new Map(deck.groupOrder.map((c, i) => [c, i]));
  const idx = new Map(deck.cues.map((c, i) => [c.id, i]));
  deck.cues.sort((a, b) => (rank.get(a.color) - rank.get(b.color)) || (idx.get(a.id) - idx.get(b.id)));
  return deck;
}

export function setLocked(deck, code, locked) {
  deck.lockedGroups = deck.lockedGroups.filter((c) => c !== code);
  if (locked) deck.lockedGroups.push(code);
}

/** Changes the color group of cues. Cues in (or moving into) a locked group are skipped. Returns {changed, blocked}. */
export function setCueColor(deck, ids, code) {
  const target = isGroupCode(code) ? code : NO_GROUP;
  let changed = 0, blocked = 0;
  for (const id of ids) {
    const cue = findCue(deck, id);
    if (!cue || cue.color === target) continue;
    if (isGroupLocked(deck, cue.color) || isGroupLocked(deck, target)) { blocked++; continue; }
    cue.color = target;
    changed++;
  }
  // Recolored cues go to the end of their new group.
  if (changed) {
    const moved = deck.cues.filter((c) => ids.includes(c.id) && c.color === target);
    deck.cues = deck.cues.filter((c) => !moved.includes(c)).concat(moved);
    orderByGroup(deck);
  }
  return { changed, blocked };
}

/**
 * Moves cues to `toIndex` (index in the current list, before removal). If the drop lands inside another
 * group, the cues join that group. Locked groups refuse. Returns {ok, reason}.
 */
export function moveCues(deck, ids, toIndex, targetColor) {
  const moving = deck.cues.filter((c) => ids.includes(c.id));
  if (!moving.length) return { ok: false, reason: 'Nothing to move' };
  const color = targetColor === undefined ? moving[0].color : targetColor;
  for (const c of moving) {
    if (isGroupLocked(deck, c.color)) return { ok: false, reason: `${c.color === NO_GROUP ? 'No Group' : 'That group'} is locked.` };
  }
  if (isGroupLocked(deck, color)) return { ok: false, reason: 'The target group is locked. Unlock it first.' };
  const before = deck.cues.map((c) => c.id).join('|');
  let target = Math.max(0, Math.min(toIndex, deck.cues.length));
  target -= deck.cues.slice(0, target).filter((c) => ids.includes(c.id)).length;
  const rest = deck.cues.filter((c) => !ids.includes(c.id));
  for (const c of moving) c.color = color;
  rest.splice(target, 0, ...moving);
  deck.cues = rest;
  orderByGroup(deck);
  return { ok: true, changed: deck.cues.map((c) => c.id).join('|') !== before };
}

/** Moves a whole group to a new position in the group order. */
export function moveGroup(deck, code, beforeCode) {
  const order = deck.groupOrder.filter((c) => c !== code);
  const i = beforeCode == null ? order.length : order.indexOf(beforeCode);
  order.splice(i < 0 ? order.length : i, 0, code);
  deck.groupOrder = order;
  orderByGroup(deck);
}

/** Moves the selected cues one step up/down inside their group. */
export function nudgeCues(deck, ids, delta) {
  const list = deck.cues;
  const sel = new Set(ids);
  const indices = list.map((c, i) => (sel.has(c.id) ? i : -1)).filter((i) => i >= 0);
  if (delta < 0) {
    for (const i of indices) {
      if (i === 0 || sel.has(list[i - 1].id) || list[i - 1].color !== list[i].color || isGroupLocked(deck, list[i].color)) continue;
      [list[i - 1], list[i]] = [list[i], list[i - 1]];
    }
  } else {
    for (const i of indices.reverse()) {
      if (i === list.length - 1 || sel.has(list[i + 1].id) || list[i + 1].color !== list[i].color || isGroupLocked(deck, list[i].color)) continue;
      [list[i + 1], list[i]] = [list[i], list[i + 1]];
    }
  }
}

// ---- Import shows from MP Audio Cue Standard v4.38 (.acshow) --------------

/** "00:01:23.4500000" / "1.02:03:04" / number (seconds) → seconds */
export function parseDotNetTime(v) {
  if (Number.isFinite(v)) return v;
  if (typeof v !== 'string') return 0;
  const m = /^(-)?(?:(\d+)\.)?(\d+):(\d+):(\d+(?:\.\d+)?)$/.exec(v.trim());
  if (m) return (m[1] ? -1 : 1) * ((Number(m[2] || 0) * 86400) + Number(m[3]) * 3600 + Number(m[4]) * 60 + Number(m[5]));
  const t = parseTime(v);
  return Number.isFinite(t) ? t : 0;
}

/** Converts a v4.38 .acshow JSON object into this app's show JSON (all cues on deck A). */
export function importAcShow(data, deckLetter = 'A') {
  const get = (o, k) => (o ? o[k] ?? o[k[0].toLowerCase() + k.slice(1)] : undefined);
  const cues = get(data, 'Cues');
  if (!Array.isArray(cues)) throw new Error('This is not an MP Audio Cue Standard show.');
  const show = createShow('Imported Show');
  const names = get(data, 'ColorGroups');
  if (names && typeof names === 'object') {
    for (const [k, v] of Object.entries(names)) {
      const code = normalizeColorCode(k);
      if (code !== NO_GROUP && typeof v === 'string' && v.trim()) show.groupNames[code] = v.trim();
    }
  }
  const deck = show.decks.find((d) => d.letter === deckLetter);
  const orders = get(data, 'ColorGroupOrders');
  if (orders && typeof orders === 'object') {
    const entries = Object.entries(orders).map(([k, v]) => [normalizeColorCode(k), Number(v)]).filter(([c, v]) => c !== NO_GROUP && Number.isFinite(v));
    entries.sort((a, b) => a[1] - b[1]);
    deck.groupOrder = sanitizeGroupOrder(entries.map(([c]) => c));
  }
  const locked = get(data, 'LockedColorGroups');
  if (Array.isArray(locked)) deck.lockedGroups = [...new Set(locked.map(normalizeColorCode))];
  const sorted = [...cues].filter((c) => typeof get(c, 'FilePath') === 'string')
    .sort((a, b) => (Number(get(a, 'SortOrder')) || 0) - (Number(get(b, 'SortOrder')) || 0));
  const used = new Set();
  for (const c of sorted) {
    let number = Number(get(c, 'Number'));
    if (!Number.isInteger(number) || number < 1 || used.has(number)) number = undefined;
    const duration = parseDotNetTime(get(c, 'Duration'));
    const out = parseDotNetTime(get(c, 'TrimOut'));
    const cue = createCue(deck, get(c, 'FilePath'), {
      ...(number ? { number } : {}),
      title: typeof get(c, 'Name') === 'string' && get(c, 'Name') ? get(c, 'Name') : titleFromPath(get(c, 'FilePath')),
      duration: duration > 0 ? duration : null,
      inPoint: Math.max(0, parseDotNetTime(get(c, 'TrimIn'))),
      outPoint: out > 0 ? out : null, // 00:00:00 = end in v4.38
      gainDb: Math.max(-60, Math.min(12, Number(get(c, 'GainDb')) || 0)),
      fadeIn: clampFade(parseDotNetTime(get(c, 'FadeIn'))),
      fadeOut: clampFade(parseDotNetTime(get(c, 'FadeOut'))),
      color: normalizeColorCode(get(c, 'ColorCode')),
    });
    used.add(cue.number);
    normalizeTrim(cue);
    deck.cues.push(cue);
  }
  deck.nextNumber = Math.max(1, ...deck.cues.map((c) => c.number + 1));
  orderByGroup(deck);
  return showToJSON(show);
}
