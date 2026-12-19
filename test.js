'use strict';
/*
 * Local test: boots server.js on an ephemeral port, then simulates two
 * game clients creating/joining a room, readying up, relaying state/hits,
 * finishing, and disconnecting. Also checks bad-code and room-full errors.
 * Run: node test.js   (or npm test)
 */
const net = require('net');
const { spawn } = require('child_process');
const path = require('path');
const assert = require('assert');

function makeClient(port, label) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    socket.setEncoding('utf8');
    const client = { label, socket, buffer: '', queue: [], waiters: [] };
    socket.on('connect', () => resolve(client));
    socket.on('error', reject);
    socket.on('data', (chunk) => {
      client.buffer += chunk;
      let idx;
      while ((idx = client.buffer.indexOf('\n')) >= 0) {
        const line = client.buffer.slice(0, idx).trim();
        client.buffer = client.buffer.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.t === 'ping') { client.send({ t: 'pong' }); continue; }
        const wi = client.waiters.findIndex((w) => w.pred(msg));
        if (wi >= 0) { const [w] = client.waiters.splice(wi, 1); w.resolve(msg); }
        else client.queue.push(msg);
      }
    });
    client.send = (obj) => socket.write(JSON.stringify(obj) + '\n');
    client.waitFor = (pred, what, timeoutMs = 5000) => {
      const qi = client.queue.findIndex(pred);
      if (qi >= 0) return Promise.resolve(client.queue.splice(qi, 1)[0]);
      return new Promise((res, rej) => {
        const waiter = { pred, resolve: res };
        client.waiters.push(waiter);
        setTimeout(() => {
          const i = client.waiters.indexOf(waiter);
          if (i >= 0) { client.waiters.splice(i, 1); rej(new Error(`${label}: timed out waiting for ${what}`)); }
        }, timeoutMs);
      });
    };
    client.waitType = (t) => client.waitFor((m) => m.t === t, t);
  });
}

