// Серверді тексеру: npx wrangler dev --port 8787 --var DEV:1 --var SETUP_CODE:TESTTESTTEST , содан кейін node test/api.mjs <тест қоры.json>
import fs from 'node:fs'; import assert from 'node:assert/strict';
const URL_ = process.env.SRV || 'http://127.0.0.1:8787', O = 'http://localhost:8123';
const bank = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const call = async (p, b = {}, o = O) => { const r = await fetch(URL_ + '/api' + p, { method: 'POST', headers: { origin: o, 'content-type': 'text/plain' }, body: JSON.stringify(b) }); const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = { raw: t }; } j.status = r.status; return j; };
const ws = first => new Promise((res, rej) => { const w = new WebSocket(URL_.replace('http', 'ws') + '/api/ws', { headers: { origin: O } }); w.msgs = []; w.onmessage = e => { w.msgs.push(JSON.parse(e.data)); if (w.msgs.length === 1) res(w); }; w.onopen = () => w.send(JSON.stringify(first)); w.onerror = rej; w.onclose = e => { w.closed = e.code; res(w); }; });
const wait = ms => new Promise(r => setTimeout(r, ms)); let n = 0; const ok = (m, c) => { assert.ok(c, m); n++; console.log('  ✓', m); };

ok('бөтен сайттан сұраныс өтпейді', (await call('/tests', {}, 'https://evil.example')).status === 403);
ok('қате орнату коды өтпейді', (await call('/t/setup', { code: 'XXXXXXXXXXXX', pw: 'longpassword' })).err === 'setup_code');
ok('қысқа құпиясөз өтпейді', (await call('/t/setup', { code: 'TESTTESTTEST', pw: '123' })).err === 'pw_short');
const su = await call('/t/setup', { code: 'testtesttest', pw: 'local-test-pass' }); ok('орнату', su.tok);
ok('орнату коды екінші рет өтпейді', (await call('/t/setup', { code: 'TESTTESTTEST', pw: 'another-pass' })).err === 'setup_closed');
ok('қате құпиясөз', (await call('/t/login', { pw: 'nope-nope' })).err === 'pw');
const tok = (await call('/t/login', { pw: 'local-test-pass' })).tok; ok('кіру', tok);
ok('кілтсіз мұғалім дерегі берілмейді', (await call('/t/events', {})).status === 401 && (await call('/t/bank', { op: 'export', tok: 'a'.repeat(64) })).status === 401);
ok('бүлінген файл қабылданбайды', (await call('/t/bank', { tok, op: 'put', bank: { damu: 1, tests: [{ id: 'x1', title: 'a', short: 'a', min: 5, q: [{ t: 'q', o: ['a', 'b'], r: [7] }], vs: [[[0, 0, 1]]] }] } })).err === 'bad_test');
ok('тест қоры жүктелді', (await call('/t/bank', { tok, op: 'put', bank })).n === bank.tests.length);
const pub = await call('/tests'); ok('ашық тізімде сұрақ та, жауап та жоқ', pub.tests.length === 8 && !JSON.stringify(pub).includes(bank.tests[0].q[0].t));

