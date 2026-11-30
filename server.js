'use strict';
/* Сервер: подбор случайных соперников и комнаты для игры с друзьями (1 на 1 и 2 на 2).
   Запуск: cd server && npm install && npm start   (порт берётся из переменной PORT, по умолчанию 8080)
   Ходы проверяются тем же движком, что и в приложении (../www/engine.js), результат партии определяет сервер. */
const WebSocket = require('ws');
const _fsx = require('fs'), _px = require('path');
const ENGINE = [_px.join(__dirname, '../www/engine.js'), _px.join(__dirname, '../app/src/main/assets/www/engine.js'), _px.join(__dirname, 'engine.js')].find(p => _fsx.existsSync(p));
const { Position, mv, START } = require(ENGINE);

const PORT = process.env.PORT || 8080;
const MOVE_TIMEOUT_MS = 300000;       // случайный соперник: 5 минут на ход
const ROOM_MOVE_TIMEOUT_MS = 300000;  // друзья: 5 минут на ход
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const wss = new WebSocket.Server({ port: PORT, maxPayload: 1024 });

const fs = require('fs'), path = require('path');
const RFILE = path.join(__dirname, 'ratings.json');
let ratings = {}; try { ratings = JSON.parse(fs.readFileSync(RFILE, 'utf8')); } catch (e) {}
let dirty = false;
setInterval(() => { if (dirty) { dirty = false; fs.writeFile(RFILE, JSON.stringify(ratings), () => {}); } }, 5000);
function getR(pid) { return ratings[pid] || (ratings[pid] = { name: 'Игрок', elo: 100, g: 0 }); }

const queue = [];          // { ws, name, elo, pid, since }
const rooms = new Map();   // код -> комната

function send(ws, o) { if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(o)); }
function cleanName(n) {
  const s = String(n || '').replace(/[^\p{L}\p{N} _.\-]/gu, '').trim().slice(0, 16);
  return s || 'Игрок';
}
function removeFromQueue(ws) {
  const i = queue.findIndex(q => q.ws === ws);
  if (i >= 0) queue.splice(i, 1);
}

// ---------- партии ----------
function newGame(players, size, room) {
  const pos = Position.fromFEN(START);
  return { players, size, room: room || null, pos, keys: [pos.key()], ply: 0, over: false, timer: null };
}

function armTimer(game) {
  clearTimeout(game.timer);
  game.timer = setTimeout(
    () => finish(game, -game.pos.turn, 'timeout'),
    game.room ? ROOM_MOVE_TIMEOUT_MS : MOVE_TIMEOUT_MS
  );
}

function finish(game, winner, reason) {
  if (game.over) return;
  game.over = true;
  clearTimeout(game.timer);
  const ranked = game.ranked && !game.room;
  if (ranked) {
    game.pids.forEach((pid, i) => {
      const color = i === 0 ? 1 : -1, r = getR(pid);
      const d = winner === 0 ? 0 : (winner === color ? 30 : -50);
      r.elo = Math.max(0, r.elo + d); r.g++; dirty = true; game.deltas[i] = d;
    });
  }
  game.players.forEach((p, i) => {
    const o = { t: 'end', winner, reason };
    if (ranked) { o.elo = ratings[game.pids[i]].elo; o.delta = game.deltas[i]; }
    send(p, o); p.game = null;
  });
  if (game.room) {
    rooms.delete(game.room.code);
    game.players.forEach(p => { p.room = null; p.seat = undefined; });
  }
}

// ---------- случайный соперник ----------
function startRandomGame(a, b) {
  const whiteFirst = Math.random() < 0.5;
  const white = whiteFirst ? a : b, black = whiteFirst ? b : a;
  const game = newGame([white.ws, black.ws], 2, null);
  game.ranked = true; game.pids = [white.pid, black.pid]; game.deltas = [0, 0];
  white.ws.game = game; white.ws.color = 1;
  black.ws.game = game; black.ws.color = -1;
  send(white.ws, { t: 'start', color: 1, opp: { name: black.name, elo: black.elo } });
  send(black.ws, { t: 'start', color: -1, opp: { name: white.name, elo: white.elo } });
  armTimer(game);
}

function tryMatch() {
  const now = Date.now();
  for (let i = 0; i < queue.length; i++) {
    for (let j = i + 1; j < queue.length; j++) {
      const a = queue[i], b = queue[j];
      // допустимая разница в рейтинге растёт с ожиданием: 150 + 30 за каждую секунду
      const waited = (now - Math.min(a.since, b.since)) / 1000;
      if (Math.abs(a.elo - b.elo) <= 150 + 30 * waited) {
        queue.splice(j, 1); queue.splice(i, 1);
        startRandomGame(a, b);
        return tryMatch();
      }
    }
  }
}
setInterval(tryMatch, 2000);

