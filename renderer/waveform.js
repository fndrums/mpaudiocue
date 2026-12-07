// Waveform display + editor: seeking, IN/OUT markers, zoom & pan.
import { resamplePeaks, rangePeaks } from '../shared/peaks.js';
import { effectiveOut, formatTime } from '../shared/model.js';

const RULER_H = 18;
const OV_H = 26; // overview strip (whole song) under the ruler
const MARKER_GRAB_PX = 8;
const COLORS = {
  bg: '#0b0d10',
  wave: '#3fb6ff',
  waveDim: '#25445a',
  played: '#8fd6ff',
  outside: 'rgba(0,0,0,0.55)',
  in: '#36d17a',
  out: '#ff5a5a',
  playhead: '#ffd400',
  fade: '#ffe08a',
  ghost: 'rgba(255,255,255,0.5)',
  ruler: '#6b7480',
  center: '#1c2733',
  loop: '#ffc44d',
};

export class WaveformView {
  constructor(container, { onSeek, onSetIn, onSetOut, onSetFade }) {
    this.onSetFade = onSetFade || (() => {});
    this.container = container;
    this.onSeek = onSeek;
    this.onSetIn = onSetIn;
    this.onSetOut = onSetOut;
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'wave-canvas';
    container.appendChild(this.canvas);
    this.base = document.createElement('canvas'); // cached waveform layer
    this.ctx = this.canvas.getContext('2d');
    this.cue = null;
    this.info = null;
    this.buffer = null;
    this.message = 'No cue selected';
    this.t0 = 0; this.t1 = 1;
    this.playhead = null; // seconds or null
    this.playing = false;
    this.ghost = null;
    this.drag = null;
    this.baseKey = '';
    this.w = 0; this.h = 0; this.dpr = 1;

    new ResizeObserver(() => this._resize()).observe(container);
    this._resize();
    this._bindPointer();
  }

  get duration() { return this.info?.duration || this.cue?.duration || 0; }

  setCue(cue, info, buffer, message) {
    const changed = cue !== this.cue;
    this.cue = cue;
    this.info = info;
    this.buffer = buffer;
    this.message = message || '';
    // Re-fit when the cue changes, when its length becomes known, or if the view no longer fits.
    if (changed || this.fitted || this.t1 > this.duration || this.t1 <= this.t0) this.zoomFit();
    this.baseKey = '';
  }

  zoomFit() {
    this.fitted = true;
    this.t0 = 0;
    this.t1 = this.duration || 1;
    this.baseKey = '';
  }

  zoom(factor, centerT = (this.t0 + this.t1) / 2) {
    const d = this.duration;
    if (!d) return;
    const span = Math.max(0.05, Math.min(d, (this.t1 - this.t0) * factor));
    const ratio = (centerT - this.t0) / (this.t1 - this.t0 || 1);
    let t0 = centerT - span * ratio;
    t0 = Math.max(0, Math.min(t0, d - span));
    this.t0 = t0; this.t1 = t0 + span;
    this.fitted = span >= d - 1e-6;
    this.baseKey = '';
  }

  pan(deltaSec) {
    const d = this.duration;
    const span = this.t1 - this.t0;
    const t0 = Math.max(0, Math.min(this.t0 + deltaSec, d - span));
    this.t0 = t0; this.t1 = t0 + span;
    this.baseKey = '';
  }

  /** Keep the playhead visible when zoomed in. */
  follow(t) {
    const span = this.t1 - this.t0;
    if (span >= this.duration - 0.001) return;
    if (t < this.t0 || t > this.t1) {
      this.t0 = Math.max(0, Math.min(t - span * 0.1, this.duration - span));
      this.t1 = this.t0 + span;
      this.baseKey = '';
    }
  }

  _setViewStart(t0) {
    const span = this.t1 - this.t0;
    this.t0 = Math.max(0, Math.min(t0, this.duration - span));
    this.t1 = this.t0 + span;
    this.baseKey = '';
  }

