// DAMU тест сервері (Cloudflare Workers + бір Durable Object, SQLite).
// Дұрыс жауаптар мен шығарылу жолдары тек осында: оқушыға сұрақтар мұғалім тестті бастағанда ғана,
// ал дұрыс жауаптар сабақ біткенде ғана беріледі. Баллды сервер есептейді.
//
// Барлық сұраныс POST, денесі JSON (text/plain, сондықтан алдын ала OPTIONS сұралмайды):
//   оқушы:   /api/tests  /api/ctl  /api/join  /api/start  /api/cam  /api/prog  /api/warn  /api/left  /api/finish  /api/state  /api/review  /api/ubt
//   мұғалім: /api/t/setup  /api/t/login  /api/t/logout  /api/t/events  /api/t/ctl  /api/t/reset  /api/t/bank
//   тікелей байланыс: /api/ws (WebSocket)
import { DurableObject } from 'cloudflare:workers';

const GRACE = 120000;            // басталғаннан кейін кіруге болатын уақыт
const LATE_FINISH = 120000;      // осыдан кеш келген жұмыс сақталған соңғы жауаптармен бағаланады
const TEACHER_DAYS = 30;
const MAX_BODY = 4_000_000;
const PBKDF2_ITER = 100000;

const enc = new TextEncoder();
const hex = b => Array.from(new Uint8Array(b), x => x.toString(16).padStart(2, '0')).join('');
const rnd = n => hex(crypto.getRandomValues(new Uint8Array(n)));
const sha = async s => hex(await crypto.subtle.digest('SHA-256', enc.encode(s)));
const str = (v, max) => String(v == null ? '' : v).replace(/[|\n\r\t<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const int = (v, lo, hi) => { v = Math.round(Number(v)); return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : lo; };
const normName = s => str(s, 80).toLowerCase().replace(/ё/g, 'е');
class Fail extends Error { constructor(code, status = 400, extra) { super(code); this.code = code; this.status = status; this.extra = extra; } }

async function pwHash(pw, salt) {
  const k = await crypto.subtle.importKey('raw', enc.encode(pw), 'PBKDF2', false, ['deriveBits']);
  return hex(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode(salt), iterations: PBKDF2_ITER }, k, 256));
}
function same(a, b) { if (a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; }

function originOk(origin, env) {
  if (!origin) return false;
  if (String(env.ORIGINS || '').split(',').map(s => s.trim()).includes(origin)) return true;
  return env.DEV === '1' && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
}
function cors(origin) {
  return { 'access-control-allow-origin': origin, vary: 'Origin', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url), origin = req.headers.get('origin') || '';
    if (url.pathname === '/') return new Response('DAMU тест сервері жұмыс істеп тұр.\n', { headers: { 'content-type': 'text/plain; charset=utf-8' } });
    if (!url.pathname.startsWith('/api/')) return new Response('404', { status: 404 });
    if (!originOk(origin, env)) return new Response('forbidden', { status: 403 });
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: { ...cors(origin), 'access-control-allow-methods': 'POST', 'access-control-allow-headers': 'content-type', 'access-control-max-age': '86400' } });
    const stub = env.SCHOOL.get(env.SCHOOL.idFromName('main'), { locationHint: 'eeur' });
    if (url.pathname === '/api/ws') return stub.fetch(req);
    if (req.method !== 'POST') return new Response('405', { status: 405, headers: cors(origin) });
    if (+(req.headers.get('content-length') || 0) > MAX_BODY) return new Response('413', { status: 413, headers: cors(origin) });
    const r = await stub.fetch(req);
    const h = new Headers(r.headers);
    for (const [k, v] of Object.entries(cors(origin))) h.set(k, v);
    return new Response(r.body, { status: r.status, headers: h });
  }
};

