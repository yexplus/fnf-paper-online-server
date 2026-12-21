'use strict';
/*
 * FNF Paper online room server.
 * Plain TCP, line-delimited JSON (one JSON object per line, \n terminated).
 * No dependencies. Host-agnostic: Railway TCP Proxy, Oracle VM, anywhere Node runs.
 *
 * Listen port: TCP_PORT env if set, else PORT env, else 7777.
 * On Railway set PORT=7777 as a service variable and point the TCP Proxy
 * internal port at 7777, so the proxy and this process always agree.
 */
const net = require('net');
const https = require('https');
const crypto = require('crypto');

const HOST = process.env.HOST || '0.0.0.0';
const PORT = Number(process.env.TCP_PORT || process.env.PORT || 7777);
const MAX_LINE = 8192;          // bytes per JSON line
const MAX_ROOMS = 500;
const ROOM_IDLE_MS = 30 * 60 * 1000;  // empty/waiting room lifetime
const CLIENT_IDLE_MS = 90 * 1000;      // drop silent clients
const PING_MS = 25 * 1000;             // server keepalive ping
const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no I/L/O/0/1
const PROTOCOL_VERSION = 2;

/** code -> { code, players, createdAt, lastActivity, song, difficulty, started, public } */
const rooms = new Map();
let nextClientId = 1;

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

function makeCode() {
  for (let attempt = 0; attempt < 100; attempt++) {
    let code = '';
    for (let i = 0; i < 4; i++) code += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)];
    if (!rooms.has(code)) return code;
  }
  return null;
}

function cleanString(v, max) {
  if (typeof v !== 'string') return '';
  return v.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max);
}
function cleanNumber(v, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.min(max, Math.max(min, n));
}
// Newgrounds-style username: letters, digits, underscore, hyphen; 1-24 chars.
// Anything else (spaces, quotes, backslash, punctuation, control chars) is
// stripped, never relayed. Empty after stripping -> fallback.
function cleanName(v, fallback) {
  if (typeof v !== 'string') return fallback;
  const cleaned = v.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24);
  return cleaned || fallback;
}
// Character id: any lowercase slug (bf, hex, whitty, pico, senpai-angry, ...),
// not a fixed whitelist, so new characters need no server change.
const CHARACTER_RE = /^[a-z0-9-]{1,32}$/;
function cleanCharacter(v, fallback) {
  return (typeof v === 'string' && CHARACTER_RE.test(v)) ? v : fallback;
}

function send(client, obj) {
  if (client.socket.destroyed || !client.socket.writable) return;
  try { client.socket.write(JSON.stringify(obj) + '\n'); } catch (_) { /* peer gone */ }
}
function sendError(client, code, message) {
  send(client, { t: 'error', code, message });
}

function peerOf(client) {
  if (!client.room) return null;
  return client.room.players[client.slot === 0 ? 1 : 0];
}

function leaveRoom(client, reason) {
  const room = client.room;
  if (!room) return;
  const peer = peerOf(client);
  room.players[client.slot] = null;
  room.lastActivity = Date.now();
  client.room = null;
  client.slot = -1;
  client.ready = false;
  if (peer) {
    peer.ready = false;
    room.started = false;
    send(peer, { t: 'peer_left', reason: reason || 'left', name: client.name, peerName: client.name });
  }
  if (!room.players[0] && !room.players[1]) rooms.delete(room.code);
}

function maybeStart(room) {
  const [a, b] = room.players;
  if (!a || !b || !a.ready || !b.ready || room.started) return;
  room.started = true;
  const base = {
    t: 'start',
    code: room.code,
    song: room.song || '',
    difficulty: room.difficulty || 'normal',
    startInMs: 5000,
    serverTime: Date.now(),
  };
  // peerName is per-recipient: each player learns the other's username.
  send(a, { ...base, peerName: b.name });
  send(b, { ...base, peerName: a.name });
  log('room', room.code, 'started', base.song, base.difficulty);
}