  get mainH() { return this.h - RULER_H - OV_H; }

  /** Which handle is under the pointer: 'fadeIn' | 'fadeOut' | 'in' | 'out' | null */
  _hitTest(x, y) {
    const cue = this.cue;
    const out = Math.min(effectiveOut(cue), this.duration);
    const xIn = this.tToX(cue.inPoint), xOut = this.tToX(out);
    if (y <= 16) {
      const xfi = this.tToX(cue.inPoint + (cue.fadeIn || 0));
      const xfo = this.tToX(out - (cue.fadeOut || 0));
      if (Math.abs(x - xfi) <= MARKER_GRAB_PX) return 'fadeIn';
      if (Math.abs(x - xfo) <= MARKER_GRAB_PX) return 'fadeOut';
    }
    if (Math.abs(x - xIn) <= MARKER_GRAB_PX && Math.abs(x - xIn) <= Math.abs(x - xOut)) return 'in';
    if (Math.abs(x - xOut) <= MARKER_GRAB_PX) return 'out';
    return null;
  }

  xToT(x) { return this.t0 + (x / this.w) * (this.t1 - this.t0); }
  tToX(t) { return ((t - this.t0) / (this.t1 - this.t0)) * this.w; }

  _resize() {
    const r = this.container.getBoundingClientRect();
    this.dpr = window.devicePixelRatio || 1;
    this.w = Math.max(10, Math.floor(r.width));
    this.h = Math.max(40, Math.floor(r.height));
    for (const c of [this.canvas, this.base]) {
      c.width = Math.floor(this.w * this.dpr);
      c.height = Math.floor(this.h * this.dpr);
    }
    this.canvas.style.width = `${this.w}px`;
    this.canvas.style.height = `${this.h}px`;
    this.baseKey = '';
    this.render();
  }

  _bindPointer() {
    const c = this.canvas;
    const pos = (e) => {
      const r = c.getBoundingClientRect();
      return Math.max(0, Math.min(this.w, e.clientX - r.left));
    };
    const posY = (e) => e.clientY - c.getBoundingClientRect().top;
    c.addEventListener('pointerdown', (e) => {
      if (!this.cue || !this.duration || e.button !== 0) return;
      c.setPointerCapture(e.pointerId);
      const x = pos(e);
      const y = posY(e);
      if (y >= this.h - OV_H) {
        // Overview strip: drag the view window, or click to jump the view there.
        const ot = (x / this.w) * this.duration;
        const span = this.t1 - this.t0;
        if (span >= this.duration - 1e-6) { this.drag = { kind: 'seek', startX: x }; this.onSeek(ot); return; }
        const inside = ot >= this.t0 && ot <= this.t1;
        this.drag = { kind: 'overview', offset: inside ? ot - this.t0 : span / 2 };
        this._setViewStart(ot - this.drag.offset);
        this.fitted = false;
        return;
      }
      const hit = this._hitTest(x, y);
      if (hit) this.drag = { kind: hit };
      else {
        this.drag = { kind: 'seek', startX: x };
        this.onSeek(this.xToT(x));
      }
    });
    c.addEventListener('pointermove', (e) => {
      const x = pos(e);
      if (!this.drag) {
        if (!this.cue || !this.duration) { c.style.cursor = 'default'; return; }
        const y = posY(e);
        if (y >= this.h - OV_H) { c.style.cursor = 'grab'; return; }
        const hit = this._hitTest(x, y);
        c.style.cursor = hit ? 'ew-resize' : 'pointer';
        c.title = hit === 'fadeIn' ? 'Drag fade in' : hit === 'fadeOut' ? 'Drag fade out' : hit ? `Drag ${hit.toUpperCase()}` : '';
        return;
      }
      if (this.drag.kind === 'overview') { this._setViewStart((x / this.w) * this.duration - this.drag.offset); return; }
      const t = Math.max(0, Math.min(this.duration, this.xToT(x)));
      if (this.drag.kind === 'in') this.onSetIn(t, true);
      else if (this.drag.kind === 'out') this.onSetOut(t, true);
      else if (this.drag.kind === 'fadeIn') this.onSetFade('in', t - this.cue.inPoint, true);
      else if (this.drag.kind === 'fadeOut') this.onSetFade('out', Math.min(effectiveOut(this.cue), this.duration) - t, true);
      else this.ghost = t;
    });
    const end = (e) => {
      if (!this.drag) return;
      const x = pos(e);
      const t = Math.max(0, Math.min(this.duration, this.xToT(x)));
      if (this.drag.kind === 'in') this.onSetIn(t, false);
      else if (this.drag.kind === 'out') this.onSetOut(t, false);
      else if (this.drag.kind === 'fadeIn') this.onSetFade('in', t - this.cue.inPoint, false);
      else if (this.drag.kind === 'fadeOut') this.onSetFade('out', Math.min(effectiveOut(this.cue), this.duration) - t, false);
      else if (this.drag.kind === 'seek' && Math.abs(x - this.drag.startX) > 3) this.onSeek(t);
      this.drag = null;
      this.ghost = null;
    };
    c.addEventListener('pointerup', end);
    c.addEventListener('pointercancel', () => { this.drag = null; this.ghost = null; });
    c.addEventListener('dblclick', () => this.zoomFit());
    c.addEventListener('wheel', (e) => {
      if (!this.duration) return;
      e.preventDefault();
      const t = this.xToT(pos(e));
      if (e.ctrlKey || e.metaKey || (!e.shiftKey && Math.abs(e.deltaY) > Math.abs(e.deltaX))) {
        this.zoom(Math.exp(e.deltaY * 0.0025), t);
      } else {
        const d = e.shiftKey ? e.deltaY : e.deltaX;
        this.pan((d / this.w) * (this.t1 - this.t0));
      }
    }, { passive: false });
  }