// ---------- комнаты с друзьями ----------
// Места: 0 = белые 1, 1 = чёрные 1, 2 = белые 2, 3 = чёрные 2. Ходят строго по кругу в этом порядке.
function newCode() {
  for (;;) {
    let c = '';
    for (let i = 0; i < 4; i++) c += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
    if (!rooms.has(c)) return c;
  }
}

function broadcastRoom(room) {
  const names = room.seats.map(p => (p ? p.name : null));
  room.seats.forEach((p, i) => {
    if (p) send(p.ws, { t: 'room', code: room.code, size: room.size, seats: names, you: i, host: p.ws === room.hostWs });
  });
}

function leaveRoom(ws) {
  const room = ws.room;
  if (!room) return;
  ws.room = null;
  if (room.game && !room.game.over) { finish(room.game, 0, 'aborted'); return; }
  const i = room.seats.findIndex(p => p && p.ws === ws);
  if (i >= 0) room.seats[i] = null;
  const left = room.seats.filter(Boolean);
  if (!left.length) { rooms.delete(room.code); return; }
  if (room.hostWs === ws) room.hostWs = left[0].ws;
  broadcastRoom(room);
}

function okPid(id) { return /^[a-z0-9]{16,40}$/.test(String(id)) ? String(id) : null; }
function seatPlayer(room, seat, ws, name, pid) {
  room.seats[seat] = { ws, name, pid: okPid(pid) };
  ws.room = room; ws.seat = seat;
}

function handleRoom(ws, d) {
  if (d.t === 'room_create') {
    if (ws.game || ws.room) return;
    removeFromQueue(ws);
    const size = d.size === 2 ? 2 : 4;
    const room = { code: newCode(), size, seats: new Array(size).fill(null), hostWs: ws, game: null };
    rooms.set(room.code, room);
    seatPlayer(room, 0, ws, cleanName(d.name), d.id);
    broadcastRoom(room);
  } else if (d.t === 'room_join') {
    if (ws.game || ws.room) return;
    const room = rooms.get(String(d.code || '').toUpperCase().trim());
    if (!room) { send(ws, { t: 'room_err', msg: 'Комната не найдена' }); return; }
    if (room.game) { send(ws, { t: 'room_err', msg: 'В этой комнате игра уже идёт' }); return; }
    const free = room.seats.findIndex(p => !p);
    if (free < 0) { send(ws, { t: 'room_err', msg: 'Комната заполнена' }); return; }
    removeFromQueue(ws);
    seatPlayer(room, free, ws, cleanName(d.name), d.id);
    broadcastRoom(room);
  } else if (d.t === 'room_seat') {
    const room = ws.room;
    if (!room || room.game) return;
    const to = d.seat | 0;
    if (to < 0 || to >= room.size || room.seats[to]) return;
    const me = room.seats[ws.seat];
    room.seats[ws.seat] = null;
    room.seats[to] = me;
    ws.seat = to;
    broadcastRoom(room);
  } else if (d.t === 'room_leave') {
    leaveRoom(ws);
  } else if (d.t === 'room_start') {
    const room = ws.room;
    if (!room || room.game || room.hostWs !== ws) return;
    if (room.seats.some(p => !p)) { send(ws, { t: 'room_err', msg: 'Не все места заняты' }); return; }
    const game = newGame(room.seats.map(p => p.ws), room.size, room);
    room.game = game;
    const names = room.seats.map(p => p.name);
    room.seats.forEach((p, i) => {
      p.ws.game = game; p.ws.color = i % 2 === 0 ? 1 : -1;
      send(p.ws, { t: 'rstart', size: room.size, seats: names, you: i });
    });
    armTimer(game);
  }
}

// ---------- друзья ----------
// Аккаунт = id устройства (pid) + уникальный ник. Друзья и заявки хранятся в users.json.
// Присутствие (онлайн/офлайн) — отдельное соединение клиента, не связанное с партией.
const UFILE = process.env.USERS_FILE || path.join(__dirname, 'users.json');
let users = {}; try { users = JSON.parse(fs.readFileSync(UFILE, 'utf8')); } catch (e) {}
let udirty = false;
setInterval(() => { if (udirty) { udirty = false; fs.writeFile(UFILE, JSON.stringify(users), () => {}); } }, 5000);
const byNick = new Map();  // ник в нижнем регистре -> pid
Object.keys(users).forEach(pid => byNick.set(users[pid].name.toLowerCase(), pid));
const online = new Map();  // pid -> ws присутствия
const MAX_FRIENDS = 50;
function nickKey(n) { return cleanName(n).toLowerCase(); }
function pidByNick(n) { return byNick.get(nickKey(n)); }
function pstate(pid) {
  const u = users[pid];
  return {
    t: 'f_state', me: u.name,
    friends: u.friends.filter(f => users[f]).map(f => ({ name: users[f].name, online: online.has(f) })),
    req: u.req.filter(f => users[f]).map(f => users[f].name),
  };
}
function pushState(pid) { const w = online.get(pid); if (w) send(w, pstate(pid)); }
function pushFriends(pid) { users[pid].friends.forEach(pushState); }
function ferr(ws, msg) { send(ws, { t: 'f_err', msg }); }