/* ---------- бағалау ---------- */
export function qMax(q) { return q.m ? q.m.length : 1; }
// a — экрандағы реттік нөмірлер; perm — нұсқадағы жауаптардың реті
export function grade(q, perm, a) {
  a = Array.isArray(a) ? a : [];
  if (q.m) return q.m.filter((_, r) => a[r] >= 0 && perm[a[r]] === q.r[r]).length;
  const picked = [...new Set(a)].map(k => perm[k]);
  return picked.length === q.r.length && picked.every(x => q.r.includes(x)) ? 1 : 0;
}
function checkTest(t) {
  const bad = m => { throw new Fail('bad_test', 400, { test: t && t.id, why: m }); };
  if (!t || typeof t !== 'object') bad('бос');
  if (!/^[a-z0-9_-]{2,30}$/.test(t.id || '')) bad('id');
  if (typeof t.title !== 'string' || !t.title || typeof t.short !== 'string' || !t.short) bad('атауы');
  if (!(t.min >= 1 && t.min <= 300)) bad('уақыты');
  if (!Array.isArray(t.q) || !t.q.length || !Array.isArray(t.vs) || !t.vs.length) bad('сұрақтары не нұсқалары жоқ');
  t.q.forEach((q, i) => {
    if (typeof q.t !== 'string' || !Array.isArray(q.o) || q.o.length < 2 || !Array.isArray(q.r) || !q.r.length) bad('№' + (i + 1) + ' сұрақ');
    if (q.m && (!Array.isArray(q.m) || q.m.length !== q.r.length)) bad('№' + (i + 1) + ' сәйкестендіру');
    if (q.r.some(k => !Number.isInteger(k) || k < 0 || k >= q.o.length)) bad('№' + (i + 1) + ' дұрыс жауабы');
  });
  t.vs.forEach((v, i) => { if (!Array.isArray(v) || !v.length || v.some(e => { const q = t.q[e[0]], p = e.slice(1); return !q || p.length !== q.o.length || new Set(p).size !== p.length || p.some(k => !Number.isInteger(k) || k < 0 || k >= q.o.length); })) bad((i + 1) + '-нұсқа'); });
}

