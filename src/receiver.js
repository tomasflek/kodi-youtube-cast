// YouTube Cast receiver for Kodi.
//
// Runs inside the Kodi add-on service.youtube.cast: the add-on's Python service
// starts this script with a bundled Node.js runtime and passes the settings in
// environment variables. The YouTube app on a phone sees Kodi as a TV ("Watch
// on TV"), and every cast command is carried out in Kodi through its JSON-RPC
// interface. Videos play in Kodi's YouTube add-on (plugin.video.youtube).
//
// The cast protocol itself (YouTube "lounge" API + DIAL discovery) comes from
// the yt-cast-receiver library; this file adds the Kodi player.

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import YouTubeCastReceiver, {
  Player,
  DataStore,
  PLAYER_STATUSES,
  LOG_LEVELS,
  RESET_PLAYER_ON_DISCONNECT_POLICIES,
} from 'yt-cast-receiver';

// ---------------------------------------------------------------------------
// Settings (from the add-on, see service.py)
// ---------------------------------------------------------------------------

const env = process.env;
const cfg = {
  name: env.YTC_NAME || 'Kodi',
  dialPort: Number(env.YTC_DIAL_PORT) || 8098,
  kodiPort: Number(env.YTC_KODI_PORT) || 9090,
  dataDir: env.YTC_DATA_DIR || path.resolve('data'),
  volume: env.YTC_VOLUME !== '0',
  notify: env.YTC_NOTIFY !== '0',
  logLevel: env.YTC_LOG_LEVEL || 'info',
  parentPid: Number(env.YTC_PARENT_PID) || 0,
  strings: (() => {
    try { return JSON.parse(env.YTC_STRINGS || '{}'); } catch { return {}; }
  })(),
};
const text = (key, fallback, ...args) => {
  let s = cfg.strings[key] || fallback;
  for (const a of args) s = s.replace('%s', a);
  return s;
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Logging: one line per message on stdout, forwarded to kodi.log by service.py
// ---------------------------------------------------------------------------

const LEVELS = ['error', 'warn', 'info', 'debug'];

class Logger {
  #level = LEVELS.includes(cfg.logLevel) ? cfg.logLevel : 'info';

  setLevel(value) {
    if (LEVELS.includes(value)) this.#level = value;
  }

  #write(level, msg) {
    if (LEVELS.indexOf(level) > LEVELS.indexOf(this.#level)) return;
    const line = msg
      .map((m) => {
        if (m instanceof Error) return m.cause ? `${m.message} (${m.cause.message ?? m.cause})` : m.message;
        if (typeof m === 'string') return m;
        try { return JSON.stringify(m); } catch { return String(m); }
      })
      .join(' ')
      .replace(/\s+/g, ' ');
    process.stdout.write(`${level.toUpperCase()} ${line}\n`);
  }

  error(...msg) { this.#write('error', msg); }
  warn(...msg) { this.#write('warn', msg); }
  info(...msg) { this.#write('info', msg); }
  debug(...msg) { this.#write('debug', msg); }
}

const log = new Logger();

// ---------------------------------------------------------------------------
// Kodi JSON-RPC over WebSocket (localhost, no credentials needed)
// ---------------------------------------------------------------------------

class KodiRpc {
  #ws = null;
  #id = 0;
  #pending = new Map();
  #listeners = new Map();
  #connecting = null;

  on(method, fn) {
    if (!this.#listeners.has(method)) this.#listeners.set(method, []);
    this.#listeners.get(method).push(fn);
  }

  #connect() {
    if (this.#ws?.readyState === WebSocket.OPEN) return Promise.resolve();
    if (this.#connecting) return this.#connecting;
    this.#connecting = new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${cfg.kodiPort}/jsonrpc`);
      const timer = setTimeout(() => { ws.close(); reject(new Error('Kodi JSON-RPC: connection timeout')); }, 5000);
      ws.onopen = () => {
        clearTimeout(timer);
        this.#ws = ws;
        log.debug('Connected to Kodi JSON-RPC.');
        resolve();
      };
      ws.onerror = () => {
        clearTimeout(timer);
        reject(new Error(`Kodi JSON-RPC is not reachable on port ${cfg.kodiPort}`));
      };
      ws.onclose = () => {
        if (this.#ws === ws) this.#ws = null;
        for (const [, p] of this.#pending) p.reject(new Error('Kodi JSON-RPC connection closed'));
        this.#pending.clear();
      };
      ws.onmessage = (ev) => this.#onMessage(String(ev.data));
    }).finally(() => { this.#connecting = null; });
    return this.#connecting;
  }

  #onMessage(data) {
    let msg;
    try { msg = JSON.parse(data); } catch { return; }
    if (msg.id !== undefined && this.#pending.has(msg.id)) {
      const p = this.#pending.get(msg.id);
      this.#pending.delete(msg.id);
      if (msg.error) p.reject(new Error(`${p.method}: ${msg.error.message}`));
      else p.resolve(msg.result);
    } else if (msg.method) {
      for (const fn of this.#listeners.get(msg.method) ?? []) {
        try { fn(msg.params?.data ?? {}); } catch (err) { log.error(`Handler for ${msg.method} failed:`, err); }
      }
    }
  }

  async call(method, params = {}) {
    await this.#connect();
    const id = ++this.#id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`${method}: no answer from Kodi`));
      }, 10000);
      this.#pending.set(id, {
        method,
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.#ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    });
  }

  // Keeps the connection open so that Kodi's notifications keep arriving.
  async keepAlive() {
    for (;;) {
      try {
        await this.#connect();
      } catch (err) {
        log.debug(err.message);
      }
      await sleep(5000);
    }
  }

  notify(message) {
    if (!cfg.notify) return;
    this.call('GUI.ShowNotification', { title: 'YouTube', message, image: 'info', displaytime: 4000 })
      .catch((err) => log.debug('Notification failed:', err));
  }
}

const kodi = new KodiRpc();

// ---------------------------------------------------------------------------
// Data store: the receiver's identity, so linked phones find the same TV
// after a restart.
// ---------------------------------------------------------------------------

class JsonFileDataStore extends DataStore {
  #file = path.join(cfg.dataDir, 'receiver.json');
  #data = {};

  constructor() {
    super();
    try { this.#data = JSON.parse(fs.readFileSync(this.#file, 'utf8')); } catch { this.#data = {}; }
  }

  async set(key, value) {
    this.#data[key] = value;
    try {
      fs.mkdirSync(cfg.dataDir, { recursive: true });
      fs.writeFileSync(this.#file, JSON.stringify(this.#data, null, 1));
    } catch (err) {
      log.error('Could not save receiver data:', err);
    }
  }

  async get(key) {
    return this.#data[key] ?? null;
  }
}

// ---------------------------------------------------------------------------
// The player: cast commands -> Kodi
// ---------------------------------------------------------------------------

const toSeconds = (t) => (t ? t.hours * 3600 + t.minutes * 60 + t.seconds + t.milliseconds / 1000 : 0);
const toTime = (s) => {
  const ms = Math.max(0, Math.round(s * 1000));
  return {
    hours: Math.floor(ms / 3600000),
    minutes: Math.floor(ms / 60000) % 60,
    seconds: Math.floor(ms / 1000) % 60,
    milliseconds: ms % 1000,
  };
};

class KodiPlayer extends Player {
  #ignoreUntil = 0;     // Kodi notifications caused by our own commands are ignored
  #duration = 0;
  #position = 0;
  #started = null;      // resolves when Kodi reports that playback started

  constructor() {
    super();
    kodi.on('Player.OnAVStart', () => this.#started?.());
    kodi.on('Player.OnPause', () => this.#external(PLAYER_STATUSES.PAUSED));
    kodi.on('Player.OnResume', () => this.#external(PLAYER_STATUSES.PLAYING));
    kodi.on('Player.OnSeek', () => this.#external());
    kodi.on('Player.OnPlay', () => this.#onOtherPlay());
    kodi.on('Player.OnStop', (data) => this.#onStop(data));
    kodi.on('Application.OnVolumeChanged', () => this.#external());
  }

  #ours() {
    return [PLAYER_STATUSES.PLAYING, PLAYER_STATUSES.PAUSED, PLAYER_STATUSES.LOADING].includes(this.status);
  }

  #quiet(ms = 3000) {
    this.#ignoreUntil = Date.now() + ms;
  }

  #isQuiet() {
    return Date.now() < this.#ignoreUntil;
  }

  async #playerId() {
    const players = await kodi.call('Player.GetActivePlayers');
    return players.find((p) => p.type === 'video')?.playerid ?? players[0]?.playerid ?? null;
  }

  async #properties() {
    const id = await this.#playerId();
    if (id === null) return null;
    const p = await kodi.call('Player.GetProperties', { playerid: id, properties: ['time', 'totaltime', 'speed'] });
    this.#position = toSeconds(p.time);
    this.#duration = toSeconds(p.totaltime) || this.#duration;
    return { id, ...p };
  }

  async doPlay(video, position) {
    this.#quiet(120000);
    try {
      log.info(`Play ${video.id}${position ? ` from ${Math.round(position)} s` : ''}.`);
      this.#position = 0;
      this.#duration = 0;
      const started = new Promise((resolve) => { this.#started = resolve; });
      await kodi.call('Player.Open', {
        item: { file: `plugin://plugin.video.youtube/play/?video_id=${encodeURIComponent(video.id)}` },
      });
      const ok = await Promise.race([started.then(() => true), sleep(60000).then(() => false)]);
      this.#started = null;
      if (!ok) {
        log.error(`Kodi did not start playing ${video.id} within 60 s.`);
        return false;
      }
      const p = await this.#properties();
      if (p && position > 3 && (!this.#duration || position < this.#duration - 5)) {
        await kodi.call('Player.Seek', { playerid: p.id, value: { time: toTime(position) } });
        this.#position = position;
      }
      return true;
    } catch (err) {
      log.error('Play failed:', err);
      return false;
    } finally {
      this.#quiet();
    }
  }

  async #playPause(play) {
    this.#quiet();
    try {
      const id = await this.#playerId();
      if (id === null) return false;
      await kodi.call('Player.PlayPause', { playerid: id, play });
      return true;
    } catch (err) {
      log.error(`${play ? 'Resume' : 'Pause'} failed:`, err);
      return false;
    } finally {
      this.#quiet();
    }
  }

  doPause() { return this.#playPause(false); }
  doResume() { return this.#playPause(true); }

  async doStop() {
    this.#quiet();
    try {
      const id = await this.#playerId();
      if (id !== null) await kodi.call('Player.Stop', { playerid: id });
    } catch (err) {
      log.error('Stop failed:', err);
    } finally {
      this.#quiet();
    }
    return true;
  }

  async doSeek(position) {
    this.#quiet();
    try {
      const id = await this.#playerId();
      if (id === null) return false;
      await kodi.call('Player.Seek', { playerid: id, value: { time: toTime(position) } });
      this.#position = position;
      return true;
    } catch (err) {
      log.error('Seek failed:', err);
      return false;
    } finally {
      this.#quiet();
    }
  }

  async doSetVolume(volume) {
    if (!cfg.volume) return true;
    try {
      await kodi.call('Application.SetVolume', { volume: Math.max(0, Math.min(100, Math.round(volume.level))) });
      await kodi.call('Application.SetMute', { mute: Boolean(volume.muted) });
      return true;
    } catch (err) {
      log.error('Volume change failed:', err);
      return false;
    }
  }

  async doGetVolume() {
    try {
      const v = await kodi.call('Application.GetProperties', { properties: ['volume', 'muted'] });
      return { level: v.volume, muted: v.muted };
    } catch {
      return { level: 100, muted: false };
    }
  }

  async doGetPosition() {
    try { await this.#properties(); } catch { /* keep the last known value */ }
    return this.#position;
  }

  async doGetDuration() {
    try { await this.#properties(); } catch { /* keep the last known value */ }
    return this.#duration;
  }

  // Pause, resume, seek or volume changed in Kodi itself (remote control).
  #external(status) {
    if (!this.#ours() || this.#isQuiet()) return;
    this.notifyExternalStateChange(status).catch((err) => log.debug('State update failed:', err));
  }

  // Something else started playing in Kodi: the cast is over.
  #onOtherPlay() {
    if (!this.#ours() || this.#isQuiet()) return;
    log.info('Something else is playing in Kodi, ending the cast playback.');
    this.notifyExternalStateChange(PLAYER_STATUSES.STOPPED).catch(() => {});
  }

  #onStop(data) {
    if (!this.#ours() || this.#isQuiet()) return;
    if (data?.end) {
      log.info('Video finished, playing the next one in the queue.');
      this.next().catch((err) => log.error('Next failed:', err));
    } else {
      log.info('Playback stopped in Kodi.');
      this.notifyExternalStateChange(PLAYER_STATUSES.STOPPED).catch(() => {});
    }
  }
}

// ---------------------------------------------------------------------------
// Receiver
// ---------------------------------------------------------------------------

const player = new KodiPlayer();
const receiver = new YouTubeCastReceiver(player, {
  device: {
    name: cfg.name,
    screenName: cfg.name,
    brand: 'Kodi',
    model: 'Kodi',
  },
  dial: { port: cfg.dialPort },
  app: {
    // A phone that goes to sleep or leaves the YouTube app drops off without
    // disconnecting: keep playing then, stop only when the phone disconnects.
    resetPlayerOnDisconnectPolicy: RESET_PLAYER_ON_DISCONNECT_POLICIES.ALL_EXPLICITLY_DISCONNECTED,
  },
  dataStore: new JsonFileDataStore(),
  logger: log,
  logLevel: LOG_LEVELS[cfg.logLevel.toUpperCase()] ?? LOG_LEVELS.INFO,
});

receiver.on('senderConnect', (sender) => {
  const who = sender.user?.name || sender.name;
  log.info(`Connected: ${sender.name}${sender.user?.name ? ` (${sender.user.name})` : ''}`);
  kodi.notify(text('connected', 'Connected: %s', who));
});

receiver.on('senderDisconnect', (sender, implicit) => {
  log.info(`Disconnected: ${sender.name}${implicit ? ' (lost connection)' : ''}`);
});

receiver.on('error', (err) => log.error('Receiver error:', err));
receiver.on('terminate', (err) => {
  log.error('Receiver stopped after an error, restarting:', err);
  process.exit(1); // service.py starts it again
});

// ---------------------------------------------------------------------------
// "Link with TV code": a small local HTTP endpoint for the add-on's dialog
// ---------------------------------------------------------------------------

const pairing = { code: null, waiting: [], stopTimer: null, running: false };

function startPairing() {
  const service = receiver.getPairingCodeRequestService();
  clearTimeout(pairing.stopTimer);
  // Keep the code fresh for 15 minutes after the last request.
  pairing.stopTimer = setTimeout(() => {
    service.stop();
    pairing.running = false;
    pairing.code = null;
  }, 15 * 60000);
  if (!pairing.running) {
    pairing.running = true;
    service.start();
  }
}

function setupPairingEvents() {
  const service = receiver.getPairingCodeRequestService();
  service.on('response', (code) => {
    pairing.code = String(code);
    log.info('New TV code issued.');
    for (const w of pairing.waiting.splice(0)) w(pairing.code);
  });
  service.on('error', (err) => {
    log.warn('TV code request failed:', err);
    for (const w of pairing.waiting.splice(0)) w(null);
  });
}

function startControlServer() {
  const token = crypto.randomBytes(16).toString('hex');
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const reply = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (url.searchParams.get('token') !== token) return reply(403, { error: 'forbidden' });
    if (url.pathname === '/pair') {
      startPairing();
      const code = pairing.code ?? await Promise.race([
        new Promise((resolve) => pairing.waiting.push(resolve)),
        sleep(20000).then(() => null),
      ]);
      return code ? reply(200, { code }) : reply(503, { error: 'no code' });
    }
    if (url.pathname === '/status') {
      return reply(200, { name: cfg.name, senders: receiver.getConnectedSenders().map((s) => s.user?.name || s.name) });
    }
    return reply(404, { error: 'not found' });
  });
  server.listen(0, '127.0.0.1', () => {
    const file = path.join(cfg.dataDir, 'control.json');
    fs.mkdirSync(cfg.dataDir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ port: server.address().port, token, pid: process.pid }));
    log.debug(`Control endpoint on 127.0.0.1:${server.address().port}.`);
  });
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  log.info(`Starting YouTube Cast receiver "${cfg.name}" (DIAL port ${cfg.dialPort}).`);
  void kodi.keepAlive();
  await receiver.start();
  setupPairingEvents();
  startControlServer();
  log.info('Ready: the TV is visible to phones on this network; other phones can link with a TV code.');
}

// Exit together with Kodi, even if Kodi did not stop us cleanly.
if (cfg.parentPid) {
  setInterval(() => {
    try { process.kill(cfg.parentPid, 0); } catch { process.exit(0); }
  }, 5000).unref();
}

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, async () => {
    log.info('Stopping.');
    try { await receiver.stop(); } catch { /* ignore */ }
    process.exit(0);
  });
}

main().catch((err) => {
  log.error('Startup failed:', err);
  setTimeout(() => process.exit(1), 500);
});