function handleFriends(ws, d) {
  if (d.t === 'f_hello') {
    const pid = /^[a-z0-9]{16,40}$/.test(String(d.id)) ? String(d.id) : null;
    if (!pid) return;
    const name = cleanName(d.name);
    if (name === 'Игрок') { ferr(ws, 'Придумайте ник в Настройках — «Игрок» занят по умолчанию'); return; }
    const owner = byNick.get(name.toLowerCase());
    if (owner && owner !== pid) { ferr(ws, 'Ник «' + name + '» уже занят. Смените имя в Настройках'); return; }
    const u = users[pid] || (users[pid] = { name, friends: [], req: [] });
    if (u.name.toLowerCase() !== name.toLowerCase()) byNick.delete(u.name.toLowerCase());
    u.name = name; byNick.set(name.toLowerCase(), pid); udirty = true;
    if (ws.fpid && ws.fpid !== pid && online.get(ws.fpid) === ws) online.delete(ws.fpid);
    const old = online.get(pid); if (old && old !== ws) { old.fpid = null; try { old.close(); } catch (e) {} }
    ws.fpid = pid; online.set(pid, ws);
    pushState(pid); pushFriends(pid);
    return;
  }
  const pid = ws.fpid;
  if (!pid || !users[pid]) { ferr(ws, 'Нет ника'); return; }
  const me = users[pid];
  const other = d.nick !== undefined ? pidByNick(d.nick) : null;
  if (d.t === 'f_add') {
    if (!other) { ferr(ws, 'Игрок с таким ником не найден'); return; }
    if (other === pid) { ferr(ws, 'Это вы'); return; }
    if (me.friends.includes(other)) { ferr(ws, 'Уже в друзьях'); return; }
    if (me.req.includes(other)) { // он уже звал меня — сразу дружим
      me.req = me.req.filter(x => x !== other);
      me.friends.push(other); users[other].friends.push(pid);
    } else {
      if (me.friends.length >= MAX_FRIENDS) { ferr(ws, 'Слишком много друзей'); return; }
      if (users[other].req.includes(pid)) { send(ws, { t: 'f_ok', msg: 'Заявка уже отправлена' }); return; }
      if (users[other].req.length >= 30) { ferr(ws, 'У игрока слишком много заявок'); return; }
      users[other].req.push(pid);
      send(ws, { t: 'f_ok', msg: 'Заявка отправлена игроку ' + users[other].name });
    }
    udirty = true; pushState(pid); pushState(other);
  } else if (d.t === 'f_accept') {
    if (!other || !me.req.includes(other)) return;
    me.req = me.req.filter(x => x !== other);
    if (!me.friends.includes(other)) me.friends.push(other);
    if (!users[other].friends.includes(pid)) users[other].friends.push(pid);
    udirty = true; pushState(pid); pushState(other);
  } else if (d.t === 'f_decline') {
    if (!other) return;
    me.req = me.req.filter(x => x !== other); udirty = true; pushState(pid);
  } else if (d.t === 'f_remove') {
    if (!other) return;
    me.friends = me.friends.filter(x => x !== other);
    users[other].friends = users[other].friends.filter(x => x !== pid);
    udirty = true; pushState(pid); pushState(other);
  } else if (d.t === 'f_invite') {
    // приглашение в комнату: приглашающий должен сидеть в ней, друг — быть онлайн
    const code = String(d.code || '').toUpperCase().trim();
    const room = rooms.get(code);
    if (!other || !me.friends.includes(other)) { ferr(ws, 'Этого игрока нет в друзьях'); return; }
    if (!room || room.game || !room.seats.some(p => p && p.pid === pid)) { ferr(ws, 'Сначала создайте комнату'); return; }
    if (!room.seats.some(p => !p)) { ferr(ws, 'В комнате нет свободных мест'); return; }
    const w = online.get(other);
    if (!w) { ferr(ws, users[other].name + ' сейчас не в сети'); return; }
    const now = Date.now(); if (ws.lastInv && now - ws.lastInv < 1500) return; ws.lastInv = now;
    send(w, { t: 'f_invited', from: me.name, code, size: room.size });
    send(ws, { t: 'f_ok', msg: 'Приглашение отправлено: ' + users[other].name });
  }
}

