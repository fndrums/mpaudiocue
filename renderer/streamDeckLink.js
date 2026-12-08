// Link to the MPAudioCue Stream Deck plugin.
// The plugin runs a small WebSocket server on this computer (ws://127.0.0.1:8724). The app connects to it,
// receives button presses as commands, and sends back live status (cue names, playing state, time remaining)
// so the Stream Deck keys can show them. Used by both the browser version and the desktop app.

export const LINK_PORT = 8724;
const RETRY_MIN = 2000;
const RETRY_MAX = 15000; // when the plugin isn't running, check every 15 s at most

export class StreamDeckLink {
  /**
   * @param {object} o
   * @param {() => object} o.status       current status snapshot
   * @param {() => object} o.cues         { A: [{n, t, d}], B: [...] } cue lists for the key settings
   * @param {(cmd) => Promise<object>} o.handle  runs a command, returns { ok, ... }
   * @param {(state: string) => void} o.onState  'off' | 'connecting' | 'connected' | 'waiting'
   * @param {string} o.kind               'web' | 'desktop'
   */
  constructor({ status, cues, handle, onState, kind, version }) {
    Object.assign(this, { getStatus: status, getCues: cues, handle, onState, kind, version });
    this.ws = null;
    this.enabled = false;
    this.state = 'off';
    this.lastStatus = '';
    this.lastCues = '';
    this.timer = null;
    this.retry = null;
    this.failures = 0;
  }

  setState(s) { if (s !== this.state) { this.state = s; this.onState?.(s); } }

  enable() {
    if (this.enabled) return;
    this.enabled = true;
    this.connect();
    this.timer = setInterval(() => this.push(), 200);
  }

  disable() {
    this.enabled = false;
    clearInterval(this.timer);
    clearTimeout(this.retry);
    try { this.ws?.close(); } catch { /* ignore */ }
    this.ws = null;
    this.setState('off');
  }

  connect() {
    if (!this.enabled) return;
    this.setState(this.state === 'connected' ? 'connected' : 'connecting');
    let ws;
    try {
      ws = new WebSocket(`ws://127.0.0.1:${LINK_PORT}/mpaudiocue`);
    } catch {
      this.scheduleRetry();
      return;
    }
    this.ws = ws;
    ws.onopen = () => {
      this.failures = 0;
      this.lastStatus = '';
      this.lastCues = '';
      ws.send(JSON.stringify({ type: 'hello', app: 'MPAudioCue', kind: this.kind, version: this.version }));
      this.setState('connected');
      this.push(true);
    };
    ws.onmessage = async (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.type === 'command' && msg.cmd) {
        let result;
        try { result = await this.handle(msg.cmd); } catch (err) { result = { ok: false, error: err.message }; }
        this.send({ type: 'reply', id: msg.id, result: result ?? { ok: true } });
        this.push(true);
      } else if (msg.type === 'ping') {
        this.send({ type: 'pong' });
      } else if (msg.type === 'resync') {
        this.push(true);
      }
    };
    ws.onclose = () => {
      if (this.ws === ws) this.ws = null;
      if (this.enabled) { this.setState('waiting'); this.scheduleRetry(); }
    };
    ws.onerror = () => { /* onclose follows */ };
  }

  scheduleRetry() {
    clearTimeout(this.retry);
    if (!this.enabled) return;
    const wait = Math.min(RETRY_MAX, RETRY_MIN * 2 ** Math.min(this.failures, 4));
    this.failures++;
    this.retry = setTimeout(() => this.connect(), wait);
  }

  send(obj) {
    if (this.ws?.readyState === 1) this.ws.send(JSON.stringify(obj));
  }

  /** Sends status (and the cue lists) when something changed. Called 5× a second. */
  push(force = false) {
    if (this.ws?.readyState !== 1) return;
    try {
      const cues = JSON.stringify(this.getCues());
      if (force || cues !== this.lastCues) { this.lastCues = cues; this.ws.send(`{"type":"cues","decks":${cues}}`); }
      const status = JSON.stringify(this.getStatus());
      if (force || status !== this.lastStatus) { this.lastStatus = status; this.ws.send(`{"type":"status","status":${status}}`); }
    } catch { /* never let status reporting break the app */ }
  }
}
