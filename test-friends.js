'use strict';
/* Тест комнат без сети и без пакета ws: вместо ws подставляется заглушка.
   Запуск: cd server && node test-rooms.js */
process.env.USERS_FILE = require('os').tmpdir() + '/u_' + Date.now() + '.json';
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

function connect() { const c = new FakeClient(); wsServer.emit('connection', c); return c; }
const ID1 = 'a'.repeat(20), ID2 = 'b'.repeat(20), ID3 = 'c'.repeat(20);
const A = connect(), B = connect();
A.say({ t: 'f_hello', id: ID1, name: 'Alice' });
B.say({ t: 'f_hello', id: ID2, name: 'Bob' });
assert.strictEqual(A.last('f_state').me, 'Alice');
// занятый ник и ник по умолчанию
const C = connect(); C.say({ t: 'f_hello', id: ID3, name: 'alice' }); assert(C.last('f_err'));
C.clear(); C.say({ t: 'f_hello', id: ID3, name: 'Игрок' }); assert(C.last('f_err'));
// заявка
A.say({ t: 'f_add', nick: 'bob' });
assert.deepStrictEqual(B.last('f_state').req, ['Alice']);
A.say({ t: 'f_add', nick: 'nobody' }); assert(A.last('f_err'));
// приглашение до дружбы — запрещено
A.say({ t: 'room_create', name: 'Alice', size: 4, id: ID1 });
const code = A.last('room').code;
A.clear(); A.say({ t: 'f_invite', nick: 'Bob', code }); assert(A.last('f_err'));
B.say({ t: 'f_accept', nick: 'Alice' });
assert.strictEqual(A.last('f_state').friends[0].name, 'Bob');
assert.strictEqual(A.last('f_state').friends[0].online, true);
// приглашение
A.clear(); B.clear();
A.say({ t: 'f_invite', nick: 'Bob', code });
assert.strictEqual(B.last('f_invited').code, code);
assert.strictEqual(B.last('f_invited').from, 'Alice');
// Bob заходит в комнату по приглашению (игровое соединение)
const BG = connect(); BG.say({ t: 'room_join', code, name: 'Bob', id: ID2 });
assert.strictEqual(BG.last('room').seats.filter(Boolean).length, 2);
// чужой не может приглашать от имени комнаты, где не сидит
B.clear(); B.say({ t: 'f_invite', nick: 'Alice', code }); // Bob сидит, Alice онлайн: ок
assert(A.last('f_invited'));
// офлайн друг
B.close(); assert.strictEqual(A.last('f_state').friends[0].online, false);
A.clear(); A.say({ t: 'f_invite', nick: 'Bob', code }); assert(A.last('f_err'));
// удаление
A.say({ t: 'f_remove', nick: 'Bob' }); assert.strictEqual(A.last('f_state').friends.length, 0);
console.log('friends tests OK');
process.exit(0);
