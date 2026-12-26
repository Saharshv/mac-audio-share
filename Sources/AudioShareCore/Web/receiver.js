'use strict';
// Plays the Mac's audio so that every device is heard at the same moment.
//
// Each packet says when, on the Mac's clock, its first frame must be heard. We keep two
// estimates: Mac clock vs. performance.now() (from pings), and performance.now() vs. the
// audio hardware. Together they tell us which source frame belongs at any output frame.
// Small errors are corrected by resampling up to 0.2% fast or slow, large ones by a jump.
//
// Served over plain http, where AudioWorklet is unavailable, so audio is scheduled as
// back-to-back AudioBuffers instead.

const RING = 1 << 19;        // frames of source audio kept
const BLOCK_S = 0.04;        // length of each scheduled buffer
const MAX_AHEAD_S = 0.2;     // how far ahead to schedule when the data is there
const DEADLINE_S = 0.06;     // schedule by now even if data is missing
const JUMP_S = 0.012;        // larger errors are fixed by jumping
const MAX_SKEW = 0.002;

const $ = id => document.getElementById(id);
const median = a => a.slice().sort((x, y) => x - y)[a.length >> 1];

const { t, apply: applyI18n } = window.AudioShareI18n;
applyI18n(document);

/** Mac clock minus performance.now(), taken from the fastest recent round trips. */
class ServerClock {
  samples = [];
  add(t0, t1, t2, t3) {
    this.samples.push({ at: t3, rtt: (t3 - t0) - (t2 - t1), offset: ((t1 - t0) + (t2 - t3)) / 2 });
    this.samples = this.samples.filter(s => t3 - s.at < 15000);
  }
  get ready() { return this.samples.length >= 6; }
  get offset() {
    const best = this.samples.slice().sort((a, b) => a.rtt - b.rtt).slice(0, 3);
    return best.reduce((sum, s) => sum + s.offset, 0) / best.length;
  }
}

/** performance.now() at which a given AudioContext time is actually heard. */
class OutputClock {
  samples = [];
  constructor(ctx) { this.ctx = ctx; }
  update() {
    const now = performance.now(), current = this.ctx.currentTime;
    const ts = this.ctx.getOutputTimestamp ? this.ctx.getOutputTimestamp() : null;
    let origin;
    if (ts && ts.contextTime > 0 && ts.performanceTime > 0 &&
        ts.contextTime <= current + 0.01 && Math.abs(now - ts.performanceTime) < 1000) {
      origin = ts.performanceTime - ts.contextTime * 1000;
    } else {
      origin = now - current * 1000 + (this.ctx.outputLatency || this.ctx.baseLatency || 0) * 1000;
    }
    this.samples.push(origin);
    if (this.samples.length > 101) this.samples.shift();
  }
  get ready() { return this.samples.length >= 10; }
  get origin() { return median(this.samples); }
}

/** The most recent stretch of the stream, addressed by absolute frame index. */
class Source {
  data = new Int16Array(RING * 2);
  start = 0;
  end = 0;
  rate = 0;
  anchorFrame = 0;
  anchorMs = 0;

  push(buffer) {
    const v = new DataView(buffer);
    const rate = v.getUint32(0, true), frames = v.getUint32(4, true);
    const first = v.getFloat64(8, true);
    const pcm = new Int16Array(buffer, 24, frames * 2);
    if (rate !== this.rate || first < this.end || first - this.end > rate) {
      this.start = this.end = first;   // new stream, or a gap too long to bridge
      this.rate = rate;
    }
    for (; this.end < first; this.end++) this.set(this.end, 0, 0);
    for (let i = 0; i < frames; i++) this.set(first + i, pcm[i * 2], pcm[i * 2 + 1]);
    this.end = first + frames;
    this.start = Math.max(this.start, this.end - RING);
    this.anchorFrame = first;
    this.anchorMs = v.getFloat64(16, true);
  }
  set(frame, l, r) {
    const i = (frame % RING) * 2;
    this.data[i] = l;
    this.data[i + 1] = r;
  }
  get(frame, channel) {
    return frame >= this.start && frame < this.end ? this.data[(frame % RING) * 2 + channel] / 32768 : 0;
  }
  /** Source frame (fractional) that must be heard at `ms` on the Mac's clock. */
  frameAt(ms) { return this.anchorFrame + (ms - this.anchorMs) * this.rate / 1000; }
}