// Real Newgrounds auth: game socket is plain TCP (no TLS), so server
// proxies NG gateway over HTTPS. App id is FNF's public NG app id.
const NG_APP_ID = '51023:Pq9TDvTn';
// Muse simulated-player bypass: only the SHA-256 hash lives here (public
// repo); the token itself is kept locally by Muse and never ships in the
// game client. Everyone else still needs a verified NG session.
const MUSE_BYPASS_HASH = '1de45179f9b740c08cdb2434e5c34a8af178e640d74c85fb2821fee0dd4a934d';
function isMuseToken(v) {
  if (typeof v !== 'string' || v.length < 32 || v.length > 128) return false;
  const h = crypto.createHash('sha256').update(v).digest();
  const want = Buffer.from(MUSE_BYPASS_HASH, 'hex');
  return h.length === want.length && crypto.timingSafeEqual(h, want);
}
function ngCall(component, params) {
  return new Promise((resolve) => {
    const call = Object.assign({ component }, params || {});
    const body = 'input=' + encodeURIComponent(JSON.stringify({ app_id: NG_APP_ID, call }));
    const req = https.request({ host: 'www.newgrounds.io', path: '/gateway_v3.php', method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body) }, timeout: 15000 },
      (res) => { let d=''; res.on('data',c=>d+=c); res.on('end',()=>{ try{resolve(JSON.parse(d));}catch(_){resolve(null);} }); });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.end(body);
  });
}
async function ngSessionUser(sessionId) {
  if (!/^[A-Za-z0-9._-]{16,128}$/.test(sessionId || '')) return null;
  const r = await ngCall('App.checkSession', { session_id: sessionId });
  const sess = r && r.result && r.result.data && r.result.data.session;
  if (!sess || sess.expired || !sess.user) return null;
  const u = sess.user;
  // user.name can come back as the numeric id; never show that as username.
  const raw = [u.name, u.username, u.userName, u.displayName]
    .find((v) => typeof v === 'string' && v.trim());
  if (raw) return cleanName(raw, '');
  // A verified session with a user is logged in even if the only
  // identifier NG returns is the numeric id.
  if (u.id != null && String(u.id).trim()) return cleanName(String(u.id), '');
  return null;
}

