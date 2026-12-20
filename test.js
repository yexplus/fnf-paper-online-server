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
    env: { ...process.env, PORT: '0', HOST: '127.0.0.1', NG_TEST_BYPASS: '1' },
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
    const peerJoined = await a.waitType('peer_joined');
    assert.strictEqual(peerJoined.name, 'Guest');
    assert.strictEqual(peerJoined.peerName, 'Guest');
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
    const peerReady = await b.waitType('peer_ready');
    assert.strictEqual(peerReady.ready, true);
    assert.strictEqual(peerReady.peerName, 'Host');
    b.send({ t: 'ready', ready: true });
    const [startA, startB] = await Promise.all([a.waitType('start'), b.waitType('start')]);
    assert.strictEqual(startA.song, 'bopeebo');
    assert.strictEqual(startB.song, 'bopeebo');
    assert.strictEqual(startA.startInMs, 3000);
    assert.strictEqual(startA.peerName, 'Guest'); // per-recipient
    assert.strictEqual(startB.peerName, 'Host');
    console.log('PASS both ready -> start (song bopeebo, startInMs 3000) on both clients');

    // state relay both ways, values preserved
    a.send({ t: 'state', score: 123450, combo: 87, misses: 2, health: 1.25, accuracy: 96.5, songPos: 45210 });
    const st = await b.waitType('peer_state');
    assert.strictEqual(st.peerName, 'Host');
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
    assert.strictEqual(roomsMsg.rooms.length, 2);
    assert.strictEqual(roomsMsg.rooms[0].code, pub.code);
    const privListed = roomsMsg.rooms.find(r => r.public === false);
    assert.ok(privListed && privListed.code === '' && privListed.id && privListed.host === 'PrivHost');
    assert.strictEqual(roomsMsg.rooms[0].host, 'PubHost');
    assert.strictEqual(roomsMsg.rooms[0].song, '2hot');
    assert.strictEqual(roomsMsg.rooms[0].players, 1);
    assert.strictEqual(roomsMsg.rooms[0].status, 'waiting');
    assert.ok(!roomsMsg.rooms.some(r => r.code === priv.code));
    console.log('PASS list shows public + private locked, private code hidden');
    // join public from list
    b2.send({ t: 'join', code: roomsMsg.rooms[0].code, name: 'BrowserGuest' });
    const joinedPub = await b2.waitType('joined');
    assert.strictEqual(joinedPub.public, true);
    assert.strictEqual(joinedPub.song, '2hot');
    console.log('PASS join public room from list');
    b2.socket.destroy();
    a.socket.destroy(); c.socket.destroy();

    // --- NG username sanitization + peerName relay + open character ids ---
    const e = await makeClient(port, 'E(ng-host)');
    const f = await makeClient(port, 'F(ng-guest)');
    await e.waitType('welcome'); await f.waitType('welcome');
    // quotes, backslash, spaces and punctuation are stripped, never relayed
    e.send({ t: 'create', name: 'Evil"\\Name With Spaces!!', public: true, song: 'eggnog', difficulty: 'hard' });
    const ngCreated = await e.waitType('created');
    assert.strictEqual(ngCreated.name, 'EvilNameWithSpaces');
    assert.match(ngCreated.name, /^[A-Za-z0-9_-]{1,24}$/);
    f.send({ t: 'list' });
    const ngRooms = await f.waitType('rooms');
    assert.strictEqual(ngRooms.rooms.find((r) => r.code === ngCreated.code).host, 'EvilNameWithSpaces');
    console.log('PASS username sanitized on create + list host (quotes/backslash/spaces stripped)');

    // underscore/hyphen usernames pass through unchanged
    f.send({ t: 'join', code: ngCreated.code, name: 'guest_2-x' });
    const ngJoined = await f.waitType('joined');
    assert.strictEqual(ngJoined.name, 'guest_2-x');
    assert.strictEqual(ngJoined.peerName, 'EvilNameWithSpaces');
    const ngPeerJoined = await e.waitType('peer_joined');
    assert.strictEqual(ngPeerJoined.peerName, 'guest_2-x');
    assert.strictEqual(ngPeerJoined.name, 'guest_2-x');
    console.log('PASS peerName in joined/peer_joined, [_-] kept');

    // any character slug relays (not just bf/hex/whitty), with peerName
    e.send({ t: 'ready', ready: true, character: 'pico' });
    await e.waitType('ready_ack');
    const ngReadyF = await f.waitType('peer_ready');
    assert.strictEqual(ngReadyF.character, 'pico');
    assert.strictEqual(ngReadyF.peerName, 'EvilNameWithSpaces');
    f.send({ t: 'ready', ready: true, character: 'senpai-angry2' });
    const ngReadyE = await e.waitType('peer_ready');
    assert.strictEqual(ngReadyE.character, 'senpai-angry2');
    assert.strictEqual(ngReadyE.peerName, 'guest_2-x');
    const [ngStartE, ngStartF] = await Promise.all([e.waitType('start'), f.waitType('start')]);
    assert.strictEqual(ngStartE.peerName, 'guest_2-x');
    assert.strictEqual(ngStartF.peerName, 'EvilNameWithSpaces');
    console.log('PASS non-whitelist characters in peer_ready, peerName in start');

    e.send({ t: 'state', score: 5000, character: 'pico' });
    const ngState = await f.waitType('peer_state');
    assert.strictEqual(ngState.character, 'pico');
    assert.strictEqual(ngState.peerName, 'EvilNameWithSpaces');
    // invalid character id does not overwrite the stored one
    f.send({ t: 'state', score: 4000, character: 'INVALID_UPPER!!' });
    const ngStateE = await e.waitType('peer_state');
    assert.strictEqual(ngStateE.character, 'senpai-angry2');
    assert.strictEqual(ngStateE.peerName, 'guest_2-x');
    console.log('PASS character + peerName in peer_state, invalid id ignored');

    e.send({ t: 'finish', score: 9000, character: 'pico' });
    await e.waitType('finish_ack');
    const ngFinish = await f.waitType('peer_finish');
    assert.strictEqual(ngFinish.character, 'pico');
    assert.strictEqual(ngFinish.peerName, 'EvilNameWithSpaces');
    console.log('PASS character + peerName in peer_finish');
    e.socket.destroy(); f.socket.destroy();

    // truncation, empty-after-strip fallback, invalid character default
    const g = await makeClient(port, 'G(long-name)');
    const h = await makeClient(port, 'H(bad-name)');
    await g.waitType('welcome'); await h.waitType('welcome');
    g.send({ t: 'create', name: 'A'.repeat(40) });
    const longCreated = await g.waitType('created');
    assert.strictEqual(longCreated.name, 'A'.repeat(24));
    h.send({ t: 'join', code: longCreated.code, name: '"\\!!!' });
    const badJoined = await h.waitType('joined');
    assert.strictEqual(badJoined.name, 'Player2');
    assert.strictEqual(badJoined.peerName, 'A'.repeat(24));
    assert.strictEqual((await g.waitType('peer_joined')).peerName, 'Player2');
    g.send({ t: 'ready', ready: true, character: 'NOPE!' });
    await g.waitType('ready_ack');
    const badReady = await h.waitType('peer_ready');
    assert.strictEqual(badReady.character, 'bf'); // never-valid -> default
    assert.strictEqual(badReady.peerName, 'A'.repeat(24));
    console.log('PASS name truncated to 24, invalid-only name -> Player2, invalid character -> bf');
    g.socket.destroy(); h.socket.destroy();

    console.log('\nALL TESTS PASSED');
  } finally {
    child.kill('SIGTERM');
  }
}

main().catch((err) => { console.error('TEST FAILED:', err.message); process.exit(1); });
