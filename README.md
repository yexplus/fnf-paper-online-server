# fnf paper online room server

tiny 1v1 room server for the friday night funkin' paper edition online mode. plain tcp, one json object per line, zero dependencies, node 18 or newer. rooms live in memory only, so restarting the server just drops current rooms, which is fine.

files: `server.js` (the server), `test.js` (two simulated clients), `package.json` (`npm start`, `npm test`).

## run locally

```sh
node test.js     # boots the server and simulates two players end to end
PORT=7777 npm start
```

## deploy on railway (free plan + tcp proxy)

the game speaks raw tcp, not http, so this must use railway's tcp proxy, not a normal railway domain. do not generate an http domain for it.

1. go to railway.com and sign up / log in **with github** (the yexplus account). github login matters: it helps the account get the full trial instead of the limited one with restricted ports.
2. in railway: **new project -> deploy from github repo**, pick this repo. railway auto-detects node and runs `npm start`. the files are at the repo root, so no root directory setting is needed.
3. open the service, go to **variables**, add `PORT` = `7777`. this pins the internal port so the tcp proxy target never drifts. (the server reads `TCP_PORT` first if set, then `PORT`, else 7777.)
4. redeploy if railway asks (variable changes trigger a redeploy prompt). check the deploy logs show: `fnf-paper online server listening on 0.0.0.0:7777`
5. open the service **settings -> networking -> tcp proxy**, add a tcp proxy and enter internal port `7777`.
6. railway generates a public address like `something.proxy.rlwy.net:15140`. copy **both** parts: that hostname and that port are what the game connects to. the port is assigned by railway and cannot be chosen; do not use 7777 or 443 from the game.
7. send that `host:port` back so it can be put into the game module, then test from the phone build.

notes:

- free plan: $5 usage credit per month, no credit card. new accounts start on a 30-day trial (one-time $5, no sleep), then switch to the free plan and redeploy.
- on the free plan the service sleeps after about 5-10 minutes without traffic and wakes on the next connection. the first room create/join after idle will be slow; the game client must retry for up to ~60s and show a "waking server..." message instead of failing fast.
- if the $5 credit runs out, the service stops until the next cycle. with no card on file there is no surprise bill.
- nothing here is tied to railway: the same `node server.js` with a `PORT` env var runs unchanged on an oracle cloud free vm (open that tcp port in the security list + host firewall, run it under systemd).

## protocol

one json object per line, utf-8, terminated by `\n`. max 8192 bytes per line, max 60 messages/second/client. the server sends `ping` every 25s; the client must answer `{"t":"pong"}` (any message counts as activity). clients silent for 90s are dropped. rooms idle for 30 minutes are closed. room codes are 4 characters, no look-alikes (no i/l/o/0/1), joining is case-insensitive.

client -> server:

| message | fields | meaning |
|---|---|---|
| `{"t":"create","name":"host","public":false}` | name, public, song, difficulty | create room, become player 1 (host). public rooms are listed, private rooms are code only |
| `{"t":"list"}` | | list active public rooms |
| `{"t":"join","code":"AB3K","name":"guest"}` | code, name | join room as player 2 |
| `{"t":"song","song":"bopeebo","difficulty":"hard"}` | song, difficulty | host only: pick song, relayed to guest |
| `{"t":"ready","ready":true}` | ready; host may add song/difficulty | ready up; both ready starts the song |
| `{"t":"state","score":0,"combo":0,"misses":0,"health":1,"accuracy":100,"songPos":0}` | hud numbers, songPos in ms | relayed to peer, send a few times/sec |
| `{"t":"hit","lane":0,"judgement":"sick","songPos":0}` | lane 0-3 | single note hit/miss, relayed to peer |
| `{"t":"finish","score":0,"combo":0,"misses":0,"accuracy":100}` | final numbers | song finished, relayed to peer |
| `{"t":"leave"}` | | leave room |
| `{"t":"ping","id":1}` | id echoed back | latency check |
| `{"t":"pong"}` | | answer to server ping |

server -> client:

| message | meaning |
|---|---|
| `{"t":"welcome","version":2,"serverTime":...}` | sent on connect |
| `{"t":"created","code":"AB3K","player":1,"name":...,"public":false}` | room created, share the code |
| `{"t":"rooms","rooms":[...]}` | active public rooms: code, host, song, difficulty, players, status waiting/full/in-game. private rooms never listed |
| `{"t":"joined","code":...,"player":2,"peerName":...}` | joined ok |
| `{"t":"peer_joined","name":...}` | the other player arrived |
| `{"t":"song","song":...,"difficulty":...}` / `song_ack` | host song pick / host confirmation |
| `{"t":"ready_ack","ready":true}` / `peer_ready` | your ready state / peer's |
| `{"t":"start","song":...,"difficulty":...,"startInMs":3000,"serverTime":...}` | both ready: start the song after startInMs |
| `{"t":"peer_state",...}` | peer hud numbers (same fields as `state`) |
| `{"t":"peer_hit","lane":0,"judgement":...,"songPos":...}` | peer note hit/miss |
| `{"t":"peer_finish",...}` / `finish_ack` | peer finished / your finish confirmed |
| `{"t":"peer_left","reason":"left"\|"disconnected","name":...}` | peer gone; ready/start reset |
| `{"t":"left","wasInRoom":true}` | you left |
| `{"t":"room_closed","reason":"idle"}` | room expired |
| `{"t":"ping","serverTime":...}` / `{"t":"pong","id":...}` | keepalive / ping reply |
| `{"t":"error","code":...,"message":...}` | codes: `room_not_found`, `room_full`, `already_in_room`, `not_in_room`, `not_host`, `server_full`, `bad_json`, `bad_message`, `too_large`, `unknown_type`, `server_error` |

typical flow: connect -> `welcome` -> host `create` -> guest `join` -> host `peer_joined` -> host `song` -> both `ready` -> both get `start` -> during song exchange `state`/`hit` -> `finish` -> ready again for a rematch or `leave`.
