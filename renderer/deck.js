// One deck's UI + playback control.
import * as M from '../shared/model.js';
import { DeckEngine } from './deckEngine.js';
import { WaveformView } from './waveform.js';
import { $, toast, status, contextMenu, Vu } from './ui.js';

const api = window.mpac;

// Drag-to-edit settings for list cells
const DRAG_EDIT = {
  gain: { key: 'gainDb', perPx: 0.1, min: -60, max: 12, fmt: (v) => (v ? `${v > 0 ? '+' : ''}${v.toFixed(1)}` : '0'), label: 'Gain' },
  fin: { key: 'fadeIn', perPx: 0.02, min: 0, max: M.MAX_FADE, fmt: (v) => (v ? v.toFixed(1) : '–'), label: 'Fade in' },
  fout: { key: 'fadeOut', perPx: 0.02, min: 0, max: M.MAX_FADE, fmt: (v) => (v ? v.toFixed(1) : '–'), label: 'Fade out' },
};

export class DeckController {
  /** shell: the app-level services (see app.js) */
  constructor(letter, root, shell) {
    this.letter = letter;
    this.root = root;
    this.shell = shell;
    this.selectedId = null; // primary selection (shown in the waveform)
    this.selection = new Set(); // all selected cue ids
    this.anchorId = null; // for shift-click ranges
    this.parked = new Map(); // cueId → start position chosen while not loaded
    this.playToken = 0;
    this.loading = false;
    this.engine = new DeckEngine(letter, { onEnded: (cue, info) => this.handleEnded(cue, info) });
    shell.library.setSampleRate(this.engine.ctx.sampleRate);
    const q = (s) => $(s, root);
    this.q = q;
    this.el = {
      status: q('.deck-status'), nowCue: q('.now-cue'), nowTitle: q('.now-title'),
      elapsed: q('.t-elapsed'), remaining: q('.t-remaining'), play: q('.b-play'), loop: q('.b-loop'), follow: q('.b-follow'),
      fader: q('.vol-fader'), db: q('.vol-db'),
      list: q('.cue-list'), waveTitle: q('.wave-title'), inTime: q('.in-time'), outTime: q('.out-time'),
      device: q('.out-device'), channels: q('.out-channels'), mirror: q('.b-mirror'),
      selLabel: q('.sel-label'), fadeIn: q('.set-fadein'), fadeOut: q('.set-fadeout'), gain: q('.set-gain'), color: q('.set-color'),
    };
    this.vu = new Vu(q('.vu'));
    root.dataset.letter = letter;
    q('.deck-letter').textContent = letter;
    q('.dl').textContent = letter;
    this.waveform = new WaveformView(q('.wave'), {
      onSeek: (t) => this.seek(t),
      onSetIn: (t, live) => this.setIn(t, live),
      onSetOut: (t, live) => this.setOut(t, live),
      onSetFade: (which, sec, live) => this.setFade(which, sec, live),
    });
    this.bindUi();
    this.bindDragDrop();
  }

  get show() { return this.shell.app.show; }
  get model() { return this.show.decks.find((d) => d.letter === this.letter); }
  get selected() { return this.selectedId ? M.findCue(this.model, this.selectedId) : null; }
  get loadedIsSelected() { return !!this.engine.cue && this.engine.cue.id === this.selectedId; }
  /** Cues that batch edits apply to (the selection, in list order). */
  get targets() { return this.model.cues.filter((c) => this.selection.has(c.id)); }
  settings() { return this.show.settings; }
  dirty() { this.shell.markDirty(); }

