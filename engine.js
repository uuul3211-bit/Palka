/* Шахматный движок: правила, поиск, уровни Эло.
   Работает в браузере, в Web Worker и в Node.js (сервер использует его для проверки ходов). */
(function (global) {
  'use strict';

  const P = 1, N = 2, B = 3, R = 4, Q = 5, K = 6;
  const VAL = [0, 100, 320, 330, 500, 900, 20000];
  const EV = [0, 100, 320, 330, 500, 900, 0];
  const INF = 1000000, MATE = 100000;
  const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

  const KN = [[-2, -1], [-2, 1], [-1, -2], [-1, 2], [1, -2], [1, 2], [2, -1], [2, 1]];
  const KG = [[-1, -1], [-1, 0], [-1, 1], [0, -1], [0, 1], [1, -1], [1, 0], [1, 1]];
  const DG = [[-1, -1], [-1, 1], [1, -1], [1, 1]];
  const OR = [[-1, 0], [1, 0], [0, -1], [0, 1]];

  // биты прав на рокировку: 1 = белые короткая, 2 = белые длинная, 4 = чёрные короткая, 8 = чёрные длинная
  const CMASK = new Int8Array(64).fill(15);
  CMASK[60] = 12; CMASK[63] = 14; CMASK[56] = 13;
  CMASK[4] = 3; CMASK[7] = 11; CMASK[0] = 7;

  function sqName(s) { return 'abcdefgh'[s & 7] + (8 - (s >> 3)); }

  function isAttacked(b, sq, by) {
    const r = sq >> 3, f = sq & 7;
    const pr = r + (by === 1 ? 1 : -1);
    if (pr >= 0 && pr < 8) {
      if (f > 0 && b[pr * 8 + f - 1] === by * P) return true;
      if (f < 7 && b[pr * 8 + f + 1] === by * P) return true;
    }
    for (let i = 0; i < 8; i++) {
      let nr = r + KN[i][0], nf = f + KN[i][1];
      if (nr >= 0 && nr < 8 && nf >= 0 && nf < 8 && b[nr * 8 + nf] === by * N) return true;
      nr = r + KG[i][0]; nf = f + KG[i][1];
      if (nr >= 0 && nr < 8 && nf >= 0 && nf < 8 && b[nr * 8 + nf] === by * K) return true;
    }
    for (let i = 0; i < 4; i++) {
      let dr = DG[i][0], df = DG[i][1];
      let nr = r + dr, nf = f + df;
      while (nr >= 0 && nr < 8 && nf >= 0 && nf < 8) {
        const p = b[nr * 8 + nf];
        if (p !== 0) { if (p === by * B || p === by * Q) return true; break; }
        nr += dr; nf += df;
      }
      dr = OR[i][0]; df = OR[i][1];
      nr = r + dr; nf = f + df;
      while (nr >= 0 && nr < 8 && nf >= 0 && nf < 8) {
        const p = b[nr * 8 + nf];
        if (p !== 0) { if (p === by * R || p === by * Q) return true; break; }
        nr += dr; nf += df;
      }
    }
    return false;
  }

  class Position {
    constructor() {
      this.b = new Int8Array(64);
      this.turn = 1;
      this.castle = 0;
      this.ep = -1;
      this.half = 0;
      this.full = 1;
      this.ksq = [60, 4];
      this.stack = [];
    }

    static fromFEN(fen) {
      const p = new Position();
      const parts = fen.trim().split(/\s+/);
      let r = 0, f = 0;
      for (const ch of parts[0]) {
        if (ch === '/') { r++; f = 0; }
        else if (ch >= '1' && ch <= '8') { f += +ch; }
        else {
          const lower = ch.toLowerCase();
          const t = 'pnbrqk'.indexOf(lower) + 1;
          const col = ch === lower ? -1 : 1;
          p.b[r * 8 + f] = col * t;
          if (t === K) p.ksq[col === 1 ? 0 : 1] = r * 8 + f;
          f++;
        }
      }
      p.turn = parts[1] === 'b' ? -1 : 1;
      const c = parts[2] || '-';
      p.castle = (c.includes('K') ? 1 : 0) | (c.includes('Q') ? 2 : 0) | (c.includes('k') ? 4 : 0) | (c.includes('q') ? 8 : 0);
      p.ep = parts[3] && parts[3] !== '-' ? (8 - (+parts[3][1])) * 8 + (parts[3].charCodeAt(0) - 97) : -1;
      p.half = +parts[4] || 0;
      p.full = +parts[5] || 1;
      return p;
    }

    toFEN() {
      let s = '';
      for (let r = 0; r < 8; r++) {
        let e = 0;
        for (let f = 0; f < 8; f++) {
          const p = this.b[r * 8 + f];
          if (p === 0) { e++; continue; }
          if (e) { s += e; e = 0; }
          const ch = 'pnbrqk'[Math.abs(p) - 1];
          s += p > 0 ? ch.toUpperCase() : ch;
        }
        if (e) s += e;
        if (r < 7) s += '/';
      }
      const c = (this.castle & 1 ? 'K' : '') + (this.castle & 2 ? 'Q' : '') + (this.castle & 4 ? 'k' : '') + (this.castle & 8 ? 'q' : '');
      return s + ' ' + (this.turn === 1 ? 'w' : 'b') + ' ' + (c || '-') + ' ' + (this.ep >= 0 ? sqName(this.ep) : '-') + ' ' + this.half + ' ' + this.full;
    }

    // ключ позиции для троекратного повторения
    key() {
      let ep = -1;
      const b = this.b, e = this.ep;
      if (e >= 0) {
        const f = e & 7;
        if (this.turn === 1) {
          if ((f > 0 && b[e + 7] === P) || (f < 7 && b[e + 9] === P)) ep = e;
        } else {
          if ((f > 0 && b[e - 9] === -P) || (f < 7 && b[e - 7] === -P)) ep = e;
        }
      }
      return b.join('') + '|' + this.turn + '|' + this.castle + '|' + ep;
    }

    isAtt(sq, by) { return isAttacked(this.b, sq, by); }

    inCheck() { return isAttacked(this.b, this.ksq[this.turn === 1 ? 0 : 1], -this.turn); }

    pseudo() {
      const b = this.b, t = this.turn, ms = [];
      const addPawn = (s, to, promo) => {
        if (promo) { ms.push(s | (to << 6) | (Q << 12), s | (to << 6) | (R << 12), s | (to << 6) | (B << 12), s | (to << 6) | (N << 12)); }
        else ms.push(s | (to << 6));
      };
      for (let s = 0; s < 64; s++) {
        const p = b[s];
        if (p === 0 || (p > 0) !== (t > 0)) continue;
        const ap = p > 0 ? p : -p;
        const r = s >> 3, f = s & 7;
        if (ap === P) {
          const dr = t === 1 ? -1 : 1;
          const startR = t === 1 ? 6 : 1;
          const lastR = t === 1 ? 0 : 7;
          const nr = r + dr;
          if (nr >= 0 && nr < 8) {
            const fwd = nr * 8 + f;
            if (b[fwd] === 0) {
              addPawn(s, fwd, nr === lastR);
              if (r === startR && b[fwd + dr * 8] === 0) ms.push(s | ((fwd + dr * 8) << 6));
            }
            for (let df = -1; df <= 1; df += 2) {
              const nf = f + df;
              if (nf < 0 || nf > 7) continue;
              const to = nr * 8 + nf;
              const tp = b[to];
              if (tp !== 0 && (tp > 0) !== (t > 0)) addPawn(s, to, nr === lastR);
              else if (tp === 0 && to === this.ep) ms.push(s | (to << 6));
            }
          }
        } else if (ap === N || ap === K) {
          const arr = ap === N ? KN : KG;
          for (let i = 0; i < 8; i++) {
            const nr = r + arr[i][0], nf = f + arr[i][1];
            if (nr < 0 || nr > 7 || nf < 0 || nf > 7) continue;
            const to = nr * 8 + nf, tp = b[to];
            if (tp === 0 || (tp > 0) !== (t > 0)) ms.push(s | (to << 6));
          }
        } else {
          for (let k = 0; k < 2; k++) {
            if (k === 0 && ap === R) continue;
            if (k === 1 && ap === B) continue;
            const dirs = k === 0 ? DG : OR;
            for (let i = 0; i < 4; i++) {
              const dr = dirs[i][0], df = dirs[i][1];
              let nr = r + dr, nf = f + df;
              while (nr >= 0 && nr < 8 && nf >= 0 && nf < 8) {
                const to = nr * 8 + nf, tp = b[to];
                if (tp === 0) ms.push(s | (to << 6));
                else { if ((tp > 0) !== (t > 0)) ms.push(s | (to << 6)); break; }
                nr += dr; nf += df;
              }
            }
          }
        }
      }
      // рокировка
      if (t === 1) {
        if ((this.castle & 1) && b[60] === K && b[61] === 0 && b[62] === 0 && b[63] === R &&
          !isAttacked(b, 60, -1) && !isAttacked(b, 61, -1)) ms.push(60 | (62 << 6));
        if ((this.castle & 2) && b[60] === K && b[59] === 0 && b[58] === 0 && b[57] === 0 && b[56] === R &&
          !isAttacked(b, 60, -1) && !isAttacked(b, 59, -1)) ms.push(60 | (58 << 6));
      } else {
        if ((this.castle & 4) && b[4] === -K && b[5] === 0 && b[6] === 0 && b[7] === -R &&
          !isAttacked(b, 4, 1) && !isAttacked(b, 5, 1)) ms.push(4 | (6 << 6));
        if ((this.castle & 8) && b[4] === -K && b[3] === 0 && b[2] === 0 && b[1] === 0 && b[0] === -R &&
          !isAttacked(b, 4, 1) && !isAttacked(b, 3, 1)) ms.push(4 | (2 << 6));
      }
      return ms;
    }

    legal() {
      const ms = this.pseudo(), out = [], t = this.turn, ki = t === 1 ? 0 : 1;
      for (let i = 0; i < ms.length; i++) {
        const m = ms[i];
        this.make(m);
        if (!isAttacked(this.b, this.ksq[ki], -t)) out.push(m);
        this.unmake();
      }
      return out;
    }

    make(m) {
      const from = m & 63, to = (m >> 6) & 63, promo = (m >> 12) & 7;
      const b = this.b;
      const p = b[from];
      const col = p > 0 ? 1 : -1;
      const ap = p > 0 ? p : -p;
      const u = { m, p, cap: b[to], capSq: to, castle: this.castle, ep: this.ep, half: this.half };
      if (ap === P && to === this.ep && u.cap === 0 && (from & 7) !== (to & 7)) {
        const cs = to + (col === 1 ? 8 : -8);
        u.cap = b[cs]; u.capSq = cs; b[cs] = 0;
      }
      b[to] = promo ? col * promo : p;
      b[from] = 0;
      if (ap === K) {
        this.ksq[col === 1 ? 0 : 1] = to;
        if (to - from === 2) { b[from + 1] = b[from + 3]; b[from + 3] = 0; }
        else if (from - to === 2) { b[from - 1] = b[from - 4]; b[from - 4] = 0; }
      }
      this.castle &= CMASK[from] & CMASK[to];
      this.ep = (ap === P && Math.abs(to - from) === 16) ? (from + to) >> 1 : -1;
      this.half = (ap === P || u.cap !== 0) ? 0 : this.half + 1;
      if (col === -1) this.full++;
      this.turn = -this.turn;
      this.stack.push(u);
    }

    unmake() {
      const u = this.stack.pop();
      const m = u.m, from = m & 63, to = (m >> 6) & 63;
      const b = this.b;
      this.turn = -this.turn;
      if (this.turn === -1) this.full--;
      const ap = u.p > 0 ? u.p : -u.p;
      b[from] = u.p;
      b[to] = 0;
      if (u.cap !== 0) b[u.capSq] = u.cap;
      if (ap === K) {
        this.ksq[u.p > 0 ? 0 : 1] = from;
        if (to - from === 2) { b[from + 3] = b[from + 1]; b[from + 1] = 0; }
        else if (from - to === 2) { b[from - 4] = b[from - 1]; b[from - 1] = 0; }
      }
      this.castle = u.castle; this.ep = u.ep; this.half = u.half;
    }

    insufficient() {
      let minor = 0;
      for (let s = 0; s < 64; s++) {
        const a = Math.abs(this.b[s]);
        if (a === 0 || a === K) continue;
        if (a === N || a === B) minor++; else return false;
      }
      return minor <= 1;
    }

    // keys: массив ключей позиций партии (включая текущую)
    outcome(keys) {
      const ms = this.legal();
      if (ms.length === 0) return this.inCheck() ? { winner: -this.turn, reason: 'checkmate' } : { winner: 0, reason: 'stalemate' };
      if (this.insufficient()) return { winner: 0, reason: 'insufficient' };
      if (this.half >= 100) return { winner: 0, reason: 'fifty' };
      if (keys) {
        const k = this.key();
        let c = 0;
        for (let i = 0; i < keys.length; i++) if (keys[i] === k) c++;
        if (c >= 3) return { winner: 0, reason: 'repetition' };
      }
      return null;
    }

    // запись хода (вызывать до make)
    san(m) {
      const from = m & 63, to = (m >> 6) & 63, promo = (m >> 12) & 7;
      const p = this.b[from], ap = Math.abs(p);
      let s;
      if (ap === K && Math.abs(to - from) === 2) s = to > from ? 'O-O' : 'O-O-O';
      else {
        s = '';
        const isCap = this.b[to] !== 0 || (ap === P && to === this.ep && (from & 7) !== (to & 7));
        if (ap !== P) {
          s += 'PNBRQK'[ap - 1];
          const others = this.legal().filter(o => o !== m && ((o >> 6) & 63) === to && Math.abs(this.b[o & 63]) === ap);
          if (others.length) {
            const sameFile = others.some(o => (o & 7) === (from & 7));
            const sameRank = others.some(o => (o >> 3) === (from >> 3));
            if (!sameFile) s += sqName(from)[0];
            else if (!sameRank) s += sqName(from)[1];
            else s += sqName(from);
          }
        } else if (isCap) s += sqName(from)[0];
        if (isCap) s += 'x';
        s += sqName(to);
        if (promo) s += '=' + 'PNBRQK'[promo - 1];
      }
      this.make(m);
      const chk = this.inCheck();
      const has = chk ? this.legal().length > 0 : true;
      this.unmake();
      if (chk) s += has ? '+' : '#';
      return s;
    }
  }

  // ---------- оценка ----------
  const PST = [null,
    [0, 0, 0, 0, 0, 0, 0, 0, 50, 50, 50, 50, 50, 50, 50, 50, 10, 10, 20, 30, 30, 20, 10, 10, 5, 5, 10, 25, 25, 10, 5, 5, 0, 0, 0, 20, 20, 0, 0, 0, 5, -5, -10, 0, 0, -10, -5, 5, 5, 10, 10, -20, -20, 10, 10, 5, 0, 0, 0, 0, 0, 0, 0, 0],
    [-50, -40, -30, -30, -30, -30, -40, -50, -40, -20, 0, 0, 0, 0, -20, -40, -30, 0, 10, 15, 15, 10, 0, -30, -30, 5, 15, 20, 20, 15, 5, -30, -30, 0, 15, 20, 20, 15, 0, -30, -30, 5, 10, 15, 15, 10, 5, -30, -40, -20, 0, 5, 5, 0, -20, -40, -50, -40, -30, -30, -30, -30, -40, -50],
    [-20, -10, -10, -10, -10, -10, -10, -20, -10, 0, 0, 0, 0, 0, 0, -10, -10, 0, 5, 10, 10, 5, 0, -10, -10, 5, 5, 10, 10, 5, 5, -10, -10, 0, 10, 10, 10, 10, 0, -10, -10, 10, 10, 10, 10, 10, 10, -10, -10, 5, 0, 0, 0, 0, 5, -10, -20, -10, -10, -10, -10, -10, -10, -20],
    [0, 0, 0, 0, 0, 0, 0, 0, 5, 10, 10, 10, 10, 10, 10, 5, -5, 0, 0, 0, 0, 0, 0, -5, -5, 0, 0, 0, 0, 0, 0, -5, -5, 0, 0, 0, 0, 0, 0, -5, -5, 0, 0, 0, 0, 0, 0, -5, -5, 0, 0, 0, 0, 0, 0, -5, 0, 0, 0, 5, 5, 0, 0, 0],
    [-20, -10, -10, -5, -5, -10, -10, -20, -10, 0, 0, 0, 0, 0, 0, -10, -10, 0, 5, 5, 5, 5, 0, -10, -5, 0, 5, 5, 5, 5, 0, -5, 0, 0, 5, 5, 5, 5, 0, -5, -10, 5, 5, 5, 5, 5, 0, -10, -10, 0, 5, 0, 0, 0, 0, -10, -20, -10, -10, -5, -5, -10, -10, -20]
  ];
  const KM = [-30, -40, -40, -50, -50, -40, -40, -30, -30, -40, -40, -50, -50, -40, -40, -30, -30, -40, -40, -50, -50, -40, -40, -30, -30, -40, -40, -50, -50, -40, -40, -30, -20, -30, -30, -40, -40, -30, -30, -20, -10, -20, -20, -20, -20, -20, -20, -10, 20, 20, 0, 0, 0, 0, 20, 20, 20, 30, 10, 0, 0, 10, 30, 20];
  const KE = [-50, -40, -30, -20, -20, -30, -40, -50, -30, -20, -10, 0, 0, -10, -20, -30, -30, -10, 20, 30, 30, 20, -10, -30, -30, -10, 30, 40, 40, 30, -10, -30, -30, -10, 30, 40, 40, 30, -10, -30, -30, -10, 20, 30, 30, 20, -10, -30, -30, -30, 0, 0, 0, 0, -30, -30, -50, -30, -30, -30, -30, -30, -30, -50];

  function evaluate(pos) {
    const b = pos.b;
    let score = 0, nonPawn = 0;
    for (let s = 0; s < 64; s++) {
      const p = b[s];
      if (p === 0) continue;
      const ap = p > 0 ? p : -p;
      if (ap !== P && ap !== K) nonPawn += EV[ap];
    }
    const eg = nonPawn < 2600;
    for (let s = 0; s < 64; s++) {
      const p = b[s];
      if (p === 0) continue;
      const col = p > 0 ? 1 : -1, ap = p > 0 ? p : -p;
      const idx = col === 1 ? s : (((7 - (s >> 3)) << 3) | (s & 7));
      const pst = ap === K ? (eg ? KE[idx] : KM[idx]) : PST[ap][idx];
      score += col * (EV[ap] + pst);
    }
    return pos.turn === 1 ? score : -score;
  }

  // ---------- поиск ----------
  function moveScore(pos, m) {
    const from = m & 63, to = (m >> 6) & 63, promo = (m >> 12) & 7;
    const b = pos.b;
    let s = 0;
    const vic = b[to];
    if (vic !== 0) s = 100000 + 10 * VAL[Math.abs(vic)] - VAL[Math.abs(b[from])] / 10;
    else if (Math.abs(b[from]) === P && to === pos.ep && (from & 7) !== (to & 7)) s = 101000;
    if (promo) s += 50000 + VAL[promo];
    return s;
  }

  function pick(ms, sc, i) {
    let bi = i;
    for (let j = i + 1; j < ms.length; j++) if (sc[j] > sc[bi]) bi = j;
    if (bi !== i) { const tm = ms[i]; ms[i] = ms[bi]; ms[bi] = tm; const ts = sc[i]; sc[i] = sc[bi]; sc[bi] = ts; }
  }

  function quiesce(pos, alpha, beta, ply, ctx) {
    if (ctx.deadline && (++ctx.nodes & 1023) === 0 && Date.now() > ctx.deadline) ctx.stop = true;
    if (ctx.stop) return 0;
    const stand = evaluate(pos);
    if (stand >= beta) return beta;
    if (stand > alpha) alpha = stand;
    if (ply >= 32) return alpha;
    const all = pos.pseudo(), ms = [];
    for (let i = 0; i < all.length; i++) {
      const m = all[i], to = (m >> 6) & 63, from = m & 63;
      if (pos.b[to] !== 0 || ((m >> 12) & 7) || (Math.abs(pos.b[from]) === P && to === pos.ep && (from & 7) !== (to & 7))) ms.push(m);
    }
    const sc = ms.map(m => moveScore(pos, m));
    const t = pos.turn, ki = t === 1 ? 0 : 1;
    for (let i = 0; i < ms.length; i++) {
      pick(ms, sc, i);
      pos.make(ms[i]);
      if (isAttacked(pos.b, pos.ksq[ki], -t)) { pos.unmake(); continue; }
      const score = -quiesce(pos, -beta, -alpha, ply + 1, ctx);
      pos.unmake();
      if (ctx.stop) return 0;
      if (score >= beta) return beta;
      if (score > alpha) alpha = score;
    }
    return alpha;
  }

  function negamax(pos, depth, alpha, beta, ply, ctx) {
    if (ctx.deadline && (++ctx.nodes & 1023) === 0 && Date.now() > ctx.deadline) ctx.stop = true;
    if (ctx.stop) return 0;
    if (pos.half >= 100) return 0;
    const inChk = pos.inCheck();
    if (inChk && ply < 24) depth++;
    if (depth <= 0) return quiesce(pos, alpha, beta, ply, ctx);
    const ms = pos.pseudo();
    const sc = ms.map(m => moveScore(pos, m));
    const t = pos.turn, ki = t === 1 ? 0 : 1;
    let legalCount = 0;
    for (let i = 0; i < ms.length; i++) {
      pick(ms, sc, i);
      pos.make(ms[i]);
      if (isAttacked(pos.b, pos.ksq[ki], -t)) { pos.unmake(); continue; }
      legalCount++;
      const score = -negamax(pos, depth - 1, -beta, -alpha, ply + 1, ctx);
      pos.unmake();
      if (ctx.stop) return 0;
      if (score > alpha) alpha = score;
      if (alpha >= beta) break;
    }
    if (legalCount === 0) return inChk ? -MATE + ply : 0;
    return alpha;
  }

  function gauss() {
    let u = 0, v = 0;
    while (u === 0) u = Math.random();
    while (v === 0) v = Math.random();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  }

  function shuffle(a) {
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      const t = a[i]; a[i] = a[j]; a[j] = t;
    }
  }

  // Эло -> параметры бота. Значения приблизительные: слабые уровни играют неточно (шум оценки),
  // сильные ищут глубже.
  function levelParams(elo) {
    elo = Math.max(100, Math.min(2400, elo));
    const noise = elo >= 1800 ? 0 : Math.round(350 * Math.exp(-(elo - 400) / 430));
    if (elo < 900) return { depth: 1, noise, time: 0 };
    if (elo < 1500) return { depth: 2, noise, time: 0 };
    if (elo < 1800) return { depth: 3, noise, time: 0 };
    if (elo < 2100) return { depth: 4, noise: 0, time: 1200 };
    if (elo < 2300) return { depth: 6, noise: 0, time: 2000 };
    return { depth: 8, noise: 0, time: 3000 };
  }

  function searchRoot(pos, maxDepth, timeMs, noise) {
    const root = pos.legal();
    if (!root.length) return null;
    if (root.length === 1) return { move: root[0], score: 0 };
    shuffle(root);
    const ctx = { nodes: 0, deadline: 0, stop: false };
    if (noise > 0) {
      let best = root[0], bs = -Infinity;
      for (const m of root) {
        pos.make(m);
        let sc = -negamax(pos, maxDepth - 1, -INF, INF, 1, ctx);
        pos.unmake();
        sc += gauss() * noise;
        if (sc > bs) { bs = sc; best = m; }
      }
      return { move: best, score: bs };
    }
    ctx.deadline = Date.now() + timeMs;
    let bestMove = root[0], bestScore = 0;
    for (let d = 1; d <= maxDepth; d++) {
      let alpha = -INF, curBest = null, curScore = -INF;
      for (const m of root) {
        pos.make(m);
        const sc = -negamax(pos, d - 1, -INF, -alpha, 1, ctx);
        pos.unmake();
        if (ctx.stop) break;
        if (sc > curScore) { curScore = sc; curBest = m; }
        if (sc > alpha) alpha = sc;
      }
      if (ctx.stop || curBest === null) break;
      bestMove = curBest; bestScore = curScore;
      const i = root.indexOf(bestMove);
      root.splice(i, 1); root.unshift(bestMove);
      if (Math.abs(bestScore) > MATE - 100) break;
    }
    return { move: bestMove, score: bestScore };
  }

  function findMove(fen, elo) {
    const pos = Position.fromFEN(fen);
    const lp = levelParams(elo);
    return searchRoot(pos, lp.depth, lp.time, lp.noise);
  }

  // оценка всех ходов позиции (для разбора партии): [{move, score}] с точки зрения ходящего
  function scoreMoves(fen, depth) {
    const pos = Position.fromFEN(fen);
    const root = pos.legal(), ctx = { nodes: 0, deadline: 0, stop: false }, out = [];
    for (const m of root) {
      pos.make(m);
      const sc = -negamax(pos, depth - 1, -INF, INF, 1, ctx);
      pos.unmake();
      out.push({ move: m, score: sc });
    }
    return out;
  }

  function perft(pos, d) {
    if (d === 0) return 1;
    const ms = pos.legal();
    if (d === 1) return ms.length;
    let n = 0;
    for (const m of ms) { pos.make(m); n += perft(pos, d - 1); pos.unmake(); }
    return n;
  }

  const api = {
    Position, findMove, scoreMoves, levelParams, perft, sqName, START,
    mv: (f, t, p) => f | (t << 6) | ((p || 0) << 12),
    dec: m => ({ from: m & 63, to: (m >> 6) & 63, promo: (m >> 12) & 7 })
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else global.Chess = api;

  // режим Web Worker: считаем ход бота вне основного потока
  if (typeof WorkerGlobalScope !== 'undefined' && typeof self !== 'undefined' && self instanceof WorkerGlobalScope) {
    self.onmessage = function (e) {
      const d = e.data;
      let move = -1;
      try { const r = findMove(d.fen, d.elo); if (r) move = r.move; } catch (err) { move = -1; }
      self.postMessage({ id: d.id, move });
    };
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