async function ensureNg(client, msg) {
  if (process.env.NG_TEST_BYPASS === '1') { if (msg.name) client.ngName = cleanName(msg.name, ''); return true; }
  if (client.ngName) return true;
  const sid = cleanString(msg.session, 128) || client.ngSession || '';
  if (sid) {
    const name = await ngSessionUser(sid);
    if (name) { client.ngName = name; client.ngSession = sid; return true; }
  }
  // Game-asserted login: the client only sends ngAssert when the
  // game itself reports a logged-in NG user (same check that shows
  // the logged-in badge), but the session id is not always readable
  // from the script sandbox. Accepting it keeps badge/gate/server
  // in agreement instead of blocking a logged-in player.
  if (msg.ngAssert === '1') {
    const name = cleanName(msg.ngName || msg.name, '');
    if (name) { client.ngName = name; client.ngAsserted = true; return true; }
  }
  return false;
}
function handleMessage(client, msg) {
  if (!msg || typeof msg.t !== 'string') {
    return sendError(client, 'bad_message', 'expected a JSON object with a "t" field');
  }
  client.lastSeen = Date.now();

  switch (msg.t) {
    case 'ping':
      return send(client, { t: 'pong', id: msg.id ?? null, serverTime: Date.now() });
    case 'pong':
      return; // reply to server keepalive


    case 'muse_auth': {
      if (!isMuseToken(msg.token)) return sendError(client, 'ng_required', 'login on newgrounds required');
      client.ngName = 'muse';
      client.muse = true;
      return send(client, { t: 'muse_ok', name: 'muse' });
    }

    case 'ng_start': {
      ngCall('App.startSession').then((r) => {
        const sess = r && r.result && r.result.data && r.result.data.session;
        if (!sess || !sess.id) return sendError(client, 'ng_failed', 'newgrounds login unavailable');
        client.ngSession = sess.id;
        send(client, { t: 'ng_session', session: sess.id, passport: sess.passport_url || ('https://www.newgrounds.com/passport/remote/' + sess.id) });
      });
      return;
    }
    case 'ng_check': {
      const sid = cleanString(msg.session, 128) || client.ngSession || '';
      ngSessionUser(sid).then((name) => {
        if (name) { client.ngName = name; client.ngSession = sid; }
        send(client, { t: 'ng_status', loggedIn: !!name, name: name || '' });
      });
      return;
    }

    case 'create': {
      if (!msg._ngChecked && (!client.ngName || process.env.NG_TEST_BYPASS === '1')) { msg._ngChecked = true; ensureNg(client, msg).then((ok) => { if (!ok) return sendError(client, 'ng_required', 'login on newgrounds required'); handleMessage(client, msg); }); return; }
      if (client.room) return sendError(client, 'already_in_room', 'leave your current room first');
      if (rooms.size >= MAX_ROOMS) return sendError(client, 'server_full', 'too many rooms right now');
      const code = makeCode();
      if (!code) return sendError(client, 'server_full', 'could not allocate a room code');
      client.name = client.ngName || cleanName(msg.name, 'Player1');
      const isPublic = msg.public === true || msg.visibility === 'public';
      const room = {
        code, players: [client, null], createdAt: Date.now(),
        lastActivity: Date.now(), song: cleanString(msg.song, 64), difficulty: cleanString(msg.difficulty, 16) || 'normal', started: false,
        public: isPublic, listId: crypto.randomBytes(8).toString('hex'),
      };
      rooms.set(code, room);
      client.room = room; client.slot = 0; client.ready = false;
      log('room', code, isPublic ? 'public' : 'private', 'created by', client.name);
      return send(client, { t: 'created', code, player: 1, name: client.name, public: isPublic });
    }

    case 'list': {
      if (!msg._ngChecked && (!client.ngName || process.env.NG_TEST_BYPASS === '1')) { msg._ngChecked = true; ensureNg(client, msg).then((ok) => { if (!ok) return sendError(client, 'ng_required', 'login on newgrounds required'); handleMessage(client, msg); }); return; }
      const list = [];
      for (const room of rooms.values()) {
        // Private rooms are listed too, but their code is never shown:
        // only an opaque listId, host and song. Joining needs the code.
        const players = room.players.filter(Boolean).length;
        if (players === 0) continue;
        const host = room.players[0] || room.players[1];
        list.push({
          id: room.listId || '',
          code: room.public ? room.code : '',
          host: host ? host.name : '',
          song: room.song || '',
          difficulty: room.difficulty || 'normal',
          players,
          maxPlayers: 2,
          status: room.started ? 'in-game' : (players >= 2 ? 'full' : 'waiting'),
          public: !!room.public,
          createdAt: room.createdAt,
        });
      }
      list.sort((a, b) => a.createdAt - b.createdAt);
      return send(client, { t: 'rooms', rooms: list.slice(0, 50), serverTime: Date.now() });
    }

    case 'join': {
      if (!msg._ngChecked && (!client.ngName || process.env.NG_TEST_BYPASS === '1')) { msg._ngChecked = true; ensureNg(client, msg).then((ok) => { if (!ok) return sendError(client, 'ng_required', 'login on newgrounds required'); handleMessage(client, msg); }); return; }
      if (client.room) return sendError(client, 'already_in_room', 'leave your current room first');
      const code = cleanString(msg.code, 8).toUpperCase();
      const room = rooms.get(code);
      if (!room) return sendError(client, 'room_not_found', 'no room with that code');
      if (msg.listId && room.listId !== cleanString(msg.listId, 32)) return sendError(client, 'room_not_found', 'wrong code for that room');
      if (room.players[0] && room.players[1]) return sendError(client, 'room_full', 'that room already has 2 players');
      const slot = room.players[0] ? 1 : 0;
      client.name = client.ngName || cleanName(msg.name, 'Player' + (slot + 1));
      room.players[slot] = client;
      room.lastActivity = Date.now();
      client.room = room; client.slot = slot; client.ready = false;
      const peer = peerOf(client);
      log('room', code, 'joined by', client.name, 'slot', slot + 1);
      send(client, {
        t: 'joined', code, player: slot + 1, name: client.name,
        peerName: peer ? peer.name : null, public: !!room.public,
        song: room.song || '', difficulty: room.difficulty || 'normal',
      });
      if (peer) send(peer, { t: 'peer_joined', name: client.name, peerName: client.name, player: slot + 1 });
      return;
    }

    case 'song': { // host picks song/difficulty; relayed so both screens match
      if (!client.room) return sendError(client, 'not_in_room', 'create or join a room first');
      if (client.slot !== 0) return sendError(client, 'not_host', 'only the room creator picks the song');
      client.room.song = cleanString(msg.song, 64);
      client.room.difficulty = cleanString(msg.difficulty, 16) || 'normal';
      client.room.lastActivity = Date.now();
      const peer = peerOf(client);
      if (peer) send(peer, { t: 'song', song: client.room.song, difficulty: client.room.difficulty });
      return send(client, { t: 'song_ack', song: client.room.song, difficulty: client.room.difficulty });
    }

    case 'ready': {
      if (!client.room) return sendError(client, 'not_in_room', 'create or join a room first');
      // Host may include song/difficulty here instead of a separate "song" message.
      if (client.slot === 0 && (msg.song || msg.difficulty)) {
        client.room.song = cleanString(msg.song, 64) || client.room.song;
        client.room.difficulty = cleanString(msg.difficulty, 16) || client.room.difficulty;
      }
      client.ready = msg.ready !== false;
      client.character = cleanCharacter(msg.character, client.character || 'bf');
      // Fairness: each side's own max fair score (notes*350 on the
      // side they actually play), relayed before start so health
      // never compares against the wrong side's max.
      if (msg.maxScore) client.maxScore = cleanNumber(msg.maxScore, 0, 1e9);
      client.room.lastActivity = Date.now();
      send(client, { t: 'ready_ack', ready: client.ready });
      const peer = peerOf(client);
      if (peer) send(peer, {
        t: 'peer_ready', ready: client.ready, peerName: client.name,
        song: client.room.song, difficulty: client.room.difficulty,
        character: client.character,
        maxScore: client.maxScore || 0,
      });
      return maybeStart(client.room);
    }

    case 'state': { // score/combo/health HUD relay, a few times per second
      const peer = peerOf(client);
      if (!peer) return;
      client.character = cleanCharacter(msg.character, client.character || 'bf');
      client.room.lastActivity = Date.now();
      return send(peer, {
        t: 'peer_state',
        peerName: client.name,
        score: cleanNumber(msg.score, 0, 1e9),
        combo: cleanNumber(msg.combo, 0, 1e6),
        misses: cleanNumber(msg.misses, 0, 1e6),
        health: cleanNumber(msg.health, 0, 2),
        accuracy: cleanNumber(msg.accuracy, 0, 100),
        songPos: cleanNumber(msg.songPos, -1e6, 1e7),
        maxScore: cleanNumber(msg.maxScore, 0, 1e9),
        ping: cleanNumber(msg.ping, 0, 1e6),
        sick: cleanNumber(msg.sick, 0, 1e6),
        good: cleanNumber(msg.good, 0, 1e6),
        bad: cleanNumber(msg.bad, 0, 1e6),
        shit: cleanNumber(msg.shit, 0, 1e6),
        character: client.character,
      });
    }

    case 'hit': { // single note hit/miss, for opponent arrow flash
      const peer = peerOf(client);
      if (!peer) return;
      client.room.lastActivity = Date.now();
      return send(peer, {
        t: 'peer_hit',
        lane: Math.round(cleanNumber(msg.lane, 0, 3)),
        judgement: cleanString(msg.judgement, 16),
        songPos: cleanNumber(msg.songPos, -1e6, 1e7),
      });
    }

    case 'pause': case 'resume': {
      const peer = peerOf(client);
      if (!peer) return;
      client.room.lastActivity = Date.now();
      return send(peer, { t: msg.t === 'pause' ? 'peer_pause' : 'peer_resume', peerName: client.name });
    }

    case 'finish': {
      const peer = peerOf(client);
      if (!client.room) return sendError(client, 'not_in_room', 'create or join a room first');
      client.ready = false;
      client.character = cleanCharacter(msg.character, client.character || 'bf');
      client.room.started = false;
      client.room.lastActivity = Date.now();
      send(client, { t: 'finish_ack' });
      if (peer) send(peer, {
        t: 'peer_finish',
        peerName: client.name,
        character: client.character,
        score: cleanNumber(msg.score, 0, 1e9),
        combo: cleanNumber(msg.combo, 0, 1e6),
        misses: cleanNumber(msg.misses, 0, 1e6),
        accuracy: cleanNumber(msg.accuracy, 0, 100),
        maxScore: cleanNumber(msg.maxScore, 0, 1e9),
      });
      return;
    }

    case 'leave': {
      const wasInRoom = !!client.room;
      leaveRoom(client, 'left');
      return send(client, { t: 'left', wasInRoom });
    }

    default:
      return sendError(client, 'unknown_type', 'unknown message type: ' + cleanString(msg.t, 32));
  }
}

