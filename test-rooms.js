'use strict';
/* Тест комнат без сети и без пакета ws: вместо ws подставляется заглушка.
   Запуск: cd server && node test-rooms.js */
const Module = require('module');
const EventEmitter = require('events');
const assert = require('assert');

let wsServer = null;
class FakeServer extends EventEmitter { constructor() { super(); this.clients = new Set(); wsServer = this; } }
class FakeClient extends EventEmitter {
  constructor() { super(); this.readyState = 1; this.inbox = []; this.isAlive = true; }
  send(raw) { this.inbox.push(JSON.parse(raw)); }
  ping() {} terminate() { this.close(); }
  close() { if (this.readyState !== 1) return; this.readyState = 3; this.emit('close'); }
  // действия «клиента»
  say(o) { this.emit('message', Buffer.from(JSON.stringify(o))); }
  last(t) { for (let i = this.inbox.length - 1; i >= 0; i--) if (this.inbox[i].t === t) return this.inbox[i]; return null; }
  count(t) { return this.inbox.filter(m => m.t === t).length; }
  clear() { this.inbox = []; }
}
const FakeWS = { Server: FakeServer, OPEN: 1 };
const origLoad = Module._load;
Module._load = function (req, ...rest) { return req === 'ws' ? FakeWS : origLoad.call(this, req, ...rest); };
const origLog = console.log; console.log = () => {};
require('./server.js');
console.log = origLog;

function connect() { const c = new FakeClient(); wsServer.emit('connection', c); return c; }
function mkRoom(size, names) {
  const host = connect(); host.say({ t: 'room_create', name: names[0], size });
  const code = host.last('room').code;
  const others = names.slice(1).map(n => { const c = connect(); c.say({ t: 'room_join', code, name: n }); return c; });
  return { code, players: [host].concat(others) };
}
let n = 0;
function ok(name, fn) { fn(); n++; console.log('ok  ' + name); }

// ходы в формате индексов клиента: строка 0 = 8-я горизонталь
const E2E4 = { from: 52, to: 36, promo: 0 }, E7E5 = { from: 12, to: 28, promo: 0 };
const G1F3 = { from: 62, to: 45, promo: 0 }, B8C6 = { from: 1, to: 18, promo: 0 };

ok('создание комнаты 2 на 2: хозяин на месте 0', () => {
  const h = connect(); h.say({ t: 'room_create', name: 'Аня', size: 4 });
  const r = h.last('room');
  assert.deepStrictEqual([r.size, r.you, r.host, r.seats], [4, 0, true, ['Аня', null, null, null]]);
  assert.strictEqual(r.code.length, 4);
});

ok('вход по коду, нижний регистр кода, места по порядку, хозяин только один', () => {
  const { code, players } = mkRoom(4, ['A', 'B', 'C']);
  assert.deepStrictEqual(players.map(p => p.last('room').you), [0, 1, 2]);
  assert.deepStrictEqual(players.map(p => p.last('room').host), [true, false, false]);
  const d = connect(); d.say({ t: 'room_join', code: code.toLowerCase(), name: 'D' });
  assert.strictEqual(d.last('room').you, 3);
  assert.deepStrictEqual(players[0].last('room').seats, ['A', 'B', 'C', 'D']);
  const e = connect(); e.say({ t: 'room_join', code, name: 'E' });
  assert.strictEqual(e.last('room_err').msg, 'Комната заполнена');
});

ok('неизвестный код', () => {
  const x = connect(); x.say({ t: 'room_join', code: 'ZZZZ', name: 'X' });
  assert.strictEqual(x.last('room_err').msg, 'Комната не найдена');
});

ok('смена места: на занятое нельзя, на свободное можно, рассылка всем', () => {
  const { players } = mkRoom(4, ['A', 'B']);
  const [a, b] = players;
  b.say({ t: 'room_seat', seat: 0 });
  assert.deepStrictEqual(a.last('room').seats, ['A', 'B', null, null]);
  b.say({ t: 'room_seat', seat: 3 });
  assert.deepStrictEqual(a.last('room').seats, ['A', null, null, 'B']);
  assert.strictEqual(b.last('room').you, 3);
  b.say({ t: 'room_seat', seat: 9 });
  assert.deepStrictEqual(a.last('room').seats, ['A', null, null, 'B']);
});

ok('старт: не хозяин игнорируется, неполная комната даёт ошибку', () => {
  const { players } = mkRoom(4, ['A', 'B', 'C']);
  players[1].say({ t: 'room_start' });
  assert.strictEqual(players[1].count('rstart'), 0);
  players[0].say({ t: 'room_start' });
  assert.strictEqual(players[0].last('room_err').msg, 'Не все места заняты');
  assert.strictEqual(players[0].count('rstart'), 0);
});