  bindUi() {
    const q = this.q;
    this.root.addEventListener('pointerdown', () => this.shell.focusDeck(this.letter), { capture: true });
    q('.b-play').onclick = () => this.togglePlay();
    q('.b-stop').onclick = () => this.stop();
    q('.b-fade').onclick = () => this.fadeOut();
    q('.b-home').onclick = () => this.seek(this.selected?.inPoint ?? 0);
    q('.b-back').onclick = () => this.jump(-this.settings().jumpStep);
    q('.b-fwd').onclick = () => this.jump(this.settings().jumpStep);
    q('.b-back5').onclick = () => this.jump(-this.settings().jumpStep * 5);
    q('.b-fwd5').onclick = () => this.jump(this.settings().jumpStep * 5);
    q('.b-loop').onclick = () => this.toggleLoop();
    q('.b-follow').onclick = () => { this.model.autoFollow = !this.model.autoFollow; this.refreshToggles(); this.dirty(); };
    q('.b-setin').onclick = () => this.setIn(this.displayPosition(), false);
    q('.b-setout').onclick = () => this.setOut(this.displayPosition(), false);
    q('.b-clrin').onclick = () => this.clearIn();
    q('.b-clrout').onclick = () => this.clearOut();
    q('.b-zoomin').onclick = () => this.waveform.zoom(0.5, this.displayPosition());
    q('.b-zoomout').onclick = () => this.waveform.zoom(2, this.displayPosition());
    q('.b-zoomfit').onclick = () => this.waveform.zoomFit();
    q('.b-add').onclick = () => this.addFromDialog();
    q('.b-remove').onclick = () => this.removeSelected();
    q('.b-up').onclick = () => this.nudge(-1);
    q('.b-down').onclick = () => this.nudge(1);
    q('.b-selall').onclick = () => this.selectAll();
    q('.b-groups').onclick = () => this.shell.showGroupsDialog();
    this.el.mirror.onclick = () => this.shell.showMirrorDialog(this);

    const fader = this.el.fader;
    fader.value = this.model.volume;
    fader.addEventListener('input', () => { this.model.volume = Number(fader.value); this.applyVolume(); this.dirty(); });
    fader.addEventListener('dblclick', () => { fader.value = 0.8; fader.dispatchEvent(new Event('input')); });

    const timeField = (input, apply) => {
      input.addEventListener('change', () => {
        const t = M.parseTime(input.value);
        if (Number.isFinite(t)) apply(t);
        this.refreshCueEditor();
      });
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') input.blur();
        if (e.key === 'Escape') { this.refreshCueEditor(); input.blur(); }
      });
    };
    // Typed IN/OUT apply to every selected cue (clamped per cue).
    timeField(this.el.inTime, (t) => this.batch((c) => M.setIn(c, t), true));
    timeField(this.el.outTime, (t) => this.batch((c) => M.setOut(c, t), true));

    const numField = (input, key, lo, hi) => {
      input.addEventListener('change', () => {
        const v = Number(input.value);
        if (input.value !== '' && Number.isFinite(v)) this.batch((c) => { c[key] = Math.max(lo, Math.min(hi, v)); }, key === 'gainDb' || key.startsWith('fade'));
        this.refreshCueEditor();
      });
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter') input.blur(); });
    };
    numField(this.el.fadeIn, 'fadeIn', 0, M.MAX_FADE);
    numField(this.el.fadeOut, 'fadeOut', 0, M.MAX_FADE);
    numField(this.el.gain, 'gainDb', -60, 12);

    this.el.color.addEventListener('change', () => this.setColor(this.el.color.value));

    this.el.device.addEventListener('change', () => this.chooseOutput(this.el.device.value));
    this.el.channels.addEventListener('change', () => {
      this.model.output.channelOffset = Number(this.el.channels.value) || 0;
      this.engine.setChannelOffset(this.model.output.channelOffset);
      this.dirty();
    });
  }

  /** Applies fn to every target cue; refreshes playback if the loaded cue changed. */
  batch(fn, affectsPlayback) {
    const cues = this.targets;
    if (!cues.length) return;
    for (const c of cues) { fn(c); M.normalizeTrim(c); }
    for (const c of cues) {
      const parked = this.parked.get(c.id);
      if (parked != null) this.parked.set(c.id, M.clampToRange(c, parked));
    }
    if (affectsPlayback && this.engine.cue && cues.includes(this.engine.cue)) this.afterLoadedCueChanged();
    for (const c of cues) this.updateRow(c);
    this.refreshCueEditor();
    this.dirty();
  }

  // ------------------------------------------------------------ list
  renderList() {
    const list = this.el.list;
    const deck = this.model;
    const scroll = list.scrollTop;
    list.textContent = '';
    if (!deck.cues.length) {
      const e = document.createElement('div');
      e.className = 'empty';
      const icon = document.createElement('div'); icon.className = 'empty-icon'; icon.textContent = '⇣';
      const t = document.createElement('div'); t.className = 'empty-title'; t.textContent = `Deck ${this.letter} is empty`;
      const p = document.createElement('div'); p.textContent = 'Drag audio files or a folder here, or:';
      const btns = document.createElement('div'); btns.className = 'empty-btns';
      const add = document.createElement('button'); add.className = 'primary'; add.textContent = '+ Add audio files…'; add.onclick = () => this.addFromDialog();
      btns.appendChild(add);
      if (api.isWeb) {
        const libBtn = document.createElement('button'); libBtn.textContent = '📚 From the Song Library'; libBtn.onclick = () => window.mpacLibrary?.open('all');
        btns.appendChild(libBtn);
      }
      e.append(icon, t, p, btns);
      list.appendChild(e);
    }
    const grouped = M.deckUsesGroups(deck);
    let last;
    for (const cue of deck.cues) {
      if (grouped && cue.color !== last) {
        last = cue.color;
        list.appendChild(this.buildGroupHeader(cue.color));
      }
      list.appendChild(this.buildRow(cue));
    }
    list.scrollTop = scroll;
    this.refreshRowStates();
  }

  buildGroupHeader(code) {
    const deck = this.model;
    const h = document.createElement('div');
    const locked = M.isGroupLocked(deck, code);
    h.className = `group-head${locked ? ' locked' : ''}`;
    h.dataset.color = code;
    h.style.setProperty('--gc', code === M.NO_GROUP ? '#8a93a0' : code);
    h.draggable = true;
    const name = document.createElement('span');
    name.textContent = M.groupName(this.show, code);
    const count = document.createElement('span');
    count.className = 'g-count';
    const n = deck.cues.filter((c) => c.color === code).length;
    count.textContent = `${n} cue${n === 1 ? '' : 's'}`;
    const lock = document.createElement('button');
    lock.className = 'g-lock';
    lock.textContent = locked ? '🔒' : '🔓';
    lock.title = locked ? 'Locked — click to unlock' : 'Click to lock this group';
    lock.onclick = (e) => { e.stopPropagation(); M.setLocked(deck, code, !locked); this.renderList(); this.dirty(); };
    h.append(name, count, lock);
    h.addEventListener('click', (e) => {
      if (e.target === lock) return;
      const ids = deck.cues.filter((c) => c.color === code).map((c) => c.id);
      if (!ids.length) return;
      if (e.ctrlKey || e.metaKey || e.shiftKey) ids.forEach((id) => this.selection.add(id));
      else { this.selection = new Set(ids); this.selectedId = ids[0]; this.anchorId = ids[0]; }
      this.afterSelect();
    });
    return h;
  }

  buildRow(cue) {
    const row = document.createElement('div');
    row.className = 'cue-row';
    row.dataset.id = cue.id;
    row.draggable = true;
    const swatch = document.createElement('span'); swatch.className = 'swatch';
    const cells = ['c-num', 'c-title', 'c-range', 'c-gain', 'c-fin', 'c-fout', 'c-dur', 'c-flags'].map((cls) => {
      const s = document.createElement('span'); s.className = cls; return s;
    });
    row.append(swatch, ...cells);
    this.fillRow(row, cue);

    row.addEventListener('click', (e) => this.clickRow(cue.id, e));
    row.addEventListener('dblclick', (e) => {
      if (e.target.closest('.c-num')) this.editNumber(row, cue);
      else if (e.target.closest('.c-title')) this.editTitle(row, cue);
      else {
        const cell = e.target.closest('.c-gain,.c-fin,.c-fout');
        if (cell) this.editValueCell(cell, cue);
      }
    });
    row.addEventListener('contextmenu', (e) => { e.preventDefault(); this.rowMenu(cue, e); });
    for (const kind of ['gain', 'fin', 'fout']) {
      row.querySelector(`.c-${kind}`).addEventListener('pointerdown', (e) => this.startDragEdit(e, row, cue, kind));
    }
    return row;
  }

  fillRow(row, cue) {
    const [swatch, num, title, range, gain, fin, fout, dur, flags] = row.children;
    swatch.style.background = cue.color === M.NO_GROUP ? 'transparent' : cue.color;
    num.textContent = `${this.letter}${cue.number}`;
    title.textContent = cue.title;
    title.title = cue.missing ? `MISSING: ${cue.path}` : cue.path;
    const out = M.effectiveOut(cue);
    const trimmed = cue.inPoint > 0 || cue.outPoint != null;
    range.textContent = trimmed ? `${M.formatTime(cue.inPoint, false)}→${M.formatTime(out, false)}` : '';
    gain.textContent = DRAG_EDIT.gain.fmt(cue.gainDb);
    gain.title = 'Gain (dB) — drag up/down, double-click to type';
    fin.textContent = DRAG_EDIT.fin.fmt(cue.fadeIn);
    fin.title = 'Fade in (s) — drag up/down, double-click to type';
    fout.textContent = DRAG_EDIT.fout.fmt(cue.fadeOut);
    fout.title = 'Fade out (s) — drag up/down, double-click to type';
    dur.textContent = cue.duration ? M.formatTime(Number.isFinite(out) ? out - cue.inPoint : cue.duration, false) : (cue.missing ? '' : '…');
    flags.textContent = cue.loop ? '⟲' : '';
    row.classList.toggle('missing', !!cue.missing);
    if (cue.missing || cue.loadError) {
      const b = document.createElement('button');
      b.textContent = 'Relink';
      b.style.padding = '1px 4px';
      b.title = cue.loadError || 'File missing';
      b.onclick = (e) => { e.stopPropagation(); this.relink(cue); };
      flags.appendChild(b);
    }
  }

  rowEl(id) { return this.el.list.querySelector(`.cue-row[data-id="${CSS.escape(id)}"]`); }

  updateRow(cue) {
    const row = this.rowEl(cue.id);
    if (row) this.fillRow(row, cue);
  }

  refreshRowStates() {
    const loadedId = this.engine.cue?.id;
    const multi = this.selection.size > 1;
    for (const row of this.el.list.querySelectorAll('.cue-row')) {
      const id = row.dataset.id;
      row.classList.toggle('selected', id === this.selectedId);
      row.classList.toggle('multi', multi && this.selection.has(id) && id !== this.selectedId);
      row.classList.toggle('playing', id === loadedId && this.engine.state === 'playing');
      row.classList.toggle('paused', id === loadedId && this.engine.state === 'paused');
    }
  }

  inlineEdit(cell, initial, onCommit, { type = 'text', width } = {}) {
    const input = document.createElement('input');
    input.type = type;
    if (type === 'number') input.step = 'any';
    input.value = initial;
    if (width) input.style.width = width;
    cell.textContent = '';
    cell.appendChild(input);
    input.focus(); input.select();
    let done = false;
    const finish = (commit) => {
      if (done) return; done = true;
      onCommit(commit ? input.value : null);
    };
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') finish(true);
      if (e.key === 'Escape') finish(false);
    });
    input.addEventListener('blur', () => finish(true));
    input.addEventListener('pointerdown', (e) => e.stopPropagation());
  }

  editNumber(row, cue) {
    this.inlineEdit(row.querySelector('.c-num'), cue.number, (v) => {
      if (v != null && Number(v) !== cue.number) {
        try { M.renumberCue(this.model, cue.id, Number(v)); this.dirty(); } catch (err) { toast(err.message, 'warn'); }
      }
      this.fillRow(row, cue);
    }, { type: 'number' });
  }

  editTitle(row, cue) {
    this.inlineEdit(row.querySelector('.c-title'), cue.title, (v) => {
      const t = v?.trim();
      if (t && t !== cue.title) { cue.title = t; this.dirty(); this.refreshNow(true); }
      this.fillRow(row, cue);
      this.refreshCueEditor();
    }, { width: '100%' });
  }

  editValueCell(cell, cue) {
    const kind = cell.classList.contains('c-gain') ? 'gain' : cell.classList.contains('c-fin') ? 'fin' : 'fout';
    const spec = DRAG_EDIT[kind];
    if (!this.selection.has(cue.id)) this.selectOnly(cue.id);
    this.inlineEdit(cell, cue[spec.key], (v) => {
      const n = Number(v);
      if (v != null && v !== '' && Number.isFinite(n)) this.batch((c) => { c[spec.key] = Math.max(spec.min, Math.min(spec.max, n)); }, true);
      else this.updateRow(cue);
    }, { type: 'number' });
  }

  /** Click-drag up/down on Gain / Fade cells to slide values (all selected cues move together). */
  startDragEdit(e, row, cue, kind) {
    if (e.button !== 0 || e.detail > 1) return;
    const spec = DRAG_EDIT[kind];
    const cell = e.currentTarget;
    row.draggable = false; // don't start a row drag
    const targets = this.selection.has(cue.id) ? this.targets : [cue];
    const start = new Map(targets.map((c) => [c.id, c[spec.key]]));
    const x0 = e.clientX, y0 = e.clientY;
    let active = false;
    cell.setPointerCapture(e.pointerId);
    const move = (ev) => {
      const dx = ev.clientX - x0, dy = ev.clientY - y0;
      if (!active && Math.abs(dx) + Math.abs(dy) < 4) return;
      if (!active) {
        active = true;
        if (!this.selection.has(cue.id)) this.selectOnly(cue.id);
        for (const c of targets) this.rowEl(c.id)?.querySelector(`.c-${kind}`)?.classList.add('dragedit');
      }
      const fine = ev.shiftKey ? 0.2 : 1;
      const delta = (dx - dy) * spec.perPx * fine;
      for (const c of targets) {
        const v = Math.max(spec.min, Math.min(spec.max, start.get(c.id) + delta));
        c[spec.key] = Math.round(v * 100) / 100;
        const r = this.rowEl(c.id);
        if (r) r.querySelector(`.c-${kind}`).textContent = spec.fmt(c[spec.key]);
      }
      status(`Sliding ${spec.label.toLowerCase()} on ${targets.length} cue${targets.length > 1 ? 's' : ''}: ${spec.fmt(targets[0][spec.key])}`);
      this.refreshCueEditor();
    };
    const up = () => {
      cell.removeEventListener('pointermove', move);
      cell.removeEventListener('pointerup', up);
      cell.removeEventListener('pointercancel', up);
      row.draggable = true;
      if (!active) return;
      this.suppressClick = true;
      setTimeout(() => { this.suppressClick = false; }, 0);
      for (const c of targets) this.rowEl(c.id)?.querySelector(`.c-${kind}`)?.classList.remove('dragedit');
      if (this.engine.cue && targets.includes(this.engine.cue)) this.afterLoadedCueChanged();
      this.dirty();
    };
    cell.addEventListener('pointermove', move);
    cell.addEventListener('pointerup', up);
    cell.addEventListener('pointercancel', up);
  }

  rowMenu(cue, e) {
    if (!this.selection.has(cue.id)) this.selectOnly(cue.id);
    const n = this.selection.size;
    const deck = this.model;
    const items = [
      { label: `Play ${this.letter}${cue.number} from IN`, run: () => { this.selectOnly(cue.id); this.play({ fromIn: true }); }, disabled: !!cue.missing },
      'sep',
      { header: n > 1 ? `Group for ${n} cues` : 'Group' },
      ...M.GROUPS.map((g) => ({ label: M.groupName(this.show, g.code) + (M.isGroupLocked(deck, g.code) ? ' 🔒' : ''), swatch: g.code, run: () => this.setColor(g.code) })),
      { label: 'No Group', swatch: 'none', run: () => this.setColor(M.NO_GROUP) },
      { label: M.isGroupLocked(deck, cue.color) ? `Unlock “${M.groupName(this.show, cue.color)}”` : `Lock “${M.groupName(this.show, cue.color)}”`, run: () => { M.setLocked(deck, cue.color, !M.isGroupLocked(deck, cue.color)); this.renderList(); this.dirty(); } },
      { label: 'Name Groups…', run: () => this.shell.showGroupsDialog() },
      'sep',
      { label: cue.loop ? 'Loop off' : 'Loop on', run: () => this.toggleLoop() },
      { label: 'Move Up', run: () => this.nudge(-1) },
      { label: 'Move Down', run: () => this.nudge(1) },
      { label: 'Relink file…', run: () => this.relink(cue) },
      { label: n > 1 ? `Remove ${n} cues` : 'Remove', run: () => this.removeSelected() },
    ];
    contextMenu(e.clientX, e.clientY, items);
  }

  // ------------------------------------------------------------ selection
  clickRow(id, e) {
    if (e.target.closest('input,button')) return;
    if (this.suppressClick) { this.suppressClick = false; return; } // the click that ends a value drag
    if (e.shiftKey && this.anchorId) {
      const cues = this.model.cues;
      const a = cues.findIndex((c) => c.id === this.anchorId);
      const b = cues.findIndex((c) => c.id === id);
      if (a >= 0 && b >= 0) {
        const [lo, hi] = a < b ? [a, b] : [b, a];
        this.selection = new Set(cues.slice(lo, hi + 1).map((c) => c.id));
        this.setPrimary(id);
        return;
      }
    }
    if (e.ctrlKey || e.metaKey) {
      if (this.selection.has(id) && this.selection.size > 1) {
        this.selection.delete(id);
        if (this.selectedId === id) this.setPrimary([...this.selection][0]);
        else this.afterSelect();
      } else {
        this.selection.add(id);
        this.anchorId = id;
        this.setPrimary(id);
      }
      return;
    }
    this.select(id);
  }

  selectOnly(id) { this.select(id, { scroll: false }); }

  select(id, { scroll = true } = {}) {
    if (!id || !M.findCue(this.model, id)) { this.selectedId = null; this.selection.clear(); this.afterSelect(); return; }
    this.selection = new Set([id]);
    this.anchorId = id;
    this.setPrimary(id, scroll);
  }

  /** Makes `id` the cue shown in the waveform without changing the multi-selection. */
  setPrimary(id, scroll = true) {
    this.selectedId = id;
    this.selection.add(id);
    const cue = this.selected;
    // Idle deck: selecting arms the cue. While playing, selection only changes what you edit.
    if (this.engine.state !== 'playing' && this.engine.cue && this.engine.cue.id !== id) this.engine.unload();
    if (cue && !cue.missing) this.shell.library.load(cue.path).then(() => this.refreshCueEditor()).catch((err) => this.markLoadError(cue, err));
    this.afterSelect();
    if (scroll) this.rowEl(id)?.scrollIntoView({ block: 'nearest' });
  }

  selectAll() {
    const cues = this.model.cues;
    if (!cues.length) return;
    this.selection = new Set(cues.map((c) => c.id));
    if (!this.selectedId) this.setPrimary(cues[0].id);
    else this.afterSelect();
  }

  afterSelect() {
    this.shell.updatePins();
    this.refreshRowStates();
    this.refreshCueEditor();
    this.refreshNow(true);
  }

  selectRelative(delta) {
    const cues = this.model.cues;
    if (!cues.length) return;
    let i = cues.findIndex((c) => c.id === this.selectedId);
    i = i < 0 ? (delta > 0 ? 0 : cues.length - 1) : Math.max(0, Math.min(cues.length - 1, i + delta));
    this.select(cues[i].id);
  }

  refreshToggles() {
    this.el.loop.classList.toggle('on', !!this.selected?.loop);
    this.el.follow.classList.toggle('on', !!this.model.autoFollow);
  }

  refreshCueEditor() {
    const cue = this.selected;
    const targets = this.targets;
    const disabled = !cue;
    for (const el of [this.el.inTime, this.el.outTime, this.el.fadeIn, this.el.fadeOut, this.el.gain, this.el.color]) el.disabled = disabled;
    this.el.waveTitle.textContent = cue ? `${this.letter}${cue.number} · ${cue.title}` : '—';
    this.refreshToggles();
    this.el.selLabel.textContent = !cue ? 'No cue selected' : targets.length > 1 ? `${targets.length} cues selected — changes apply to all` : `${this.letter}${cue.number} settings`;
    this.populateColorSelect();
    if (!cue) {
      for (const el of [this.el.inTime, this.el.outTime, this.el.fadeIn, this.el.fadeOut, this.el.gain]) el.value = '';
      this.el.color.value = '';
      this.el.color.options[0].textContent = '—';
      this.waveform.setCue(null, null, null, 'No cue selected');
      return;
    }
    const same = (fn) => { const v = fn(targets[0] || cue); return targets.every((c) => fn(c) === v) ? v : null; };
    const show = (el, v, fmt) => {
      if (document.activeElement === el) return;
      el.value = v == null ? '' : fmt(v);
      el.placeholder = v == null ? 'mixed' : '';
      el.classList.toggle('mixed', v == null);
    };
    show(this.el.inTime, same((c) => c.inPoint), (v) => M.formatTime(v));
    show(this.el.outTime, same((c) => M.effectiveOut(c)), (v) => M.formatTime(v));
    show(this.el.fadeIn, same((c) => c.fadeIn), (v) => +v.toFixed(2));
    show(this.el.fadeOut, same((c) => c.fadeOut), (v) => +v.toFixed(2));
    show(this.el.gain, same((c) => c.gainDb), (v) => +v.toFixed(2));
    const color = same((c) => c.color);
    this.el.color.options[0].textContent = '(mixed)';
    this.el.color.value = color ?? '';
    const info = cue.missing ? null : this.shell.library.getInfo(cue.path);
    const msg = cue.missing ? 'Audio file missing — click Relink in the list' : cue.loadError ? `Cannot load: ${cue.loadError}` : 'Loading waveform…';
    this.waveform.setCue(cue, info, info ? this.shell.library.getCachedBuffer(cue.path) : null, msg);
  }

  populateColorSelect() {
    const sel = this.el.color;
    const key = JSON.stringify(this.show.groupNames) + this.model.lockedGroups.join();
    if (sel.dataset.key === key) return;
    sel.dataset.key = key;
    sel.textContent = '';
    const mixed = document.createElement('option'); mixed.value = ''; mixed.textContent = '(mixed)'; mixed.disabled = true; mixed.hidden = true;
    sel.appendChild(mixed);
    for (const g of [...M.GROUPS.map((x) => x.code), M.NO_GROUP]) {
      const o = document.createElement('option');
      o.value = g;
      o.textContent = `${g === M.NO_GROUP ? '○' : '●'} ${M.groupName(this.show, g)}${M.isGroupLocked(this.model, g) ? ' 🔒' : ''}`;
      if (g !== M.NO_GROUP) o.style.color = g;
      sel.appendChild(o);
    }
  }

  setColor(code) {
    const ids = this.targets.map((c) => c.id);
    if (!ids.length) return;
    const r = M.setCueColor(this.model, ids, code);
    if (r.blocked) toast(`${r.blocked} cue${r.blocked > 1 ? 's were' : ' was'} not moved because a group is locked.`, 'warn');
    if (r.changed) { this.renderList(); this.dirty(); }
    this.refreshCueEditor();
  }

  nudge(delta) {
    const ids = this.targets.map((c) => c.id);
    if (!ids.length) return;
    const before = this.model.cues.map((c) => c.id).join();
    M.nudgeCues(this.model, ids, delta);
    if (this.model.cues.map((c) => c.id).join() !== before) { this.renderList(); this.dirty(); }
    this.rowEl(this.selectedId)?.scrollIntoView({ block: 'nearest' });
  }

  markLoadError(cue, err) {
    cue.loadError = err.message;
    this.updateRow(cue);
    if (cue.id === this.selectedId) this.refreshCueEditor();
  }

  // ------------------------------------------------------------ transport
  displayPosition() {
    const cue = this.selected;
    if (!cue) return 0;
    if (this.loadedIsSelected) return this.engine.position();
    return this.parked.get(cue.id) ?? cue.inPoint;
  }

  async play({ fromIn = false, fadeIn = 0 } = {}) {
    const cue = this.selected;
    if (!cue) { toast(`Deck ${this.letter}: select a cue first`, 'warn'); return false; }
    if (cue.missing) { toast(`${this.letter}${cue.number} “${cue.title}” is missing. Relink it first.`, 'error'); return false; }
    const token = ++this.playToken;
    let buffer = this.shell.library.getCachedBuffer(cue.path);
    if (!buffer) {
      this.loading = true;
      this.refreshNow(true);
      try { buffer = await this.shell.library.load(cue.path); } catch (err) {
        this.loading = false;
        this.markLoadError(cue, err);
        toast(`Cannot play ${this.letter}${cue.number}: ${err.message}`, 'error');
        return false;
      }
      this.loading = false;
      if (token !== this.playToken) return false; // superseded by another command
    }
    this.shell.syncDuration(cue, buffer.duration);
    let pos;
    if (fromIn) pos = cue.inPoint;
    else if (this.loadedIsSelected && this.engine.state === 'paused') pos = this.engine.pausedAt;
    else pos = this.parked.get(cue.id) ?? cue.inPoint;
    this.parked.delete(cue.id);
    this.engine.play(cue, buffer, pos, fadeIn);
    this.applyVolume();
    this.refreshRowStates();
    this.refreshNow(true);
    this.shell.pushAppState();
    api.log(`Deck ${this.letter} play ${this.letter}${cue.number} "${cue.title}" from ${pos.toFixed(2)}s`);
    return true;
  }

  togglePlay() {
    if (this.engine.state === 'playing') this.pause();
    else this.play();
  }

  pause() {
    this.playToken++;
    this.engine.pause();
    this.refreshRowStates(); this.refreshNow(true); this.shell.pushAppState();
  }

  stop() {
    this.playToken++;
    const cue = this.engine.cue;
    this.engine.stop();
    if (cue) this.parked.delete(cue.id);
    this.refreshRowStates(); this.refreshNow(true); this.shell.pushAppState();
  }

  fadeOut(sec = this.settings().fadeOutSec) {
    this.playToken++;
    if (this.engine.state !== 'playing') { this.stop(); return; }
    this.engine.fadeOut(sec);
    this.refreshNow(true);
  }

  handleEnded(cue, info) {
    this.refreshRowStates();
    this.refreshNow(true);
    this.shell.pushAppState();
    api.log(`Deck ${this.letter} ${info?.faded ? 'faded out' : 'ended'} ${cue ? `${this.letter}${cue.number}` : ''}`);
    if (!cue) return;
    const cues = this.model.cues;
    const i = cues.findIndex((c) => c.id === cue.id);
    const next = i >= 0 ? cues.slice(i + 1).find((c) => !c.missing) : null;
    // Auto-follow: a cue that reached its end (not faded/stopped by the operator) starts the next one.
    if (!info?.faded && this.model.autoFollow && next) {
      this.select(next.id);
      this.play({ fromIn: true });
      return;
    }
    if (this.settings().autoAdvance !== false && cue.id === this.selectedId && next) this.select(next.id);
  }

  seek(t) {
    const cue = this.selected;
    if (!cue) return;
    const pos = M.clampToRange(cue, t);
    if (this.loadedIsSelected) this.engine.seek(pos);
    else this.parked.set(cue.id, pos);
    this.refreshNow(true);
  }

  jump(delta) { this.seek(this.displayPosition() + delta); }

  // ------------------------------------------------------------ IN / OUT / fades / loop (primary cue)
  setIn(t, live) {
    const cue = this.selected;
    if (!cue) return;
    M.setIn(cue, t);
    this.afterTrimChange(cue, live);
  }

  setOut(t, live) {
    const cue = this.selected;
    if (!cue) return;
    M.setOut(cue, t);
    this.afterTrimChange(cue, live);
  }

  setFade(which, sec, live) {
    const cue = this.selected;
    if (!cue) return;
    const span = M.effectiveOut(cue) - cue.inPoint;
    const v = Math.round(Math.max(0, Math.min(M.MAX_FADE, span, sec)) * 100) / 100;
    if (which === 'in') cue.fadeIn = v; else cue.fadeOut = v;
    if (!live && this.loadedIsSelected) this.afterLoadedCueChanged();
    this.updateRow(cue);
    this.refreshCueEditor();
    if (!live) this.dirty();
  }

  clearIn() { const c = this.selected; if (c) { M.clearIn(c); this.afterTrimChange(c, false); } }
  clearOut() { const c = this.selected; if (c) { M.clearOut(c); this.afterTrimChange(c, false); } }

  afterTrimChange(cue, live) {
    const parkedPos = this.parked.get(cue.id);
    if (parkedPos != null) this.parked.set(cue.id, M.clampToRange(cue, parkedPos));
    if (!live && this.engine.cue === cue) this.afterLoadedCueChanged();
    this.updateRow(cue);
    this.refreshCueEditor();
    if (!live) this.dirty();
  }

  /** The cue that is loaded in the engine was edited: apply the change to playback. */
  afterLoadedCueChanged() {
    const cue = this.engine.cue;
    if (!cue) return;
    if (this.engine.state === 'playing') {
      const pos = this.engine.position();
      if (!cue.loop && pos >= M.effectiveOut(cue)) this.engine.fadeOut(0.05);
      else this.engine.reschedule();
    } else {
      this.engine.pausedAt = M.clampToRange(cue, this.engine.pausedAt);
    }
  }

  toggleLoop() {
    const targets = this.targets;
    if (!targets.length) return;
    const on = !this.selected?.loop;
    this.batch((c) => { c.loop = on; }, true);
  }

  applyVolume() {
    const g = M.faderToGain(this.model.volume);
    this.engine.setVolume(g);
    this.el.db.textContent = M.gainToDbString(g);
  }

  // ------------------------------------------------------------ adding / removing
  async addFromDialog() {
    const paths = await api.chooseAudioFiles();
    if (paths.length) this.addPaths(paths);
  }

  addPaths(paths, index, color = M.NO_GROUP) {
    if (!paths.length) return [];
    const created = M.addCues(this.model, paths, index, color);
    this.renderList();
    if (!this.selectedId) this.select(created[0].id);
    this.shell.analysis.add(created.map((c) => c.path));
    this.dirty();
    status(`Added ${created.length} cue${created.length > 1 ? 's' : ''} to deck ${this.letter}`);
    return created;
  }

  removeSelected() {
    const targets = this.targets;
    if (!targets.length) return;
    const playing = targets.find((c) => this.engine.cue?.id === c.id && this.engine.state === 'playing');
    const what = targets.length > 1 ? `${targets.length} cues` : `${this.letter}${targets[0].number} “${targets[0].title}”`;
    if (playing && !window.confirm(`${this.letter}${playing.number} is playing. Stop it and remove ${what}?`)) return;
    const locked = targets.filter((c) => M.isGroupLocked(this.model, c.color));
    if (locked.length) { toast(`${locked.length} selected cue${locked.length > 1 ? 's are' : ' is'} in a locked group and can't be removed.`, 'warn'); return; }
    if (targets.length > 1 && !playing && !window.confirm(`Remove ${what} from deck ${this.letter}?`)) return;
    if (targets.some((c) => this.engine.cue?.id === c.id)) this.engine.unload();
    const cues = this.model.cues;
    const firstIdx = cues.findIndex((c) => c.id === targets[0].id);
    for (const c of targets) { M.removeCue(this.model, c.id); this.parked.delete(c.id); }
    const next = cues[firstIdx] || cues[firstIdx - 1];
    this.selectedId = null;
    this.selection.clear();
    this.renderList();
    if (next) this.select(next.id); else this.afterSelect();
    this.dirty();
    status(`Removed ${what}. (Cue numbers are not reused.)`);
  }

  async relink(cue) {
    const p = await api.relinkFile(cue.path);
    if (!p) return;
    this.shell.library.forget(cue.path);
    cue.path = p;
    cue.missing = false;
    cue.loadError = undefined;
    cue.duration = null;
    this.shell.analysis.add([p]);
    this.updateRow(cue);
    if (cue.id === this.selectedId) this.setPrimary(cue.id, false);
    this.dirty();
  }

  // ------------------------------------------------------------ drag & drop
  bindDragDrop() {
    const list = this.el.list;
    const root = this.root;
    let fileDepth = 0;
    const types = (e) => [...(e.dataTransfer?.types || [])];
    const isFiles = (e) => types(e).includes('Files');
    const isCue = (e) => types(e).includes('application/x-mpac-cue');
    const isGroup = (e) => types(e).includes('application/x-mpac-group');
    const clearMarks = () => list.querySelectorAll('.drop-before,.drop-after').forEach((r) => r.classList.remove('drop-before', 'drop-after'));
    /** Where a drop lands: index in the cue list + the group it joins. */
    const dropTarget = (e) => {
      const cues = this.model.cues;
      const els = [...list.querySelectorAll('.cue-row,.group-head')];
      for (const el of els) {
        const r = el.getBoundingClientRect();
        if (e.clientY > r.bottom) continue;
        if (el.classList.contains('group-head')) {
          const color = el.dataset.color;
          const index = cues.findIndex((c) => c.color === color);
          return { index, color, el, before: true, header: true };
        }
        const i = cues.findIndex((c) => c.id === el.dataset.id);
        const before = e.clientY < r.top + r.height / 2;
        return { index: before ? i : i + 1, color: cues[i].color, el, before };
      }
      const lastCue = cues[cues.length - 1];
      return { index: cues.length, color: lastCue ? lastCue.color : M.NO_GROUP, el: els[els.length - 1], before: false };
    };

    list.addEventListener('dragstart', (e) => {
      const head = e.target.closest?.('.group-head');
      if (head) {
        e.dataTransfer.setData('application/x-mpac-group', JSON.stringify({ deck: this.letter, color: head.dataset.color }));
        e.dataTransfer.effectAllowed = 'move';
        return;
      }
      const row = e.target.closest?.('.cue-row');
      if (!row) return;
      const id = row.dataset.id;
      const ids = this.selection.has(id) ? this.targets.map((c) => c.id) : [id];
      e.dataTransfer.setData('application/x-mpac-cue', JSON.stringify({ deck: this.letter, ids }));
      e.dataTransfer.effectAllowed = 'move';
      for (const i of ids) this.rowEl(i)?.classList.add('dragging');
    });
    list.addEventListener('dragend', () => { list.querySelectorAll('.dragging').forEach((r) => r.classList.remove('dragging')); clearMarks(); });

    list.addEventListener('dragover', (e) => {
      if (!isCue(e) && !isFiles(e) && !isGroup(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = isFiles(e) ? 'copy' : 'move';
      clearMarks();
      const d = dropTarget(e);
      if (isGroup(e)) {
        const head = d.el?.classList.contains('group-head') ? d.el : null;
        head?.classList.add('drop-before');
        return;
      }
      if (d.el) d.el.classList.add(d.header || d.before ? 'drop-before' : 'drop-after');
    });
    list.addEventListener('dragleave', (e) => { if (!list.contains(e.relatedTarget)) clearMarks(); });
    list.addEventListener('drop', async (e) => {
      e.preventDefault();
      clearMarks();
      const d = dropTarget(e);
      if (isGroup(e)) {
        let data; try { data = JSON.parse(e.dataTransfer.getData('application/x-mpac-group')); } catch { return; }
        if (data.deck !== this.letter) return;
        const target = d.header ? d.el.dataset.color : d.color;
        if (target !== data.color) { M.moveGroup(this.model, data.color, target); this.renderList(); this.dirty(); status('Group order updated'); }
        return;
      }
      if (isCue(e)) {
        let data; try { data = JSON.parse(e.dataTransfer.getData('application/x-mpac-cue')); } catch { return; }
        if (data.deck !== this.letter) { toast('Cues can only be moved within their own deck.', 'warn'); return; }
        const grouped = M.deckUsesGroups(this.model);
        const r = M.moveCues(this.model, data.ids, d.index, grouped ? d.color : undefined);
        if (!r.ok) { toast(r.reason, 'warn'); return; }
        this.renderList(); this.dirty();
        return;
      }
      e.stopPropagation();
      fileDepth = 0; root.classList.remove('file-over');
      await this.dropFiles(e, d.index, M.deckUsesGroups(this.model) ? d.color : M.NO_GROUP);
    });

    // Files dropped anywhere else on the deck go to the end of the list.
    root.addEventListener('dragenter', (e) => { if (isFiles(e)) { fileDepth++; root.classList.add('file-over'); } });
    root.addEventListener('dragleave', (e) => { if (isFiles(e) && --fileDepth <= 0) { fileDepth = 0; root.classList.remove('file-over'); } });
    root.addEventListener('dragover', (e) => { if (isFiles(e)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } });
    root.addEventListener('drop', async (e) => {
      if (!isFiles(e)) return;
      e.preventDefault();
      fileDepth = 0; root.classList.remove('file-over');
      await this.dropFiles(e);
    });
  }

  async dropFiles(e, index, color) {
    const paths = api.pathsForDrop
      ? await api.pathsForDrop(e.dataTransfer)
      : [...e.dataTransfer.files].map((f) => api.pathForFile(f)).filter(Boolean);
    if (!paths.length) { toast(api.isWeb ? 'No audio found in that drop. In Safari / Firefox drop the audio files themselves (not a folder).' : 'Could not read the dropped files.', 'warn'); return; }
    const audio = await api.expandAudioPaths(paths);
    if (!audio.length) { toast('No supported audio files in that drop (MP3, WAV, AIFF, M4A, AAC, FLAC, OGG).', 'warn'); return; }
    this.addPaths(audio, index, color);
  }

  // ------------------------------------------------------------ output devices
  populateOutputs() {
    const sel = this.el.device;
    const want = this.model.output;
    sel.textContent = '';
    for (const d of this.shell.app.outputs) {
      const o = document.createElement('option');
      o.value = d.deviceId; o.textContent = d.label;
      sel.appendChild(o);
    }
    if (![...sel.options].some((o) => o.value === want.deviceId)) {
      const o = document.createElement('option');
      o.value = want.deviceId; o.textContent = `⚠ ${want.label} (not connected)`;
      sel.appendChild(o);
    }
    sel.value = want.deviceId;
    this.populateChannels();
    this.refreshMirrorButton();
  }

  populateChannels() {
    const sel = this.el.channels;
    const n = Math.min(64, Math.max(2, this.engine.maxChannels));
    sel.textContent = '';
    for (let c = 0; c + 1 < n; c += 2) {
      const o = document.createElement('option');
      o.value = c; o.textContent = `${c + 1}-${c + 2}`;
      sel.appendChild(o);
    }
    sel.value = String(this.engine.channelOffset);
    sel.disabled = n <= 2;
  }

  refreshMirrorButton() {
    const active = this.engine.mirrors.size;
    const wanted = this.model.mirrors.length;
    this.el.mirror.textContent = wanted ? `Mirror: ${active}/${wanted}` : 'Mirror: off';
    this.el.mirror.classList.toggle('on', wanted > 0);
    this.el.mirror.title = wanted ? `Also playing on: ${this.model.mirrors.map((m) => m.label).join(', ')}` : 'Also send this deck to other outputs';
  }

  async chooseOutput(deviceId, { quiet = false } = {}) {
    const dev = this.shell.app.outputs.find((d) => d.deviceId === deviceId);
    try {
      await this.engine.setOutputDevice(deviceId);
      this.model.output.deviceId = deviceId;
      if (dev) this.model.output.label = dev.label;
      this.engine.setChannelOffset(this.model.output.channelOffset);
      if (!quiet) { this.dirty(); status(`Deck ${this.letter} → ${dev?.label || deviceId}`); }
    } catch (err) {
      toast(`Deck ${this.letter}: could not use output “${dev?.label || deviceId}”: ${err.message}`, 'error', 8000);
    }
    await this.applyMirrors({ quiet: true });
    this.populateOutputs();
  }

  /** Connects the deck's mirror outputs (matched by id, then by name). */
  async applyMirrors({ quiet = false } = {}) {
    const outs = this.shell.app.outputs;
    const ids = [];
    for (const m of this.model.mirrors) {
      const dev = outs.find((d) => d.deviceId === m.deviceId) || outs.find((d) => d.label === m.label);
      if (dev) { m.deviceId = dev.deviceId; ids.push(dev.deviceId); }
      else if (!quiet) toast(`Deck ${this.letter}: mirror output “${m.label}” is not connected.`, 'warn', 8000);
    }
    const errors = await this.engine.setMirrors(ids);
    for (const err of errors) toast(`Deck ${this.letter}: mirror to “${outs.find((d) => d.deviceId === err.id)?.label || err.id}” failed: ${err.error}`, 'error', 8000);
    this.refreshMirrorButton();
  }

  async restoreOutput() {
    const want = this.model.output;
    const outs = this.shell.app.outputs;
    let dev = outs.find((d) => d.deviceId === want.deviceId) || outs.find((d) => d.label === want.label);
    if (!dev) {
      if (want.deviceId !== 'default') toast(`Deck ${this.letter}: output “${want.label}” is not connected. Using System Default until it is.`, 'warn', 10000);
      dev = outs.find((d) => d.deviceId === 'default') || outs[0];
      if (dev && dev.deviceId !== this.engine.deviceId) {
        try { await this.engine.setOutputDevice(dev.deviceId); } catch { /* keep current */ }
      }
      this.engine.setChannelOffset(want.channelOffset);
    } else {
      want.deviceId = dev.deviceId; // ids can differ between computers; keep the matched one
      if (dev.deviceId !== this.engine.deviceId) {
        try { await this.engine.setOutputDevice(dev.deviceId); } catch (err) { toast(`Deck ${this.letter}: ${err.message}`, 'error'); }
      }
      this.engine.setChannelOffset(want.channelOffset);
    }
    await this.applyMirrors();
    this.populateOutputs();
  }

  // ------------------------------------------------------------ per-frame UI
  refreshNow(force = false) {
    const e = this.engine;
    const shown = e.cue && (e.state === 'playing' || e.state === 'paused') ? e.cue : this.selected;
    const st = this.loading ? 'loading' : e.fading ? 'fading' : e.state;
    if (force || st !== this.lastSt) {
      this.lastSt = st;
      this.el.status.textContent = { playing: 'PLAYING', paused: 'PAUSED', stopped: 'STOPPED', fading: 'FADING', loading: 'LOADING…' }[st] || st;
      this.el.status.className = `deck-status ${st}`;
      this.el.play.textContent = e.state === 'playing' ? '❚❚' : '▶';
      this.el.play.classList.toggle('playing', e.state === 'playing');
      this.refreshRowStates();
    }
    if (force || shown !== this.lastShown || shown?.title !== this.lastTitle) {
      this.lastShown = shown;
      this.lastTitle = shown?.title;
      this.el.nowCue.textContent = shown ? `${this.letter}${shown.number}` : '—';
      this.el.nowTitle.textContent = shown ? shown.title : 'Nothing loaded';
    }
    let pos = 0, out = 0, inP = 0;
    if (shown) {
      pos = shown === e.cue ? e.position() : this.displayPosition();
      out = M.effectiveOut(shown);
      inP = shown.inPoint;
    }
    const remaining = Number.isFinite(out) ? Math.max(0, out - pos) : NaN;
    this.el.elapsed.textContent = shown ? M.formatTime(pos - inP) : '0:00.0';
    this.el.remaining.textContent = shown ? M.formatTime(remaining) : '0:00.0';
    this.root.classList.toggle('ending', e.state === 'playing' && !shown?.loop && remaining < 10);
  }

  tick() {
    this.refreshNow();
    const cue = this.selected;
    if (cue) {
      const p = this.displayPosition();
      this.waveform.playhead = p;
      if (this.loadedIsSelected && this.engine.state === 'playing' && !this.waveform.drag) this.waveform.follow(p);
    } else this.waveform.playhead = null;
    this.waveform.render();
    this.levels = this.engine.state === 'stopped' && !this.engine.fading ? [0, 0] : this.engine.meter();
    this.vu.update(this.levels);
  }

  onShowLoaded() {
    this.engine.unload();
    this.parked.clear();
    this.selection.clear();
    this.selectedId = null;
    this.el.fader.value = this.model.volume;
    this.applyVolume();
    this.renderList();
    if (this.model.cues[0]) this.select(this.model.cues[0].id); else this.afterSelect();
  }
}