// ---------- соединения ----------
wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', (raw) => {
    let d;
    try { d = JSON.parse(raw.toString()); } catch (e) { return; }
    if (!d || typeof d.t !== 'string') return;

    if (d.t.startsWith('room_')) { handleRoom(ws, d); return; }
    if (d.t.startsWith('f_')) { handleFriends(ws, d); return; }

    if (d.t === 'top') {
      const list = Object.values(ratings).filter(r => r.g > 0).sort((a, b) => b.elo - a.elo).slice(0, 10).map(r => ({ name: r.name, elo: r.elo, g: r.g }));
      send(ws, { t: 'top', list }); return;
    }
    if (d.t === 'draw' || d.t === 'draw_no') {
      const game = ws.game;
      if (!game || game.over) return;
      if (d.t === 'draw_no') { if (game.drawOffer && game.drawOffer !== ws.color) { game.drawOffer = null; game.players.forEach(p => { if (p.color === -ws.color) send(p, { t: 'draw_no' }); }); } return; }
      if (game.drawOffer && game.drawOffer !== ws.color) { finish(game, 0, 'agreement'); return; }
      const now = Date.now(); if (ws.lastDraw && now - ws.lastDraw < 10000) return; ws.lastDraw = now;
      game.drawOffer = ws.color;
      game.players.forEach(p => { if (p.color !== ws.color) send(p, { t: 'draw' }); });
      return;
    }
    if (d.t === 'chat') {
      const game = ws.game, m = d.m | 0;
      if (!game || game.over || m < 0 || m > 11) return;
      const now = Date.now(); if (ws.lastChat && now - ws.lastChat < 1000) return; ws.lastChat = now;
      let nm = ws.name;
      if (!nm && ws.room) { const s = (ws.room.seats || []).find(p => p && p.ws === ws); nm = s && s.name; }
      game.players.forEach(p => { if (p !== ws) send(p, { t: 'chat', m, from: cleanName(nm) }); });
      return;
    }
    if (d.t === 'join') {
      if (ws.game || ws.room || queue.some(q => q.ws === ws)) return;
      const pid = /^[a-z0-9]{16,40}$/.test(String(d.id)) ? String(d.id) : null;
      if (!pid) { send(ws, { t: 'error', msg: 'bad id' }); return; }
      const r = getR(pid); r.name = cleanName(d.name); dirty = true;
      ws.pid = pid; ws.name = r.name;
      send(ws, { t: 'me', elo: r.elo });
      queue.push({ ws, name: r.name, elo: r.elo, pid, since: Date.now() });
      tryMatch();
    } else if (d.t === 'move') {
      const game = ws.game;
      if (!game || game.over) return;
      // чья очередь: в комнатах по кругу по местам, в обычной партии по цвету
      const myTurn = game.room ? ws.seat === game.ply % game.size : game.pos.turn === ws.color;
      if (!myTurn) return;
      const from = d.from | 0, to = d.to | 0, promo = d.promo | 0;
      if (from < 0 || from > 63 || to < 0 || to > 63 || ![0, 2, 3, 4, 5].includes(promo)) return;
      const m = mv(from, to, promo);
      if (!game.pos.legal().includes(m)) { send(ws, { t: 'error', msg: 'illegal move' }); return; }
      game.pos.make(m);
      game.drawOffer = null;
      game.keys.push(game.pos.key());
      game.ply++;
      game.players.forEach(p => { if (p !== ws) send(p, { t: 'move', from, to, promo }); });
      const out = game.pos.outcome(game.keys);
      if (out) finish(game, out.winner, out.reason);
      else armTimer(game);
    } else if (d.t === 'resign') {
      if (ws.game && !ws.game.over) finish(ws.game, -ws.color, 'resign');
    }
  });

  ws.on('close', () => {
    if (ws.fpid && online.get(ws.fpid) === ws) { online.delete(ws.fpid); if (users[ws.fpid]) pushFriends(ws.fpid); }
    removeFromQueue(ws);
    if (ws.room) { leaveRoom(ws); return; }
    // случайная партия: при выходе соперник побеждает
    if (ws.game && !ws.game.over) finish(ws.game, -ws.color, 'disconnect');
  });
  ws.on('error', () => {});
});

// отключаем «мёртвые» соединения (телефон ушёл из сети)
setInterval(() => {
  wss.clients.forEach((ws) => {
    if (!ws.isAlive) return ws.terminate();
    ws.isAlive = false;
    ws.ping();
  });
}, 20000);

console.log('Chess server listening on port ' + PORT);