ok('партия 2 на 2: ходят строго по кругу, чужой ход и нелегальный отбрасываются', () => {
  const { code, players } = mkRoom(4, ['A', 'B', 'C', 'D']);
  const [a, b, c, d] = players;
  const late = connect(); late.say({ t: 'room_join', code, name: 'L' });
  assert.strictEqual(late.count('room_err'), 1);
  a.say({ t: 'room_start' });
  players.forEach((p, i) => { const r = p.last('rstart'); assert.deepStrictEqual([r.size, r.you, r.seats], [4, i, ['A', 'B', 'C', 'D']]); });
  late.clear(); late.say({ t: 'room_join', code, name: 'L' });
  assert.strictEqual(late.last('room_err').msg, 'В этой комнате игра уже идёт');
  players.forEach(p => p.clear());
  b.say(Object.assign({ t: 'move' }, E7E5));          // сейчас не его очередь
  assert.strictEqual(a.count('move') + c.count('move') + d.count('move'), 0);
  c.say(Object.assign({ t: 'move' }, E2E4));          // и не её
  assert.strictEqual(a.count('move'), 0);
  a.say({ t: 'move', from: 52, to: 20, promo: 0 });   // нелегальный
  assert.strictEqual(a.last('error').msg, 'illegal move');
  a.say(Object.assign({ t: 'move' }, E2E4));
  assert.deepStrictEqual([a.count('move'), b.count('move'), c.count('move'), d.count('move')], [0, 1, 1, 1]);
  a.say(Object.assign({ t: 'move' }, E7E5));          // тот же игрок второй раз подряд
  assert.strictEqual(b.count('move'), 1);
  b.say(Object.assign({ t: 'move' }, E7E5));
  c.say(Object.assign({ t: 'move' }, G1F3));
  d.say(Object.assign({ t: 'move' }, B8C6));
  assert.deepStrictEqual([a.count('move'), b.count('move'), c.count('move'), d.count('move')], [3, 3, 3, 3]);
  a.say({ t: 'move', from: 60, to: 52, promo: 0 });   // снова очередь первого (ply 4): Ke1-e2 легален
  assert.strictEqual(b.count('move'), 4);
});

ok('детский мат по кругу: end у всех, победа чёрных, комната удалена', () => {
  const { code, players } = mkRoom(4, ['A', 'B', 'C', 'D']);
  const [a, b, c, d] = players;
  a.say({ t: 'room_start' });
  a.say({ t: 'move', from: 53, to: 45, promo: 0 });   // f3  (место 0)
  b.say({ t: 'move', from: 12, to: 28, promo: 0 });   // e5  (место 1)
  c.say({ t: 'move', from: 54, to: 38, promo: 0 });   // g4  (место 2)
  players.forEach(p => p.clear());
  d.say({ t: 'move', from: 3, to: 39, promo: 0 });    // Qh4# (место 3)
  players.forEach(p => { const e = p.last('end'); assert.deepStrictEqual([e.winner, e.reason], [-1, 'checkmate']); });
  const x = connect(); x.say({ t: 'room_join', code, name: 'X' });
  assert.strictEqual(x.last('room_err').msg, 'Комната не найдена');
});

ok('сдача: проигрывает команда сдавшегося', () => {
  const { players } = mkRoom(4, ['A', 'B', 'C', 'D']);
  players[0].say({ t: 'room_start' });
  players[2].say({ t: 'resign' });  // место 2 = белые 2
  players.forEach(p => { const e = p.last('end'); assert.deepStrictEqual([e.winner, e.reason], [-1, 'resign']); });
});

ok('выход игрока из партии прерывает её у всех', () => {
  const { players } = mkRoom(4, ['A', 'B', 'C', 'D']);
  players[0].say({ t: 'room_start' });
  players[3].close();
  [0, 1, 2].forEach(i => assert.deepStrictEqual([players[i].last('end').winner, players[i].last('end').reason], [0, 'aborted']));
});

ok('выход из лобби: место освобождается, хозяин переходит', () => {
  const { players } = mkRoom(4, ['A', 'B', 'C']);
  players[0].say({ t: 'room_leave' });
  const r = players[1].last('room');
  assert.deepStrictEqual([r.seats, r.host, players[2].last('room').host], [[null, 'B', 'C', null], true, false]);
  players[1].close(); players[2].close();   // пустая комната удаляется без ошибок
});

ok('комната 1 на 1', () => {
  const { players } = mkRoom(2, ['A', 'B']);
  players[0].say({ t: 'room_start' });
  assert.strictEqual(players[1].last('rstart').size, 2);
  players[1].say(Object.assign({ t: 'move' }, E2E4));  // чёрные не могут начать
  assert.strictEqual(players[0].count('move'), 0);
  players[0].say(Object.assign({ t: 'move' }, E2E4));
  assert.strictEqual(players[1].count('move'), 1);
  players[1].say(Object.assign({ t: 'move' }, E7E5));
  assert.strictEqual(players[0].count('move'), 1);
});

console.log('\nПройдено проверок: ' + n);
process.exit(0);
