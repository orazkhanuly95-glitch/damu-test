// ҰБТ accounts: copies the account messages from the ntfy topic into the `data` branch.
// usage: ACC_TOPIC=<topic> node acc_sync.mjs <checkout of the data branch>
//
// Messages (posted by the site, see "ҰБТ ACCOUNTS" in index.html):
//   { op: 'reg', h, s, v, p, r }  a new account: h = SHA-256 of the login, s = salt,
//                                 v = SHA-256 of the password token, p = encrypted profile,
//                                 r = the recovery block (optional, see below)
//   { op: 'rec', h, k, id, c }    a finished test: k = the password token (checked against v),
//                                 c = the encrypted result
//   { op: 'rcv', h, k, r }        a new recovery code made while signed in: k = the password token;
//                                 r replaces the old block, so the old code stops working
//   { op: 'rst', h, rk, s, v, kp, r }  a forgotten password replaced with the recovery code:
//                                 rk = the recovery token (its SHA-256 must equal r.rv); the new salt s,
//                                 the new password check v, kp = the data key wrapped with the new
//                                 password, and a new recovery block r. The old password and code stop working.
// Recovery block r = { rs, rv, w }: rs = salt of the code, rv = SHA-256 of the code's token,
// w = the data key wrapped with a key from the code.
// Each account is one file, acc/<h>.json = { v: 1, s, ver, p, at, recs: [{ id, c, at }], r, kp }.
// Everything personal arrives encrypted with a key from the student's password (or recovery code);
// this script cannot read it and only checks the shape, the tokens and the limits.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

const TOPIC = process.env.ACC_TOPIC;
const NTFY = (process.env.NTFY_URL || 'https://ntfy.sh').replace(/\/$/, '');
const DIR = process.argv[2] || 'data';
if (!TOPIC) { console.error('ACC_TOPIC is not set'); process.exit(1); }

const HEX = /^[0-9a-f]{64}$/;
const B64 = /^[A-Za-z0-9+/=.]+$/;
const MAX_RECS = 300;
const sha = s => createHash('sha256').update(s).digest('hex');
const b64 = (x, max) => typeof x === 'string' && x.length > 0 && x.length <= max && B64.test(x);
const recBlock = r => r && typeof r === 'object' && b64(r.rs, 64) && HEX.test(r.rv || '') && b64(r.w, 400) ? { rs: r.rs, rv: r.rv, w: r.w } : null;
const accDir = path.join(DIR, 'acc');
fs.mkdirSync(accDir, { recursive: true });
const statePath = path.join(DIR, 'state.json');
const state = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, 'utf8')) : {};
const since = state.since ? String(state.since) : 'all';

const res = await fetch(`${NTFY}/${encodeURIComponent(TOPIC)}/json?poll=1&since=${since}`);
if (!res.ok) { console.error('ntfy answered', res.status); process.exit(1); }
const msgs = (await res.text()).split('\n').filter(Boolean)
  .map(l => { try { return JSON.parse(l); } catch { return null; } })
  .filter(m => m && m.event === 'message' && typeof m.message === 'string')
  .sort((a, b) => a.time - b.time);

const cache = new Map();
const load = h => {
  if (!cache.has(h)) {
    const f = path.join(accDir, h + '.json');
    cache.set(h, fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : null);
  }
  return cache.get(h);
};
const dirty = new Set();
let last = +state.since || 0, regs = 0, recs = 0, codes = 0, resets = 0, skipped = 0;
for (const m of msgs) {
  last = Math.max(last, m.time | 0);
  let o; try { o = JSON.parse(m.message); } catch { skipped++; continue; }
  if (!o || typeof o !== 'object' || !HEX.test(o.h || '')) { skipped++; continue; }
  const A = load(o.h);
  if (o.op === 'reg') {
    // the first registration of a login wins
    const ok = !A && HEX.test(o.v || '') && typeof o.s === 'string' && o.s.length <= 64 && B64.test(o.s) &&
      typeof o.p === 'string' && o.p.length <= 3000 && B64.test(o.p);
    const r = o.r == null ? null : recBlock(o.r);
    if (!ok || (o.r != null && !r)) { skipped++; continue; }
    const acc = { v: 1, s: o.s, ver: o.v, p: o.p, at: m.time, recs: [] };
    if (r) acc.r = r;
    cache.set(o.h, acc);
    dirty.add(o.h); regs++;
  } else if (o.op === 'rec') {
    const ok = A && HEX.test(o.k || '') && sha(o.k) === A.ver && /^[a-z0-9]{6,32}$/.test(o.id || '') &&
      typeof o.c === 'string' && o.c.length <= 6000 && B64.test(o.c) &&
      !A.recs.some(r => r.id === o.id) && A.recs.length < MAX_RECS;
    if (!ok) { skipped++; continue; }
    A.recs.push({ id: o.id, c: o.c, at: m.time });
    dirty.add(o.h); recs++;
  } else if (o.op === 'rcv') {
    const r = recBlock(o.r);
    if (!A || !r || !HEX.test(o.k || '') || sha(o.k) !== A.ver) { skipped++; continue; }
    A.r = r;
    dirty.add(o.h); codes++;
  } else if (o.op === 'rst') {
    const r = recBlock(o.r);
    const ok = A && A.r && HEX.test(o.rk || '') && sha(o.rk) === A.r.rv && r && HEX.test(o.v || '') && b64(o.s, 64) && b64(o.kp, 400);
    if (!ok) { skipped++; continue; }
    Object.assign(A, { s: o.s, ver: o.v, kp: o.kp, r: r, rat: m.time });
    dirty.add(o.h); resets++;
  } else skipped++;
}
for (const h of dirty) fs.writeFileSync(path.join(accDir, h + '.json'), JSON.stringify(cache.get(h)) + '\n');
if (last !== (+state.since || 0)) fs.writeFileSync(statePath, JSON.stringify({ since: last }) + '\n');
console.log(`${msgs.length} messages: ${regs} new accounts, ${recs} new results, ${codes} new codes, ${resets} password resets, ${skipped} skipped`);
