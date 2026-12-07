// One deck's audio path:  voice(source → voiceGain) → volume → [router] → output device
// Each deck owns its own AudioContext so it can be sent to its own output device.
import { effectiveOut, dbToGain } from '../shared/model.js';

const DECLICK = 0.012; // seconds of fade used on stop/seek to avoid clicks

export class DeckEngine {
  constructor(letter, { onEnded, onError } = {}) {
    this.letter = letter;
    this.onEnded = onEnded || (() => {});
    this.onError = onError || (() => {});
    this.ctx = new AudioContext({ latencyHint: 'interactive' });
    this.volume = this.ctx.createGain();
    this.master = this.ctx.createGain(); // shared master fader / mute (set by the app)
    this.analyser = this.ctx.createGain(); // post-fader bus: feeds the output router, meters and mirrors
    this.volume.connect(this.master).connect(this.analyser);
    // Stereo metering
    const split = this.ctx.createChannelSplitter(2);
    this.meterL = this.ctx.createAnalyser();
    this.meterR = this.ctx.createAnalyser();
    this.meterL.fftSize = this.meterR.fftSize = 1024;
    this.meterData = new Float32Array(1024);
    this.analyser.connect(split);
    split.connect(this.meterL, 0);
    split.connect(this.meterR, 1);
    // Mirrors: copies of this deck on other output devices
    this.mirrors = new Map(); // deviceId → { ctx, node }
    this.mirrorTap = null;
    this.router = null;
    this.channelOffset = 0;
    this._connectOutput();

    this.voice = null; // currently audible voice
    this.state = 'stopped'; // 'stopped' | 'playing' | 'paused'
    this.cue = null; // cue object currently loaded (playing or paused)
    this.buffer = null;
    this.pausedAt = 0;
    this.fading = false;
    this.deviceId = 'default';

    // Some systems start contexts suspended until a user gesture.
    const resume = () => { if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => {}); };
    window.addEventListener('pointerdown', resume, { capture: true });
    window.addEventListener('keydown', resume, { capture: true });
  }

  // ---------------------------------------------------------------- output

  get maxChannels() { return this.ctx.destination.maxChannelCount || 2; }

  async setOutputDevice(deviceId) {
    const id = !deviceId || deviceId === 'default' ? '' : deviceId;
    if (typeof this.ctx.setSinkId !== 'function') throw new Error('Output device selection is not supported on this system.');
    await this.ctx.setSinkId(id);
    this.deviceId = deviceId || 'default';
    this._connectOutput();
  }

  setChannelOffset(offset) {
    this.channelOffset = Math.max(0, offset | 0);
    this._connectOutput();
  }

  /** Routes the stereo deck signal to channels (offset, offset+1) of the output device. */
  _connectOutput() {
    try { this.analyser.disconnect(this.ctx.destination); } catch { /* not connected */ }
    if (this.router) { try { this.analyser.disconnect(this.router.splitter); } catch { /* ignore */ } }
    if (this.router) { try { this.router.splitter.disconnect(); this.router.merger.disconnect(); } catch { /* ignore */ } }
    this.router = null;
    const dest = this.ctx.destination;
    const n = Math.max(2, dest.maxChannelCount || 2);
    let offset = Math.min(this.channelOffset, n - 2);
    if (offset % 2) offset -= 1;
    this.channelOffset = offset;
    if (n <= 2) {
      dest.channelCount = 2;
      dest.channelCountMode = 'explicit';
      dest.channelInterpretation = 'speakers';
      this.analyser.connect(dest);
      return;
    }
    dest.channelCount = n;
    dest.channelCountMode = 'explicit';
    dest.channelInterpretation = 'discrete';
    const splitter = this.ctx.createChannelSplitter(2);
    const merger = this.ctx.createChannelMerger(n);
    this.analyser.connect(splitter);
    splitter.connect(merger, 0, offset);
    splitter.connect(merger, 1, offset + 1);
    merger.connect(dest);
    this.router = { splitter, merger };
  }

  /** Smoothly moves a gain to `value` over ~25 ms (hold current value, then ramp — deterministic in every browser state). */
  _glide(param, value, sec = 0.025) {
    const t = this.ctx.currentTime;
    if (typeof param.cancelAndHoldAtTime === 'function') {
      param.cancelAndHoldAtTime(t); // keeps whatever value the automation has reached at t
    } else {
      param.cancelScheduledValues(t);
      param.setValueAtTime(param.value, t);
    }
    param.linearRampToValueAtTime(value, t + sec);
  }

  setVolume(gain) { this._glide(this.volume.gain, gain); }

  setMaster(gain) { this._glide(this.master.gain, gain); }

  /** [left, right] peak levels (0..1+) of the deck output, after volume and master. */
  meter() {
    const peak = (an) => {
      an.getFloatTimeDomainData(this.meterData);
      let p = 0;
      for (let i = 0; i < this.meterData.length; i++) { const v = Math.abs(this.meterData[i]); if (v > p) p = v; }
      return p;
    };
    return [peak(this.meterL), peak(this.meterR)];
  }

  // ---------------------------------------------------------------- mirror outputs

  /**
   * Sends a copy of this deck to extra output devices. Each mirror is a small separate audio
   * path, so it can lag the main output by a few tens of milliseconds.
   */
  async setMirrors(deviceIds) {
    const want = new Set(deviceIds.filter((id) => id && id !== this.deviceId));
    for (const [id, m] of this.mirrors) {
      if (!want.has(id)) { try { m.node.disconnect(); await m.ctx.close(); } catch { /* ignore */ } this.mirrors.delete(id); }
    }
    const errors = [];
    for (const id of want) {
      if (this.mirrors.has(id)) continue;
      if (!this.mirrorTap) {
        this.mirrorTap = this.ctx.createMediaStreamDestination();
        this.mirrorTap.channelCount = 2;
        this.analyser.connect(this.mirrorTap);
      }
      const ctx = new AudioContext({ latencyHint: 'interactive', sampleRate: this.ctx.sampleRate });
      try {
        await ctx.setSinkId(id === 'default' ? '' : id);
        const node = ctx.createMediaStreamSource(this.mirrorTap.stream);
        node.connect(ctx.destination);
        if (ctx.state === 'suspended') await ctx.resume().catch(() => {});
        this.mirrors.set(id, { ctx, node });
      } catch (err) {
        ctx.close().catch(() => {});
        errors.push({ id, error: err.message });
      }
    }
    return errors;
  }

  // ---------------------------------------------------------------- playback

  /**
   * Starts `cue` from `position` (seconds, clamped into IN..OUT).
   * fadeIn: seconds (0 = instant). Any audio already playing on this deck is declicked and replaced.
   */
  play(cue, buffer, position = cue.inPoint, fadeIn = 0) {
    if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
    const old = this.voice;
    this.cue = cue;
    this.buffer = buffer;
    this.voice = this._startVoice(position, fadeIn);
    this.state = 'playing';
    this.fading = false;
    if (old) this._killVoice(old, DECLICK);
  }

  /** Re-creates the voice at the current position, e.g. after IN/OUT/loop changes, with a tiny crossfade. */
  reschedule() {
    if (this.state !== 'playing' || !this.voice || this.fading) return;
    const pos = this.position();
    const old = this.voice;
    this.voice = this._startVoice(pos, DECLICK);
    this._killVoice(old, DECLICK);
  }

  _startVoice(position, fadeIn) {
    const ctx = this.ctx;
    const cue = this.cue;
    const buffer = this.buffer;
    const dur = buffer.duration;
    const inP = Math.min(cue.inPoint, dur);
    const outP = Math.min(effectiveOut({ ...cue, duration: dur }), dur);
    let pos = Math.max(inP, Math.min(position, outP));
    if (pos >= outP - 0.005) pos = inP;

    const src = ctx.createBufferSource();
    src.buffer = buffer;
    const gain = ctx.createGain();
    const target = dbToGain(cue.gainDb);
    const t = ctx.currentTime + 0.01; // small scheduling margin for a clean start
    // The cue's own fade-in applies when it starts at IN (not after a seek or resume).
    const cueFadeIn = cue.fadeIn > 0 && pos <= inP + 0.02 ? Math.min(cue.fadeIn, outP - inP) : 0;
    const fin = Math.max(fadeIn, cueFadeIn);
    gain.gain.setValueAtTime(fin > 0 ? 0 : target, ctx.currentTime);
    if (fin > 0) {
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.linearRampToValueAtTime(target, t + fin);
    }
    // The cue's own fade-out ends exactly at OUT (not used while looping).
    if (cue.fadeOut > 0 && !cue.loop) {
      const fo = Math.min(cue.fadeOut, outP - inP);
      const remaining = outP - pos;
      // Fade-out starts after any fade-in has finished; starting inside the fade region begins partway down.
      const startAt = Math.max(t + Math.max(0, outP - fo - pos), t + fin);
      if (remaining > 0.02 && startAt < t + remaining) {
        const fromLevel = remaining < fo ? target * (remaining / fo) : target;
        gain.gain.setValueAtTime(fromLevel, startAt);
        gain.gain.linearRampToValueAtTime(0, t + remaining);
      }
    }
    src.connect(gain).connect(this.volume);

    const voice = { src, gain, startCtx: t, startPos: pos, inP, outP, loop: !!cue.loop, stoppedByUs: false };
    if (voice.loop) {
      src.loop = true;
      src.loopStart = inP;
      src.loopEnd = outP;
      src.start(t, pos);
    } else {
      src.start(t, pos, outP - pos);
    }
    src.onended = () => {
      try { src.disconnect(); gain.disconnect(); } catch { /* ignore */ }
      if (voice.stoppedByUs || this.voice !== voice) return;
      this.voice = null;
      this.state = 'stopped';
      this.fading = false;
      this.pausedAt = inP;
      this.onEnded(this.cue);
    };
    return voice;
  }

  _killVoice(voice, fadeSec) {
    if (!voice) return;
    voice.stoppedByUs = true;
    const t = this.ctx.currentTime;
    const g = voice.gain.gain;
    try {
      g.cancelScheduledValues(t);
      g.setValueAtTime(g.value, t);
      g.linearRampToValueAtTime(0, t + fadeSec);
      voice.src.stop(t + fadeSec + 0.01);
    } catch { /* already stopped */ }
  }

  /** Current playback position in seconds (accounts for looping). */
  position() {
    if (this.state === 'paused' || this.state === 'stopped') return this.pausedAt;
    const v = this.voice;
    if (!v) return this.pausedAt;
    const latency = this.ctx.outputLatency || this.ctx.baseLatency || 0;
    const elapsed = Math.max(0, this.ctx.currentTime - v.startCtx - latency);
    let p = v.startPos + elapsed;
    if (v.loop && p >= v.outP) {
      const len = v.outP - v.inP;
      p = len > 0 ? v.inP + ((p - v.outP) % len) : v.inP;
    }
    return Math.min(p, v.outP);
  }

  pause() {
    if (this.state !== 'playing') return;
    this.pausedAt = this.position();
    this._killVoice(this.voice, DECLICK);
    this.voice = null;
    this.state = 'paused';
    this.fading = false;
  }

  resume() {
    if (this.state !== 'paused' || !this.cue || !this.buffer) return false;
    this.voice = this._startVoice(this.pausedAt, DECLICK);
    this.state = 'playing';
    return true;
  }

  stop() {
    if (this.voice) this._killVoice(this.voice, DECLICK);
    this.voice = null;
    this.state = 'stopped';
    this.fading = false;
    this.pausedAt = this.cue ? this.cue.inPoint : 0;
  }

  /** Fades the current audio out over `sec`, then stops. */
  fadeOut(sec) {
    if (this.state !== 'playing' || !this.voice) { this.stop(); return; }
    const v = this.voice;
    this.fading = true;
    const t = this.ctx.currentTime;
    const g = v.gain.gain;
    g.cancelScheduledValues(t);
    g.setValueAtTime(g.value, t);
    // Equal-power-ish curve: exponential sounds more natural than linear for fade-outs.
    const steps = 64;
    const curve = new Float32Array(steps);
    const startVal = Math.max(g.value, 0.0001);
    for (let i = 0; i < steps; i++) curve[i] = startVal * Math.cos((i / (steps - 1)) * Math.PI / 2);
    const len = Math.max(0.02, sec);
    g.setValueCurveAtTime(curve, t, len);
    v.src.stop(t + len + 0.02);
    v.stoppedByUs = true;
    const finish = () => {
      if (this.voice !== v) return;
      this.voice = null;
      this.state = 'stopped';
      this.fading = false;
      this.pausedAt = this.cue ? this.cue.inPoint : 0;
      this.onEnded(this.cue, { faded: true });
    };
    v.src.addEventListener('ended', finish);
  }

  /** Jump to a position. Keeps playing if playing; moves the paused/parked position otherwise. */
  seek(position) {
    if (!this.cue) return;
    const dur = this.buffer ? this.buffer.duration : this.cue.duration;
    const outP = Math.min(effectiveOut({ ...this.cue, duration: dur }), dur ?? Infinity);
    const pos = Math.max(this.cue.inPoint, Math.min(position, outP - 0.01));
    if (this.state === 'playing' && !this.fading) {
      const old = this.voice;
      this.voice = this._startVoice(pos, DECLICK);
      this._killVoice(old, DECLICK);
    } else {
      this.pausedAt = pos;
      if (this.state === 'stopped') this.state = 'paused';
    }
  }

  /** Loads a cue without playing it ("parked" at a position). */
  park(cue, buffer, position = cue.inPoint) {
    if (this.voice) this._killVoice(this.voice, DECLICK);
    this.voice = null;
    this.cue = cue;
    this.buffer = buffer;
    this.pausedAt = position;
    this.state = 'paused';
    this.fading = false;
  }

  unload() {
    this.stop();
    this.cue = null;
    this.buffer = null;
    this.pausedAt = 0;
  }
}