export class School extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.tests = null;
    this.hits = new Map();
    ctx.blockConcurrencyWhile(async () => {
      this.sql.exec(`
        CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT);
        CREATE TABLE IF NOT EXISTS tests (id TEXT PRIMARY KEY, ord INTEGER, json TEXT, at INTEGER);
        CREATE TABLE IF NOT EXISTS ctl (id INTEGER PRIMARY KEY AUTOINCREMENT, t TEXT, cmd TEXT, sess TEXT, time INTEGER);
        CREATE TABLE IF NOT EXISTS att (id INTEGER PRIMARY KEY AUTOINCREMENT, tok TEXT UNIQUE, t TEXT, akey TEXT, kl TEXT, name TEXT, num TEXT, vi INTEGER, dev TEXT,
          st TEXT, join_at INTEGER, sess TEXT, t0 INTEGER, end_at INTEGER, fin_at INTEGER, ans TEXT, prog TEXT, pts TEXT, score INTEGER, total INTEGER, secs INTEGER,
          fin TEXT, why TEXT, warn INTEGER DEFAULT 0, wk TEXT DEFAULT '', cam TEXT DEFAULT '', lag INTEGER DEFAULT 0);
        CREATE INDEX IF NOT EXISTS att_key ON att (t, akey);
        CREATE INDEX IF NOT EXISTS att_dev ON att (t, dev);
        CREATE TABLE IF NOT EXISTS ev (id INTEGER PRIMARY KEY AUTOINCREMENT, time INTEGER, json TEXT);
        CREATE TABLE IF NOT EXISTS tses (h TEXT PRIMARY KEY, exp INTEGER);`);
    });
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  /* ---------- ортақ ---------- */
  one(q, ...a) { return this.sql.exec(q, ...a).toArray()[0] || null; }
  kvGet(k) { const r = this.one('SELECT v FROM kv WHERE k=?', k); return r ? JSON.parse(r.v) : null; }
  kvSet(k, v) { this.sql.exec('INSERT INTO kv (k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v', k, JSON.stringify(v)); }
  bank() {
    if (!this.tests) { this.tests = new Map(); for (const r of this.sql.exec('SELECT json FROM tests ORDER BY ord, id')) { const t = JSON.parse(r.json); this.tests.set(t.id, t); } }
    return this.tests;
  }
  test(id) { const t = this.bank().get(String(id)); if (!t) throw new Fail('no_test', 404); return t; }
  total(t, vi) { return t.vs[vi].reduce((a, e) => a + qMax(t.q[e[0]]), 0); }
  meta(t) { return { id: t.id, uid: t.uid, short: t.short, classes: t.classes || null, title: t.title, min: t.min, show: t.show !== false, nq: t.vs[0].length, nv: t.vs.length, total: this.total(t, 0), bk: t.bk || '' }; }
  // бір мектептің бәрі бір IP-мен шығады, сондықтан шек кең
  limit(ip, kind, max, ms) {
    const k = kind + '|' + ip, now = Date.now(), a = (this.hits.get(k) || []).filter(x => now - x < ms);
    if (a.length >= max) throw new Fail('slow_down', 429);
    a.push(now); this.hits.set(k, a);
    if (this.hits.size > 2000) for (const [q, v] of this.hits) if (now - v[v.length - 1] > 600000) this.hits.delete(q);
  }
  ctlList(t, since) { return this.sql.exec("SELECT id,t,cmd,sess,time FROM ctl WHERE time>?1 AND (?2='' OR t=?2) ORDER BY id", since, t || '').toArray(); }
  ctlRun(t) {
    const last = this.one('SELECT * FROM ctl WHERE t=? ORDER BY id DESC LIMIT 1', t.id);
    if (!last || last.cmd !== 'start') return null;
    const end = last.time + t.min * 60000;
    return Date.now() < end ? { sess: last.sess, start: last.time, end } : null;
  }
  stopped(sess) { const r = sess && this.one("SELECT time FROM ctl WHERE sess=? AND cmd='stop' LIMIT 1", sess); return r ? r.time : 0; }

  log(ev, a, t) {
    const d = { v: 1, t: a.t, id: t.uid, ev, name: a.name, num: a.num, vn: a.vi + 1, score: ev === 'DONE' || ev === 'TIME' ? a.score : 0, total: a.total, secs: a.secs || 0,
      why: a.why || '', min: t.min, t0: a.t0 || 0, sess: a.sess || '', kl: a.kl, at: Date.now(), dev: a.dev, cam: a.cam || '', warn: a.warn || 0, wk: a.wk || '', lag: a.lag || 0 };
    this.push(d);
  }
  push(d) {
    const time = Date.now(), json = JSON.stringify(d);
    const r = this.one('INSERT INTO ev (time,json) VALUES (?,?) RETURNING id', time, json);
    this.cast(x => x.role === 't', { type: 'ev', id: r.id, time, d });
  }
  cast(pick, msg) {
    const s = JSON.stringify(msg);
    for (const ws of this.ctx.getWebSockets()) { const x = ws.deserializeAttachment(); if (x && pick(x)) { try { ws.send(s); } catch { /* жабылған */ } } }
  }

  /* ---------- сұраныстар ---------- */
  async fetch(req) {
    const url = new URL(req.url), ip = req.headers.get('cf-connecting-ip') || 'local';
    if (url.pathname === '/api/ws') {
      if (req.headers.get('upgrade') !== 'websocket') return new Response('426', { status: 426 });
      try { this.limit(ip, 'ws', 300, 60000); } catch { return new Response('429', { status: 429 }); }
      const [client, server] = Object.values(new WebSocketPair());
      this.ctx.acceptWebSocket(server);
      return new Response(null, { status: 101, webSocket: client });
    }
    try {
      const raw = await req.text();
      if (raw.length > MAX_BODY) throw new Fail('too_big', 413);
      let b; try { b = JSON.parse(raw || '{}'); } catch { throw new Fail('bad_json'); }
      if (!b || typeof b !== 'object') throw new Fail('bad_json');
      const out = await this.handle(url.pathname.slice(4), b, ip);
      return Response.json({ ok: true, now: Date.now(), ...out });
    } catch (e) {
      if (e instanceof Fail) return Response.json({ ok: false, now: Date.now(), err: e.code, ...(e.extra || {}) }, { status: e.status });
      console.error(e && e.stack);
      return Response.json({ ok: false, err: 'server' }, { status: 500 });
    }
  }

  async webSocketMessage(ws, msg) {
    if (typeof msg !== 'string' || msg.length > 500) return ws.close(1009, 'big');
    let m; try { m = JSON.parse(msg); } catch { return; }
    if (m.role === 't') {
      if (!await this.teacherOk(m.tok)) { ws.send('{"type":"denied"}'); return ws.close(1008, 'denied'); }
      ws.serializeAttachment({ role: 't' });
    } else if (m.role === 's' && this.bank().has(String(m.t))) ws.serializeAttachment({ role: 's', t: String(m.t) });
    else return ws.close(1008, 'who');
    ws.send(JSON.stringify({ type: 'hello', now: Date.now(), ctl: this.ctlList(m.role === 's' ? String(m.t) : '', Date.now() - 864e5) }));
  }
  async webSocketClose(ws, code) { try { ws.close(code === 1005 || code === 1006 ? 1000 : code); } catch { /* жабық */ } }
  async webSocketError() { /* үзілген байланыс */ }

  async handle(p, b, ip) {
    if (p.startsWith('/t/')) return this.teacher(p.slice(3), b, ip);
    this.limit(ip, 'pub', 3000, 60000);
    switch (p) {
      case '/tests': return { tests: [...this.bank().values()].map(t => this.meta(t)), setup: !this.kvGet('pw') };
      case '/ctl': return { ctl: this.ctlList(str(b.t, 30), Date.now() - 864e5) };
      case '/join': return this.join(b);
      case '/start': return this.start(b);
      case '/prog': return this.prog(b);
      case '/cam': return this.cam(b);
      case '/warn': return this.warn(b);
      case '/left': return this.left(b);
      case '/finish': return this.finish(b);
      case '/state': { const a = this.att(b, true); return a ? { st: a.st, score: a.score, total: a.total } : { st: 'reset' }; }
      case '/review': return this.review(b);
      case '/ubt': return this.ubt(b);
    }
    throw new Fail('not_found', 404);
  }

  /* ---------- оқушы ---------- */
  att(b, soft) {
    const a = typeof b.tok === 'string' && b.tok.length === 48 ? this.one('SELECT * FROM att WHERE tok=?', b.tok) : null;
    if ((!a || a.st === 'reset') && !soft) throw new Fail('no_attempt', 404);
    return a && a.st !== 'reset' ? a : null;
  }
  join(b) {
    const t = this.test(b.t), name = str(b.name, 60), kl = str(b.kl, 8), num = String(int(b.num, 0, 99)), dev = str(b.dev, 20), cam = str(b.cam, 8);
    if (name.length < 3) throw new Fail('name');
    if (num === '0') throw new Fail('num');
    if (!kl || (t.classes && !t.classes.includes(kl))) throw new Fail('class');
    const vi = (+num - 1) % t.vs.length, akey = kl + '|' + normName(name), now = Date.now();
    // бір оқушы — бір рет: аты бойынша да, құрылғы бойынша да, сыныптағы журнал нөмірі бойынша да
    const used = this.one("SELECT name,dev FROM att WHERE t=?1 AND st IN ('run','done','left') AND (akey=?2 OR (dev=?3 AND ?3<>'') OR (kl=?4 AND num=?5)) LIMIT 1", t.id, akey, dev, kl, num);
    if (used) throw new Fail('used', 409, { same: used.dev === dev });
    this.sql.exec("DELETE FROM att WHERE t=? AND akey=? AND st IN ('wait','late')", t.id, akey);
    const tok = rnd(24), a = { t: t.id, name, num, kl, vi, dev, cam, total: this.total(t, vi) };
    this.sql.exec("INSERT INTO att (tok,t,akey,kl,name,num,vi,dev,st,join_at,total,cam) VALUES (?,?,?,?,?,?,?,?,'wait',?,?,?)", tok, t.id, akey, kl, name, num, vi, dev, now, a.total, cam);
    this.log('JOIN', a, t);
    return { tok, vi, total: a.total, ctl: this.ctlList(t.id, now - 864e5) };
  }
  paper(t, vi) {
    return t.vs[vi].map(e => { const q = t.q[e[0]], p = e.slice(1); const o = { q: q.t, o: p.map(k => q.o[k]), k: q.m ? 'match' : q.r.length > 1 ? 'multi' : 'one' }; if (q.m) o.m = q.m; if (q.fig) o.fig = q.fig; return o; });
  }
  start(b) {
    const a = this.att(b), t = this.test(a.t), now = Date.now();
    if (a.st === 'run' && now - a.t0 < 60000) return { t0: a.t0, endAt: a.end_at, sess: a.sess, vi: a.vi, total: a.total, qs: this.paper(t, a.vi) };   // жауап жолда жоғалған
    if (a.st !== 'wait') throw new Fail('used', 409);
    const run = this.ctlRun(t); if (!run) throw new Fail('not_started', 409);
    if (now - run.start > GRACE && a.join_at - run.start > GRACE) { this.sql.exec("UPDATE att SET st='late' WHERE id=?", a.id); this.log('LATE', { ...a, score: 0 }, t); throw new Fail('late', 409); }
    Object.assign(a, { sess: run.sess, t0: now, end_at: Math.min(run.end, now + t.min * 60000), cam: str(b.cam, 8) || a.cam });
    this.sql.exec("UPDATE att SET st='run',sess=?,t0=?,end_at=?,cam=? WHERE id=?", a.sess, a.t0, a.end_at, a.cam, a.id);
    this.log('START', a, t);
    return { t0: a.t0, endAt: a.end_at, sess: a.sess, vi: a.vi, total: a.total, qs: this.paper(t, a.vi) };
  }
  cleanAns(t, a, ans) {
    if (!Array.isArray(ans)) ans = [];
    return t.vs[a.vi].map((e, i) => { const q = t.q[e[0]], x = Array.isArray(ans[i]) ? ans[i] : [], ok = k => Number.isInteger(k) && k < q.o.length;
      return q.m ? q.m.map((_, r) => ok(x[r]) && x[r] >= 0 ? x[r] : -1) : [...new Set(x.filter(k => ok(k) && k >= 0))]; });
  }
  filled(ans) { return ans.filter(x => x.length && x.every(k => k >= 0)).length; }
  prog(b) {
    const a = this.att(b), t = this.test(a.t); if (a.st !== 'run') return { st: a.st };
    if (Date.now() > this.deadline(a) + 5000) return { st: 'over' };
    const ans = this.cleanAns(t, a, b.ans);
    this.sql.exec('UPDATE att SET prog=? WHERE id=?', JSON.stringify(ans), a.id);
    this.cast(x => x.role === 't', { type: 'prog', t: a.t, kl: a.kl, name: a.name, num: a.num, n: this.filled(ans), of: ans.length });
    return { st: 'run' };
  }
  deadline(a) { const s = this.stopped(a.sess); return s ? Math.min(s, a.end_at) : a.end_at; }
  cam(b) {   // камераның күйі ғана (сурет те, видео да келмейді)
    const a = this.att(b), t = this.test(a.t), c = str(b.cam, 8); if (!/^(wait|run)$/.test(a.st) || !c || c === a.cam) return { st: a.st };
    a.cam = c; this.sql.exec('UPDATE att SET cam=? WHERE id=?', c, a.id); this.log('CAM', a, t); return { st: a.st };
  }
  warn(b) {
    const a = this.att(b), t = this.test(a.t); if (a.st !== 'run') return { st: a.st };
    a.warn = Math.max(a.warn, int(b.warn, 0, 99)); a.wk = str(b.wk, 10); a.cam = str(b.cam, 8) || a.cam;
    this.sql.exec('UPDATE att SET warn=?,wk=?,cam=? WHERE id=?', a.warn, a.wk, a.cam, a.id);
    this.log('WARN', a, t); return { st: 'run' };
  }
  left(b) {
    const a = this.att(b), t = this.test(a.t); if (a.st !== 'run') return { st: a.st, score: a.score, total: a.total };
    Object.assign(a, { st: 'left', why: str(b.why, 12), score: 0, secs: Math.round((Date.now() - a.t0) / 1000), warn: Math.max(a.warn, int(b.warn, 0, 99)), wk: str(b.wk, 10) || a.wk });
    this.sql.exec("UPDATE att SET st='left',why=?,score=0,secs=?,warn=?,wk=?,fin_at=? WHERE id=?", a.why, a.secs, a.warn, a.wk, Date.now(), a.id);
    this.log('LEFT', a, t); return { st: 'left', score: 0, total: a.total };
  }
  finish(b) {
    const a = this.att(b), t = this.test(a.t), now = Date.now();
    if (a.st === 'done' || a.st === 'left') return { st: a.st, score: a.score, total: a.total, end: a.fin, show: t.show !== false };
    if (a.st !== 'run') throw new Fail('not_started', 409);
    const over = now - this.deadline(a), snap = a.prog ? JSON.parse(a.prog) : null;
    // талдау ашылып қойғаннан кейін келген жауапқа сенбейміз: тест кезінде сақталған соңғы жауаптар бағаланады
    const ans = over > LATE_FINISH && snap ? snap : this.cleanAns(t, a, b.ans);
    const pts = t.vs[a.vi].map((e, i) => grade(t.q[e[0]], e.slice(1), ans[i]));
    Object.assign(a, { score: pts.reduce((x, y) => x + y, 0), fin: b.end === 'TIME' || over > 0 ? 'TIME' : 'DONE', secs: int(Math.min(now, this.deadline(a)) - a.t0, 0, 1e9) / 1000 | 0,
      lag: over > LATE_FINISH ? Math.round(over / 60000) : 0, warn: Math.max(a.warn, int(b.warn, 0, 99)) });
    this.sql.exec("UPDATE att SET st='done',ans=?,pts=?,score=?,secs=?,fin=?,fin_at=?,lag=?,warn=? WHERE id=?", JSON.stringify(ans), JSON.stringify(pts), a.score, a.secs, a.fin, now, a.lag, a.warn, a.id);
    this.log(a.fin, a, t);
    return { st: 'done', score: a.score, total: a.total, end: a.fin, show: t.show !== false };
  }
  review(b) {
    const a = this.att(b), t = this.test(a.t);
    if (a.st !== 'done') throw new Fail('not_done', 409);
    if (t.show === false) throw new Fail('hidden', 403);
    const dl = this.deadline(a);
    if (Date.now() < dl) return { open: false, at: dl };
    const pts = JSON.parse(a.pts), ans = JSON.parse(a.ans), qs = this.paper(t, a.vi);
    return { open: true, bk: t.bk || '', items: t.vs[a.vi].map((e, i) => { const q = t.q[e[0]], p = e.slice(1);
      return { ...qs[i], a: ans[i], r: q.r.map(k => p.indexOf(k)).sort(q.m ? () => 0 : (x, y) => x - y), pts: pts[i], max: qMax(q), x: q.x || null }; }) };
  }
  // ҰБТ бөлімі: жаттығу тесті, нәтижені құрылғы есептейді
  ubt(b) {
    if (!/^ubt[a-z0-9_-]{0,20}$/.test(b.t || '') || !/^(START|DONE)$/.test(b.ev || '')) throw new Fail('ubt');
    const name = str(b.name, 60); if (name.length < 3) throw new Fail('name');
    const total = int(b.total, 1, 200);
    this.push({ v: 1, t: b.t, id: str(b.id, 30), ev: b.ev, name, num: '', vn: 1, score: b.ev === 'DONE' ? int(b.score, 0, total) : 0, total, secs: int(b.secs, 0, 1e6), why: '', min: int(b.min, 1, 600),
      t0: int(b.t0, 0, 9e15), sess: '', kl: '', at: Date.now(), dev: str(b.dev, 20), cam: '', warn: 0, wk: '', ubt: b.ev === 'DONE' ? String(b.ubt || '').replace(/\D/g, '').slice(0, 200) : '' });
    return {};
  }

  /* ---------- мұғалім ---------- */
  async teacherOk(tok) {
    if (typeof tok !== 'string' || tok.length !== 64) return false;
    const r = this.one('SELECT exp FROM tses WHERE h=?', await sha(tok));
    return !!r && r.exp > Date.now();
  }
  async session() {
    const tok = rnd(32); this.sql.exec('DELETE FROM tses WHERE exp<?', Date.now());
    this.sql.exec('INSERT INTO tses (h,exp) VALUES (?,?)', await sha(tok), Date.now() + TEACHER_DAYS * 864e5); return tok;
  }
  async teacher(p, b, ip) {
    if (p === 'setup') {   // бір реттік орнату коды: пайдаланылған код екінші рет өтпейді
      this.limit(ip, 'pw', 30, 600000);
      const code = String(this.env.SETUP_CODE || '').trim().toUpperCase(), h = code ? await sha('setup|' + code) : '';
      if (code.length < 12 || this.kvGet('setup_used') === h) throw new Fail('setup_closed', 403);
      if (!same(await sha('setup|' + String(b.code || '').trim().toUpperCase()), h)) throw new Fail('setup_code', 403);
      const pw = String(b.pw || ''); if (pw.length < 8) throw new Fail('pw_short');
      const salt = rnd(16); this.kvSet('pw', { salt, h: await pwHash(pw, salt) }); this.kvSet('setup_used', h);
      this.sql.exec('DELETE FROM tses');
      return { tok: await this.session() };
    }
    if (p === 'login') {
      this.limit(ip, 'pw', 30, 600000);
      const w = this.kvGet('pw'); if (!w) throw new Fail('no_pw', 409);
      if (!same(await pwHash(String(b.pw || ''), w.salt), w.h)) throw new Fail('pw', 403);
      return { tok: await this.session() };
    }
    if (!await this.teacherOk(b.tok)) throw new Fail('denied', 401);
    switch (p) {
      case 'logout': this.sql.exec('DELETE FROM tses WHERE h=?', await sha(b.tok)); return {};
      case 'events': {
        const list = this.sql.exec('SELECT id,time,json FROM (SELECT * FROM ev WHERE id>? AND time>? ORDER BY id DESC LIMIT 3000) ORDER BY id', int(b.since, 0, 9e15), int(b.after, 0, 9e15)).toArray().map(r => ({ id: r.id, time: r.time, d: JSON.parse(r.json) }));
        const prog = this.sql.exec("SELECT t,kl,name,num,prog FROM att WHERE st='run' AND prog IS NOT NULL AND end_at>?", Date.now()).toArray().map(a => { const x = JSON.parse(a.prog); return { t: a.t, kl: a.kl, name: a.name, num: a.num, n: this.filled(x), of: x.length }; });
        return { ev: list, prog, ctl: this.ctlList('', Date.now() - 864e5) };
      }
      case 'ctl': {
        const t = this.test(b.t), run = this.ctlRun(t), time = Date.now();
        if (b.cmd === 'start') { if (run) throw new Fail('running', 409); this.addCtl(t.id, 'start', rnd(6), time); }
        else if (b.cmd === 'stop') { if (run) this.addCtl(t.id, 'stop', run.sess, time); }
        else throw new Fail('cmd');
        return {};
      }
      case 'reset': {
        const t = this.test(b.t), kl = str(b.kl, 8), name = b.name == null ? null : str(b.name, 60);
        const rows = name == null ? this.sql.exec("SELECT * FROM att WHERE t=? AND kl=? AND st<>'reset'", t.id, kl).toArray() : this.sql.exec("SELECT * FROM att WHERE t=? AND akey=? AND st<>'reset'", t.id, kl + '|' + normName(name)).toArray();
        for (const a of rows) { this.sql.exec("UPDATE att SET st='reset' WHERE id=?", a.id); this.log('RESET', { ...a, score: 0 }, t); }
        return { n: rows.length };
      }
      case 'bank': return this.bankOp(b);
    }
    throw new Fail('not_found', 404);
  }
  addCtl(t, cmd, sess, time) {
    const r = this.one('INSERT INTO ctl (t,cmd,sess,time) VALUES (?,?,?,?) RETURNING id', t, cmd, sess, time);
    this.cast(x => x.role === 't' || x.t === t, { type: 'ctl', now: Date.now(), id: r.id, t, cmd, sess, time });
  }
  bankOp(b) {
    if (b.op === 'list') return { tests: [...this.bank().values()].map(t => ({ ...this.meta(t), n: t.q.length })) };
    if (b.op === 'export') return { bank: { damu: 1, tests: [...this.bank().values()] } };
    if (b.op === 'del') { const t = this.test(b.id); if (this.ctlRun(t)) throw new Fail('running', 409); this.sql.exec('DELETE FROM tests WHERE id=?', t.id); this.tests = null; return {}; }
    if (b.op === 'put') {
      const list = b.bank && b.bank.damu === 1 && Array.isArray(b.bank.tests) ? b.bank.tests : null;
      if (!list || !list.length) throw new Fail('bad_file');
      list.forEach(checkTest);
      const cur = this.bank();
      list.forEach(t => { if (cur.has(t.id) && this.ctlRun(cur.get(t.id))) throw new Fail('running', 409, { test: t.id }); });
      let ord = (this.one('SELECT MAX(ord) AS m FROM tests') || {}).m || 0;
      this.ctx.storage.transactionSync(() => list.forEach(t => this.sql.exec('INSERT INTO tests (id,ord,json,at) VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET json=excluded.json, at=excluded.at', t.id, ++ord, JSON.stringify(t), Date.now())));
      this.tests = null; return { n: list.length };
    }
    throw new Fail('cmd');
  }
}
