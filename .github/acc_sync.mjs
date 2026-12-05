// ҰБТ accounts: copies the account messages from the ntfy topic into the `data` branch.
// usage: ACC_TOPIC=<topic> node acc_sync.mjs <checkout of the data branch>
//
// Messages (posted by the site, see "ҰБТ ACCOUNTS" in index.html):
//   { op: 'reg', h, s, v, p }   a new account: h = SHA-256 of the login, s = salt,
//                               v = SHA-256 of the password token, p = encrypted profile
//   { op: 'rec', h, k, id, c }  a finished test: k = the password token (checked against v),
//                               c = the encrypted result
// Each account is one file, acc/<h>.json = { v: 1, s, ver, p, at, recs: [{ id, c, at }] }.
// Everything personal arrives encrypted with a key from the student's password; this script
// cannot read it and only checks the shape, the token and the limits.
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
let last = +state.since || 0, regs = 0, recs = 0, skipped = 0;
for (const m of msgs) {
  last = Math.max(last, m.time | 0);
  let o; try { o = JSON.parse(m.message); } catch { skipped++; continue; }
  if (!o || typeof o !== 'object' || !HEX.test(o.h || '')) { skipped++; continue; }
  const A = load(o.h);
  if (o.op === 'reg') {
    // the first registration of a login wins
    const ok = !A && HEX.test(o.v || '') && typeof o.s === 'string' && o.s.length <= 64 && B64.test(o.s) &&
      typeof o.p === 'string' && o.p.length <= 3000 && B64.test(o.p);
    if (!ok) { skipped++; continue; }
    cache.set(o.h, { v: 1, s: o.s, ver: o.v, p: o.p, at: m.time, recs: [] });
    dirty.add(o.h); regs++;
  } else if (o.op === 'rec') {
    const ok = A && HEX.test(o.k || '') && sha(o.k) === A.ver && /^[a-z0-9]{6,32}$/.test(o.id || '') &&
      typeof o.c === 'string' && o.c.length <= 6000 && B64.test(o.c) &&
      !A.recs.some(r => r.id === o.id) && A.recs.length < MAX_RECS;
    if (!ok) { skipped++; continue; }
    A.recs.push({ id: o.id, c: o.c, at: m.time });
    dirty.add(o.h); recs++;
  } else skipped++;
}
for (const h of dirty) fs.writeFileSync(path.join(accDir, h + '.json'), JSON.stringify(cache.get(h)) + '\n');
if (last !== (+state.since || 0)) fs.writeFileSync(statePath, JSON.stringify({ since: last }) + '\n');
console.log(`${msgs.length} messages: ${regs} new accounts, ${recs} new results, ${skipped} skipped`);