class Player {
  source = new Source();
  serverClock = new ServerClock();
  trimMs = 0;
  errorMs = null;
  jumps = 0;           // audible corrections so far
  position = null;     // next source frame to render
  outFrame = 0;        // next AudioContext frame to render
  lastPacketAt = -Infinity;

  constructor() {
    this.ctx = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: 'interactive' });
    this.gain = this.ctx.createGain();
    this.gain.connect(this.ctx.destination);
    this.outputClock = new OutputClock(this.ctx);
  }

  push(buffer) {
    this.source.push(buffer);
    this.lastPacketAt = performance.now();
    this.pump();
  }

  get receiving() { return performance.now() - this.lastPacketAt < 1000; }

  pump() {
    if (this.ctx.state !== 'running') { this.position = null; return; }
    this.outputClock.update();
    if (!this.outputClock.ready || !this.serverClock.ready || !this.receiving) { this.position = null; return; }

    const sr = this.ctx.sampleRate, now = this.ctx.currentTime, src = this.source;
    const block = Math.round(BLOCK_S * sr);
    const origin = this.outputClock.origin, offset = this.serverClock.offset;

    if (this.position === null || this.outFrame < (now + 0.005) * sr) {
      this.outFrame = Math.ceil((now + 0.03) * sr);   // starting, or we fell behind
      this.position = null;
    }
    while (this.outFrame < (now + MAX_AHEAD_S) * sr) {
      const heardAt = origin + this.outFrame / sr * 1000 + offset;
      const target = src.frameAt(heardAt - this.trimMs);
      let error = this.position === null ? Infinity : (target - this.position) / src.rate;
      const jump = Math.abs(error) > JUMP_S;
      const from = jump ? target : this.position;
      const needed = from + block * src.rate / sr * (1 + MAX_SKEW) + 3;
      if (needed > src.end && this.outFrame > (now + DEADLINE_S) * sr) break;   // wait for data

      if (jump) { error = 0; this.jumps++; }
      const skew = Math.max(-MAX_SKEW, Math.min(MAX_SKEW, error / 2));   // absorb over ~2 s
      this.render(from, src.rate / sr * (1 + skew), block, jump);
      this.errorMs = error * 1000;
    }
  }

  render(from, step, frames, fadeIn) {
    const { ctx, source: src } = this, sr = ctx.sampleRate;
    const buffer = ctx.createBuffer(2, frames, sr);
    const ramp = fadeIn ? Math.round(sr * 0.005) : 0;
    for (let c = 0; c < 2; c++) {
      const out = buffer.getChannelData(c);
      for (let i = 0; i < frames; i++) {
        const p = from + i * step, n = Math.floor(p), t = p - n;
        const a = src.get(n - 1, c), b = src.get(n, c), d = src.get(n + 1, c), e = src.get(n + 2, c);
        // 4-point cubic Hermite interpolation
        out[i] = b + 0.5 * t * (d - a + t * (2 * a - 5 * b + 4 * d - e + t * (3 * (b - d) + e - a)));
      }
      for (let i = 0; i < ramp; i++) out[i] *= i / ramp;
    }
    const node = ctx.createBufferSource();
    node.buffer = buffer;
    node.connect(this.gain);
    node.start(this.outFrame / sr);
    this.outFrame += frames;
    this.position = from + frames * step;
  }
}

let player = null, socket = null, code = '';

function deviceName() {
  const ua = navigator.userAgent;
  const device = /iPhone/.test(ua) ? 'iPhone'
    : /iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1) ? 'iPad'
    : /TV|Tizen|Web0S/i.test(ua) ? 'TV' : /Android/.test(ua) ? 'Android' : /Macintosh/.test(ua) ? 'Mac'
    : /Windows/.test(ua) ? 'Windows PC' : /CrOS/.test(ua) ? 'Chromebook' : /Linux/.test(ua) ? 'Linux' : 'Device';
  const browser = /Edg/.test(ua) ? 'Edge' : /Firefox|FxiOS/.test(ua) ? 'Firefox'
    : /Chrome|CriOS/.test(ua) ? 'Chrome' : /Safari/.test(ua) ? 'Safari' : 'browser';
  return `${device} (${browser})`;
}