const T = bank.tests.find(t => t.id === 'termo2'), kl = T.classes[0];
const tw = await ws({ role: 't', tok }), bad = await ws({ role: 't', tok: 'b'.repeat(64) }), sw = await ws({ role: 's', t: 'termo2' }), other = await ws({ role: 's', t: 'massa' });
ok('жалған мұғалім байланысы жабылады', bad.msgs[0]?.type === 'denied');
const N = 30, st = await Promise.all(Array.from({ length: N }, (_, i) => call('/join', { t: 'termo2', name: 'Оқушы Сынақ' + (i + 1), kl, num: i + 1, dev: 'dev' + i, cam: 'ai' })));
ok('30 оқушы бірден күту залына кірді', st.every((x, i) => x.ok && x.vi === i % 5));
ok('тест басталмай сұрақ берілмейді', (await call('/start', { tok: st[0].tok })).err === 'not_started');
ok('басқа сыныпқа жабық', (await call('/join', { t: 'termo2', name: 'Бөтен Оқушы', kl: '7 Г', num: 1, dev: 'q' })).err === 'class');
ok('бастау', (await call('/t/ctl', { tok, t: 'termo2', cmd: 'start' })).ok); await wait(150);
ok('белгі оқушыға бірден жетті, басқа тестке бармады', sw.msgs.some(m => m.type === 'ctl' && m.cmd === 'start') && !other.msgs.some(m => m.type === 'ctl'));
const t0 = performance.now(), go = await Promise.all(st.map(x => call('/start', { tok: x.tok, cam: 'ai' }))); const ms = Math.round(performance.now() - t0);
ok('30 оқушыға сұрақтар ' + ms + ' мс ішінде берілді', go.every(x => x.ok && x.qs.length === 10));
const leak = JSON.stringify(go); ok('сұрақпен бірге жауап та, шешуі де кетпейді', go.every(g => g.qs.every(q => Object.keys(q).every(k => ['q', 'o', 'k', 'm', 'fig'].includes(k)))) && !T.q.some(q => q.x?.r && leak.includes(q.x.r)));
const key = vi => T.vs[vi].map(e => { const q = T.q[e[0]], p = e.slice(1); return q.r.map(k => p.indexOf(k)); });
const right = await call('/finish', { tok: st[0].tok, ans: key(st[0].vi), end: 'DONE' });
ok('бәрі дұрыс: ' + right.score + ' / ' + right.total, right.score === right.total && right.total === 12);
ok('екінші рет тапсыру нәтижені өзгертпейді', (await call('/finish', { tok: st[0].tok, ans: [], end: 'DONE' })).score === right.score);
ok('бос жұмыс 0 балл', (await call('/finish', { tok: st[1].tok, ans: [], end: 'DONE' })).score === 0);
const forged = await call('/finish', { tok: st[2].tok, ans: [], score: 12, total: 12, end: 'DONE' }); ok('қолдан жазылған балл ескерілмейді', forged.score === 0);
const all = await call('/finish', { tok: st[3].tok, ans: T.vs[3].map(e => e.slice(1).map((_, k) => k)), end: 'DONE' }); ok('бәрін белгілеу балл бермейді (' + all.score + ')', all.score <= 2);
ok('талдау сабақ біткенше жабық', (await call('/review', { tok: st[0].tok })).open === false);
ok('беттен шықты → 0', (await call('/left', { tok: st[4].tok, why: 'hidden' })).score === 0 && (await call('/finish', { tok: st[4].tok, ans: key(4) })).score === 0);
ok('қайта кіре алмайды: аты, құрылғысы, нөмірі бойынша', (await call('/join', { t: 'termo2', name: 'оқушы  сынақ1', kl, num: 28, dev: 'zz' })).err === 'used' && (await call('/join', { t: 'termo2', name: 'Мүлде Басқа', kl, num: 29, dev: 'dev0' })).err === 'used' && (await call('/join', { t: 'termo2', name: 'Тағы Біреу', kl, num: 1, dev: 'yy' })).err === 'used');
await call('/prog', { tok: st[5].tok, ans: key(st[5].vi).slice(0, 4) }); await wait(80);
ok('мұғалім барысын көреді', tw.msgs.some(m => m.type === 'prog' && m.n === 4 && m.of === 10));
ok('мұғалім рұқсат берсе, қайта кіреді', (await call('/t/reset', { tok, t: 'termo2', kl, name: 'Оқушы Сынақ5' })).n === 1 && (await call('/state', { tok: st[4].tok })).st === 'reset');
const again = await call('/join', { t: 'termo2', name: 'Оқушы Сынақ5', kl, num: 5, dev: 'dev4' }); ok('қайта кіру', again.ok && (await call('/start', { tok: again.tok })).ok);
await call('/t/ctl', { tok, t: 'termo2', cmd: 'stop' }); await wait(100);
ok('тоқтату белгісі жетті', sw.msgs.some(m => m.type === 'ctl' && m.cmd === 'stop'));
const fin = await call('/finish', { tok: st[6].tok, ans: key(st[6].vi), end: 'TIME' }); ok('тоқтатқаннан кейін жұмыс қабылданады', fin.st === 'done' && fin.end === 'TIME');
const rv = await call('/review', { tok: st[1].tok }); ok('енді талдау ашық, шешуімен', rv.open && rv.items.length === 10 && rv.items.every((it, i) => it.x && JSON.stringify(it.r) === JSON.stringify(T.q[T.vs[1][i][0]].m ? key(1)[i] : key(1)[i].slice().sort((a, b) => a - b))));
ok('ҰБТ нәтижесі', (await call('/ubt', { t: 'ubt1', ev: 'DONE', name: 'Сынақ Оқушы', score: 40, total: 50, ubt: '1'.repeat(40), min: 240 })).ok);
const ev = await call('/t/events', { tok, since: 0 }); ok('мұғалім бетінің тарихы толық (' + ev.ev.length + ' жазба)', ev.ev.filter(e => e.d.ev === 'JOIN').length === 31 && ev.ev.filter(e => e.d.ev === 'START').length === 31 && ev.ev.some(e => e.d.ev === 'RESET'));
// әр сынақтың әр нұсқасы: дұрыс жауаптар толық балл береді
let c = 0; for (const t of bank.tests) { const kk = t.classes ? t.classes[0] : '7 Г'; if (t.id === 'termo2') continue; const js = await Promise.all(t.vs.map((_, i) => call('/join', { t: t.id, name: 'Нұсқа Тексеру' + 'абвгд'[i], kl: kk, num: i + 1, dev: t.id + i }))); await call('/t/ctl', { tok, t: t.id, cmd: 'start' });
  for (const j of js) { await call('/start', { tok: j.tok }); const f = await call('/finish', { tok: j.tok, ans: t.vs[j.vi].map(e => t.q[e[0]].r.map(k => e.slice(1).indexOf(k))) }); assert.equal(f.score, f.total); c++; } await call('/t/ctl', { tok, t: t.id, cmd: 'stop' }); }
ok(c + ' нұсқаның бәрінде дұрыс жауап толық балл берді', c === 35);
ok('шығу', (await call('/t/logout', { tok })).ok && (await call('/t/events', { tok })).status === 401);
[tw, sw, other].forEach(w => w.close()); console.log('\nБәрі өтті:', n); process.exit(0);