  _renderBase() {
    const key = `${this.w}x${this.h}@${this.dpr}|${this.t0}|${this.t1}|${this.cue?.id}|${!!this.info}|${!!this.buffer}`;
    if (key === this.baseKey) return;
    this.baseKey = key;
    const g = this.base.getContext('2d');
    g.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    g.fillStyle = COLORS.bg;
    g.fillRect(0, 0, this.w, this.h);
    const waveH = this.mainH;
    const mid = waveH / 2;
    g.fillStyle = COLORS.center;
    g.fillRect(0, Math.floor(mid), this.w, 1);
    if (!this.info) return;

    const cols = Math.floor(this.w);
    const d = this.info.duration;
    let peaks;
    const span = this.t1 - this.t0;
    const bucketsPerSec = this.info.peaks.length / 2 / d;
    if (this.buffer && cols / span > bucketsPerSec * 0.8) {
      // Zoomed in further than the stored peaks: read the audio directly.
      const sr = this.buffer.sampleRate;
      const chans = [];
      for (let i = 0; i < this.buffer.numberOfChannels; i++) chans.push(this.buffer.getChannelData(i));
      peaks = rangePeaks(chans, Math.floor(this.t0 * sr), Math.ceil(this.t1 * sr), cols);
    } else {
      peaks = resamplePeaks(this.info.peaks, d, this.t0, this.t1, cols);
    }
    // Scale so quiet tracks are still visible, but never exaggerate loud ones.
    let maxAbs = 0;
    for (let i = 0; i < this.info.peaks.length; i++) maxAbs = Math.max(maxAbs, Math.abs(this.info.peaks[i]));
    const scale = (mid - 2) / Math.max(0.25, Math.min(1, maxAbs || 1));
    g.fillStyle = COLORS.wave;
    for (let x = 0; x < cols; x++) {
      const mn = peaks[x * 2], mx = peaks[x * 2 + 1];
      const y1 = mid - mx * scale, y2 = mid - mn * scale;
      g.fillRect(x, y1, 1, Math.max(1, y2 - y1));
    }
    // Ruler
    g.fillStyle = '#13161b';
    g.fillRect(0, waveH, this.w, RULER_H);
    g.fillStyle = COLORS.ruler;
    g.font = '10px -apple-system, "Segoe UI", sans-serif';
    g.textBaseline = 'middle';
    const steps = [0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300];
    const step = steps.find((s) => (s / span) * this.w >= 70) || 600;
    for (let t = Math.ceil(this.t0 / step) * step; t <= this.t1; t += step) {
      const x = Math.round(this.tToX(t));
      g.fillRect(x, waveH, 1, 5);
      g.fillText(formatTime(t, step < 1), x + 3, waveH + RULER_H / 2 + 2);
    }
    // Overview strip: the whole song, always.
    const oy = this.h - OV_H;
    g.fillStyle = '#080a0d';
    g.fillRect(0, oy, this.w, OV_H);
    const ov = resamplePeaks(this.info.peaks, d, 0, d, cols);
    const om = oy + OV_H / 2;
    const os = (OV_H / 2 - 2) / Math.max(0.25, Math.min(1, maxAbs || 1));
    g.fillStyle = COLORS.waveDim;
    for (let x = 0; x < cols; x++) {
      const y1 = om - ov[x * 2 + 1] * os, y2 = om - ov[x * 2] * os;
      g.fillRect(x, y1, 1, Math.max(1, y2 - y1));
    }
  }