async function main() {
  const child = spawn(process.execPath, [path.join(__dirname, 'server.js')], {
    env: { ...process.env, PORT: '0', HOST: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  const port = await new Promise((resolve, reject) => {
    const to = setTimeout(() => reject(new Error('server did not start. Log:\n' + serverLog)), 8000);
    child.stdout.on('data', (d) => {
      serverLog += d;
      const m = serverLog.match(/listening on [^:]+:(\d+)/);
      if (m) { clearTimeout(to); resolve(Number(m[1])); }
    });
    child.stderr.on('data', (d) => { serverLog += d; });
    child.on('exit', (code) => { clearTimeout(to); reject(new Error(`server exited early (${code}). Log:\n` + serverLog)); });
  });
  console.log('server up on 127.0.0.1:' + port);

  let b2;
  try {
    const a = await makeClient(port, 'A(host)');
    const b = await makeClient(port, 'B(guest)');
    const c = await makeClient(port, 'C(extra)');
    assert.strictEqual((await a.waitType('welcome')).version, 2);
    await b.waitType('welcome'); await c.waitType('welcome');
    console.log('PASS welcome x3');

    // bad room code
    c.send({ t: 'join', code: 'ZZZZ', name: 'Extra' });
    assert.strictEqual((await c.waitType('error')).code, 'room_not_found');
    console.log('PASS join bad code -> room_not_found');

    // create + join
    a.send({ t: 'create', name: 'Host' });
    const created = await a.waitType('created');
    assert.match(created.code, /^[A-Z2-9]{4}$/);
    assert.strictEqual(created.player, 1);
    console.log('PASS create room, code =', created.code);

    b.send({ t: 'join', code: created.code.toLowerCase(), name: 'Guest' }); // case-insensitive
    const joined = await b.waitType('joined');
    assert.strictEqual(joined.player, 2);
    assert.strictEqual(joined.peerName, 'Host');
    assert.strictEqual((await a.waitType('peer_joined')).name, 'Guest');
    console.log('PASS join room (lowercase code ok), host notified');

    // third player cannot join a full room
    c.send({ t: 'join', code: created.code, name: 'Extra' });
    assert.strictEqual((await c.waitType('error')).code, 'room_full');
    console.log('PASS third join -> room_full');

    // ping/pong with id echo
    a.send({ t: 'ping', id: 42 });
    assert.strictEqual((await a.waitType('pong')).id, 42);
    console.log('PASS ping/pong');

    // host picks song, guest sees it
    a.send({ t: 'song', song: 'bopeebo', difficulty: 'hard' });
    await a.waitType('song_ack');
    const songMsg = await b.waitType('song');
    assert.strictEqual(songMsg.song, 'bopeebo');
    assert.strictEqual(songMsg.difficulty, 'hard');
    console.log('PASS song pick relayed to guest');

    // both ready -> synchronized start for both
    a.send({ t: 'ready', ready: true });
    await a.waitType('ready_ack');
    assert.strictEqual((await b.waitType('peer_ready')).ready, true);
    b.send({ t: 'ready', ready: true });
    const [startA, startB] = await Promise.all([a.waitType('start'), b.waitType('start')]);
    assert.strictEqual(startA.song, 'bopeebo');
    assert.strictEqual(startB.song, 'bopeebo');
    assert.strictEqual(startA.startInMs, 3000);
    console.log('PASS both ready -> start (song bopeebo, startInMs 3000) on both clients');

    // state relay both ways, values preserved
    a.send({ t: 'state', score: 123450, combo: 87, misses: 2, health: 1.25, accuracy: 96.5, songPos: 45210 });
    const st = await b.waitType('peer_state');
    assert.strictEqual(st.score, 123450);
    assert.strictEqual(st.combo, 87);
    assert.strictEqual(st.health, 1.25);
    b.send({ t: 'state', score: 99000, combo: 12, misses: 9, health: 0.4, accuracy: 88.1, songPos: 45280 });
    assert.strictEqual((await a.waitType('peer_state')).score, 99000);
    console.log('PASS state relay both ways');

    // note hit relay
    b.send({ t: 'hit', lane: 2, judgement: 'sick', songPos: 46000 });
    const hit = await a.waitType('peer_hit');
    assert.strictEqual(hit.lane, 2);
    assert.strictEqual(hit.judgement, 'sick');
    console.log('PASS hit relay');

    // finish relay
    a.send({ t: 'finish', score: 200000, combo: 150, misses: 3, accuracy: 97.2 });
    await a.waitType('finish_ack');
    assert.strictEqual((await b.waitType('peer_finish')).score, 200000);
    console.log('PASS finish relay');

    // abrupt disconnect notifies peer
    b.socket.destroy();
    const left = await a.waitType('peer_left');
    assert.strictEqual(left.reason, 'disconnected');
    assert.strictEqual(left.name, 'Guest');
    console.log('PASS disconnect -> peer_left to host');

    // host can leave cleanly; room is then gone
    a.send({ t: 'leave' });
    assert.strictEqual((await a.waitType('left')).wasInRoom, true);
    c.send({ t: 'join', code: created.code, name: 'Extra' });
    assert.strictEqual((await c.waitType('error')).code, 'room_not_found');
    console.log('PASS leave -> room removed');

    // public listed, private not listed
    a.send({ t: 'create', name: 'PubHost', public: true, song: '2hot', difficulty: 'normal' });
    const pub = await a.waitType('created');
    assert.strictEqual(pub.public, true);
    c.send({ t: 'create', name: 'PrivHost' });
    const priv = await c.waitType('created');
    assert.strictEqual(priv.public, false);
    b2 = await makeClient(port, 'D(browser)');
    await b2.waitType('welcome');
    b2.send({ t: 'list' });
    const roomsMsg = await b2.waitType('rooms');
    assert.strictEqual(roomsMsg.rooms.length, 1);
    assert.strictEqual(roomsMsg.rooms[0].code, pub.code);
    assert.strictEqual(roomsMsg.rooms[0].host, 'PubHost');
    assert.strictEqual(roomsMsg.rooms[0].song, '2hot');
    assert.strictEqual(roomsMsg.rooms[0].players, 1);
    assert.strictEqual(roomsMsg.rooms[0].status, 'waiting');
    assert.ok(!roomsMsg.rooms.some(r => r.code === priv.code));
    console.log('PASS list shows public only, private hidden');
    // join public from list
    b2.send({ t: 'join', code: roomsMsg.rooms[0].code, name: 'BrowserGuest' });
    const joinedPub = await b2.waitType('joined');
    assert.strictEqual(joinedPub.public, true);
    assert.strictEqual(joinedPub.song, '2hot');
    console.log('PASS join public room from list');
    b2.socket.destroy();
    a.socket.destroy(); c.socket.destroy();
    console.log('\nALL TESTS PASSED');
  } finally {
    child.kill('SIGTERM');
  }
}

main().catch((err) => { console.error('TEST FAILED:', err.message); process.exit(1); });
