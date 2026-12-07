// Loads, decodes and caches audio. Keeps waveform peaks for every analysed file,
// and full decoded audio for a limited number of recently used files.
import { decodeAiff, isAiff } from '../shared/aiff.js';
import { computePeaks } from '../shared/peaks.js';

const MAX_BUFFER_BYTES = 1.5 * 1024 * 1024 * 1024; // decoded audio kept in RAM (float32)

export class AudioLibrary {
  constructor() {
    this.info = new Map(); // path → { duration, peaks, sampleRate, channels }
    this.buffers = new Map(); // path → AudioBuffer (Map order = LRU order)
    this.pending = new Map(); // path → Promise<AudioBuffer>
    this.pinned = new Set();
    this.decodeCtx = null;
    this.listeners = new Set();
  }

  onInfo(cb) { this.listeners.add(cb); }

  setSampleRate(rate) {
    if (!this.decodeCtx || this.decodeCtx.sampleRate !== rate) {
      this.decodeCtx = new OfflineAudioContext(2, 1, rate);
    }
  }

  getInfo(path) { return this.info.get(path) || null; }
  getCachedBuffer(path) { return this.buffers.get(path) || null; }

  /** Marks paths that must stay in memory (selected / playing cues). */
  setPinned(paths) {
    this.pinned = new Set(paths.filter(Boolean));
  }

  async load(path) {
    if (this.buffers.has(path)) {
      const b = this.buffers.get(path);
      this.buffers.delete(path); this.buffers.set(path, b); // refresh LRU
      return b;
    }
    if (this.pending.has(path)) return this.pending.get(path);
    const p = this._decode(path).finally(() => this.pending.delete(path));
    this.pending.set(path, p);
    return p;
  }

  async _decode(path) {
    if (!this.decodeCtx) this.setSampleRate(48000);
    const bytes = await window.mpac.readAudio(path);
    let buffer;
    if (isAiff(bytes)) {
      const { sampleRate, channels, length } = decodeAiff(bytes);
      buffer = new AudioBuffer({ length: Math.max(1, length), numberOfChannels: channels.length, sampleRate });
      channels.forEach((ch, i) => buffer.copyToChannel(ch, i));
    } else {
      // decodeAudioData detaches the ArrayBuffer, so give it its own copy.
      const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      try {
        buffer = await this.decodeCtx.decodeAudioData(ab);
      } catch (err) {
        throw new Error(`Cannot decode this audio file (${err?.message || 'unsupported format'})`);
      }
    }
    if (!buffer || !(buffer.duration > 0)) throw new Error('Audio file is empty');
    const channels = [];
    for (let i = 0; i < buffer.numberOfChannels; i++) channels.push(buffer.getChannelData(i));
    const info = {
      duration: buffer.duration,
      sampleRate: buffer.sampleRate,
      channels: buffer.numberOfChannels,
      peaks: computePeaks(channels),
    };
    const hadInfo = this.info.has(path);
    this.info.set(path, info);
    this.buffers.set(path, buffer);
    if (!hadInfo) window.mpac.peaksPut(path, info).catch(() => {});
    this._evict();
    for (const cb of this.listeners) cb(path, info);
    return buffer;
  }

  _evict() {
    let total = 0;
    for (const b of this.buffers.values()) total += b.length * b.numberOfChannels * 4;
    for (const [path, b] of this.buffers) {
      if (total <= MAX_BUFFER_BYTES) break;
      if (this.pinned.has(path)) continue;
      this.buffers.delete(path);
      total -= b.length * b.numberOfChannels * 4;
    }
  }

  /** Loads waveform peaks from the disk cache without decoding the audio. Returns true if found. */
  async loadCachedInfo(path) {
    if (this.info.has(path)) return true;
    const cached = await window.mpac.peaksGet(path).catch(() => null);
    if (!cached || !(cached.duration > 0) || !cached.peaks?.length) return false;
    const info = { duration: cached.duration, sampleRate: cached.sampleRate, channels: cached.channels, peaks: new Float32Array(cached.peaks) };
    this.info.set(path, info);
    for (const cb of this.listeners) cb(path, info);
    return true;
  }

  /** Forget everything about a path (e.g. after relinking a file). */
  forget(path) {
    this.info.delete(path);
    this.buffers.delete(path);
  }
}

/** Background queue that analyses files one at a time so imports never freeze the UI. */
export class AnalysisQueue {
  constructor(library, onDone) {
    this.library = library;
    this.onDone = onDone;
    this.queue = [];
    this.running = false;
  }
  add(paths) {
    for (const p of paths) {
      if (p && !this.library.getInfo(p) && !this.queue.includes(p)) this.queue.push(p);
    }
    this._run();
  }
  async _run() {
    if (this.running) return;
    this.running = true;
    while (this.queue.length) {
      const p = this.queue.shift();
      if (this.library.getInfo(p)) continue;
      try {
        if (await this.library.loadCachedInfo(p)) { this.onDone(p, null); continue; }
        await this.library.load(p);
        this.onDone(p, null);
      } catch (err) {
        this.onDone(p, err);
      }
      // Yield so the UI stays responsive between files.
      await new Promise((r) => setTimeout(r, 0));
    }
    this.running = false;
  }
}