  render() {
    const g = this.ctx;
    g.setTransform(1, 0, 0, 1, 0, 0);
    if (!this.cue || !this.info) {
      g.fillStyle = COLORS.bg;
      g.fillRect(0, 0, this.canvas.width, this.canvas.height);
      g.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      g.fillStyle = '#5c6570';
      g.font = '14px -apple-system, "Segoe UI", sans-serif';
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      g.fillText(this.message || (this.cue ? 'Analysing audio…' : 'No cue selected'), this.w / 2, this.h / 2);
      g.textAlign = 'start';
      return;
    }
    this._renderBase();
    g.drawImage(this.base, 0, 0);
    g.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    const waveH = this.mainH;
    const d = this.duration;
    const xIn = this.tToX(this.cue.inPoint);
    const xOut = this.tToX(Math.min(effectiveOut(this.cue), d));

    // Played portion (re-tint the waveform between IN and playhead)
    if (this.playhead != null) {
      const xp = this.tToX(this.playhead);
      const a = Math.max(0, xIn), b = Math.min(this.w, xp);
      if (b > a) {
        g.save();
        g.globalCompositeOperation = 'source-atop';
        g.globalAlpha = 0.12;
        g.fillStyle = COLORS.played;
        g.fillRect(a, 0, b - a, waveH);
        g.restore();
      }
    }
    // Darken outside IN..OUT
    g.fillStyle = COLORS.outside;
    if (xIn > 0) g.fillRect(0, 0, Math.min(xIn, this.w), waveH);
    if (xOut < this.w) g.fillRect(Math.max(0, xOut), 0, this.w - Math.max(0, xOut), waveH);

    // Loop bracket
    if (this.cue.loop) {
      g.fillStyle = COLORS.loop;
      g.fillRect(Math.max(0, xIn), 0, Math.min(this.w, xOut) - Math.max(0, xIn), 3);
    }
    this._fades(xIn, xOut, waveH);
    this._marker(xIn, COLORS.in, 'IN', waveH, false);
    this._marker(xOut, COLORS.out, 'OUT', waveH, true);

    if (this.ghost != null) {
      const x = Math.round(this.tToX(this.ghost)) + 0.5;
      g.strokeStyle = COLORS.ghost;
      g.setLineDash([4, 4]);
      g.beginPath(); g.moveTo(x, 0); g.lineTo(x, waveH); g.stroke();
      g.setLineDash([]);
    }
    if (this.playhead != null) {
      const x = Math.round(this.tToX(this.playhead));
      if (x >= -1 && x <= this.w + 1) {
        g.fillStyle = COLORS.playhead;
        g.fillRect(x - 1, 0, 2, waveH);
        g.beginPath(); g.moveTo(x - 6, 0); g.lineTo(x + 6, 0); g.lineTo(x, 8); g.closePath(); g.fill();
      }
    }
    this._overviewOverlay(d);
  }