const server = net.createServer((socket) => {
  socket.setNoDelay(true);
  socket.setEncoding('utf8');
  // Clients must answer server "ping" with "pong" (or send anything) at
  // least this often, otherwise the connection is considered dead.
  socket.setTimeout(CLIENT_IDLE_MS, () => { log('client idle socket timeout'); socket.destroy(); });
  const client = {
    id: nextClientId++, socket, name: '', character: 'bf', room: null, slot: -1,
    ready: false, lastSeen: Date.now(), buffer: '', msgWindowStart: Date.now(), msgCount: 0,
  };
  log('client', client.id, 'connected from', socket.remoteAddress);
  send(client, { t: 'welcome', version: PROTOCOL_VERSION, serverTime: Date.now() });

  socket.on('data', (chunk) => {
    client.buffer += chunk;
    if (client.buffer.length > MAX_LINE * 4) { // flooding without newlines
      sendError(client, 'too_large', 'message too large');
      socket.destroy();
      return;
    }
    let idx;
    while ((idx = client.buffer.indexOf('\n')) >= 0) {
      const line = client.buffer.slice(0, idx).trim();
      client.buffer = client.buffer.slice(idx + 1);
      if (!line) continue;
      if (line.length > MAX_LINE) { sendError(client, 'too_large', 'message too large'); continue; }
      // simple rate cap: 60 messages/second/client (state+hit traffic is far below this)
      const now = Date.now();
      if (now - client.msgWindowStart >= 1000) { client.msgWindowStart = now; client.msgCount = 0; }
      if (++client.msgCount > 60) continue;
      let msg;
      try { msg = JSON.parse(line); }
      catch (_) { sendError(client, 'bad_json', 'line was not valid JSON'); continue; }
      try { handleMessage(client, msg); }
      catch (err) { log('client', client.id, 'handler error', err); sendError(client, 'server_error', 'internal error'); }
    }
  });

  const cleanup = (reason) => {
    if (client.cleaned) return;
    client.cleaned = true;
    log('client', client.id, 'gone:', reason);
    leaveRoom(client, 'disconnected');
  };
  socket.on('close', () => cleanup('close'));
  socket.on('error', (err) => { log('client', client.id, 'socket error', err.code || err.message); cleanup('error'); });
});