function send(message) {
  if (socket && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
}

function ping() { send({ type: 'ping', t0: performance.now() }); }

function connect() {
  const ws = socket = new WebSocket(`ws://${location.host}/ws`);
  let denied = false, opened = false;
  ws.binaryType = 'arraybuffer';
  ws.onopen = () => { opened = true; send({ type: 'hello', code, name: deviceName() }); };
  ws.onmessage = event => {
    const arrived = performance.now();
    if (typeof event.data !== 'string') return player.push(event.data);
    const m = JSON.parse(event.data);
    if (m.type === 'pong') {
      player.serverClock.add(m.t0, m.t1, m.t2, arrived);
    } else if (m.type === 'welcome') {
      // The Mac may have restarted, so its clock has to be measured afresh.
      player.serverClock.samples = [];
      for (let i = 0; i < 12; i++) setTimeout(ping, i * 80);
    } else if (m.type === 'denied') {
      denied = true;
      showJoin(t('badCode'));
    }
  };
  ws.onclose = () => { if (!denied && socket === ws) setTimeout(connect, opened ? 500 : 2000); };
}

function showJoin(message) {
  $('player').hidden = true;
  $('join').hidden = false;
  $('codeField').hidden = false;
  $('joinHint').textContent = message;
  $('awake').pause();
}

function status() {
  if (!socket || $('player').hidden) return;
  const interrupted = player.ctx.state !== 'running';
  const playing = !interrupted && player.receiving && player.position !== null;
  $('status').textContent = socket.readyState !== WebSocket.OPEN ? t('unreachable')
    : interrupted ? t('paused')
    : playing ? t('playing')
    : player.receiving ? t('syncing') : t('waiting');
  send({ type: 'status', state: playing ? 'playing' : 'waiting', syncMs: playing ? player.errorMs : null });
}

function resume() {
  if (!player || $('player').hidden) return;
  if (player.ctx.state !== 'running') player.ctx.resume();
  // Playing media keeps the screen on, and on iPhone lets sound through in silent mode.
  if ($('awake').paused) $('awake').play().catch(() => {});
}

$('join').addEventListener('submit', event => {
  event.preventDefault();
  code = $('code').value.trim().toUpperCase();
  if (!code) return showJoin(t('enterCode'));
  if (!player) {
    if (navigator.audioSession) navigator.audioSession.type = 'playback';
    player = new Player();
    applySettings();
    setInterval(() => player.pump(), 20);
    setInterval(ping, 200);
    setInterval(status, 1000);
  }
  $('join').hidden = true;
  $('player').hidden = false;
  $('status').textContent = t('connecting');
  resume();
  connect();
});
document.addEventListener('pointerdown', resume);
document.addEventListener('visibilitychange', () => { if (!document.hidden) resume(); });

function applySettings() {
  const volume = +$('volume').value, trim = +$('trim').value;
  $('volumeOut').textContent = `${volume}%`;
  $('trimOut').textContent = trim === 0
    ? t('trimAuto')
    : t('trimOffset', {
        ms: Math.abs(trim),
        dir: trim < 0 ? t('dirEarlier') : t('dirLater'),
      });
  if (player) {
    player.gain.gain.value = (volume / 100) ** 2;
    player.trimMs = trim;
  }
  try { localStorage.setItem('settings', JSON.stringify({ volume, trim })); } catch {}
}
try {
  const saved = JSON.parse(localStorage.getItem('settings'));
  if (saved) { $('volume').value = saved.volume; $('trim').value = saved.trim; }
} catch {}
$('volume').addEventListener('input', applySettings);
$('trim').addEventListener('input', applySettings);
$('earlier').addEventListener('click', () => { $('trim').value = +$('trim').value - 10; applySettings(); });
$('later').addEventListener('click', () => { $('trim').value = +$('trim').value + 10; applySettings(); });
applySettings();

// The QR code carries the pairing code after the #, which browsers never send over the network.
const fromLink = decodeURIComponent(location.hash.slice(1));
if (fromLink) { $('code').value = fromLink; $('codeField').hidden = true; }