  _overviewOverlay(d) {
    const g = this.ctx;
    const oy = this.h - OV_H;
    const x = (t) => (t / d) * this.w;
    // dim outside IN..OUT
    g.fillStyle = 'rgba(0,0,0,0.55)';
    const xi = x(this.cue.inPoint), xo = x(Math.min(effectiveOut(this.cue), d));
    g.fillRect(0, oy, xi, OV_H);
    g.fillRect(xo, oy, this.w - xo, OV_H);
    // visible window
    if (this.t1 - this.t0 < d - 1e-6) {
      g.strokeStyle = '#9fd3ff';
      g.lineWidth = 1;
      g.strokeRect(Math.round(x(this.t0)) + 0.5, oy + 0.5, Math.max(3, x(this.t1) - x(this.t0)) - 1, OV_H - 1);
    }
    if (this.playhead != null) {
      g.fillStyle = COLORS.playhead;
      g.fillRect(Math.round(x(this.playhead)), oy, 1, OV_H);
    }
    g.fillStyle = '#2a2f37';
    g.fillRect(0, oy, this.w, 1);
  }

  _fades(xIn, xOut, h) {
    const cue = this.cue;
    const g = this.ctx;
    const out = Math.min(effectiveOut(cue), this.duration);
    const xfi = this.tToX(cue.inPoint + (cue.fadeIn || 0));
    const xfo = this.tToX(out - (cue.fadeOut || 0));
    g.save();
    if (cue.fadeIn > 0) {
      g.fillStyle = 'rgba(0,0,0,0.45)';
      g.beginPath(); g.moveTo(xIn, 0); g.lineTo(xfi, 0); g.lineTo(xIn, h); g.closePath(); g.fill();
      g.strokeStyle = COLORS.fade; g.lineWidth = 1.5;
      g.beginPath(); g.moveTo(xIn, h); g.lineTo(xfi, 0); g.stroke();
    }
    if (cue.fadeOut > 0 && !cue.loop) {
      g.fillStyle = 'rgba(0,0,0,0.45)';
      g.beginPath(); g.moveTo(xfo, 0); g.lineTo(xOut, 0); g.lineTo(xOut, h); g.closePath(); g.fill();
      g.strokeStyle = COLORS.fade; g.lineWidth = 1.5;
      g.beginPath(); g.moveTo(xfo, 0); g.lineTo(xOut, h); g.stroke();
    }
    // grips (always shown so a fade can be dragged out from zero)
    g.fillStyle = COLORS.fade;
    for (const gx of [xfi, ...(cue.loop ? [] : [xfo])]) {
      if (gx < -10 || gx > this.w + 10) continue;
      g.fillRect(Math.round(gx) - 5, 2, 10, 10);
    }
    g.restore();
  }

  _marker(x, color, label, h, right) {
    if (x < -40 || x > this.w + 40) return;
    const g = this.ctx;
    g.fillStyle = color;
    g.fillRect(Math.round(x) - 1, 0, 2, h);
    g.font = 'bold 10px -apple-system, "Segoe UI", sans-serif';
    const tw = g.measureText(label).width + 8;
    const fx = right ? x - tw : x;
    g.fillRect(fx, h - 16, tw, 16);
    g.fillStyle = '#000';
    g.textBaseline = 'middle';
    g.fillText(label, fx + 4, h - 8);
  }
}