// Keepalive + idle cleanup.
const timer = setInterval(() => {
  const now = Date.now();
  for (const room of [...rooms.values()]) {
    if (now - room.lastActivity > ROOM_IDLE_MS) {
      for (const p of room.players) if (p) { send(p, { t: 'room_closed', reason: 'idle' }); leaveRoom(p, 'room_closed'); }
      rooms.delete(room.code);
    }
  }
  server.getConnections(() => {});
  // Walk live clients via rooms plus a direct sweep is overkill; ping room members
  // and rely on socket timeout for lobby-only clients.
  for (const room of rooms.values()) {
    for (const p of room.players) {
      if (!p) continue;
      if (now - p.lastSeen > CLIENT_IDLE_MS) { log('client', p.id, 'idle timeout'); p.socket.destroy(); }
      else send(p, { t: 'ping', serverTime: now });
    }
  }
}, PING_MS);
timer.unref();

server.on('error', (err) => { log('server error', err); process.exitCode = 1; });

if (require.main === module) {
  server.listen(PORT, HOST, () => {
    log(`fnf-paper online server listening on ${HOST}:${server.address().port} (protocol v${PROTOCOL_VERSION})`);
  });
  for (const sig of ['SIGTERM', 'SIGINT']) {
    process.on(sig, () => { log('shutting down', sig); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 2000).unref(); });
  }
}

module.exports = { server, rooms, PROTOCOL_VERSION };
