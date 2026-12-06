// CarBook backend: Cloudflare Worker + D1
// Env: DB (D1 binding), BOT_TOKEN (secret), BOT_USERNAME (var, e.g. CarBookGHBot),
//      APP_URL (var, e.g. https://rbc64.github.io/carbook/)

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS books (id TEXT PRIMARY KEY, driver_id INTEGER, owner_id INTEGER, invite TEXT, settings TEXT, created INTEGER)`,
  `CREATE TABLE IF NOT EXISTS items (id TEXT PRIMARY KEY, book_id TEXT NOT NULL, data TEXT NOT NULL, status TEXT DEFAULT 'pending', status_at INTEGER, created INTEGER, updated INTEGER)`,
  `CREATE INDEX IF NOT EXISTS items_book ON items(book_id)`,
  `CREATE INDEX IF NOT EXISTS books_driver ON books(driver_id)`,
  `CREATE INDEX IF NOT EXISTS books_owner ON books(owner_id)`,
  `CREATE TABLE IF NOT EXISTS resets (book_id TEXT PRIMARY KEY, by_role TEXT NOT NULL, at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS observers (book_id TEXT NOT NULL, user_id INTEGER NOT NULL, created INTEGER, PRIMARY KEY (book_id, user_id))`,
  `CREATE TABLE IF NOT EXISTS obs_invites (code TEXT PRIMARY KEY, book_id TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS obs_links (code TEXT PRIMARY KEY, book_id TEXT NOT NULL, by_role TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS obs_requests (book_id TEXT NOT NULL, user_id INTEGER NOT NULL, by_role TEXT NOT NULL, at INTEGER, PRIMARY KEY (book_id, user_id))`,
  `CREATE TABLE IF NOT EXISTS owe_links (code TEXT PRIMARY KEY, book_id TEXT NOT NULL, name_key TEXT NOT NULL, user_id INTEGER, last_nudge INTEGER, nudges INTEGER DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS deletions (book_id TEXT PRIMARY KEY, by_role TEXT NOT NULL, at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS photos (id TEXT PRIMARY KEY, book_id TEXT NOT NULL, data TEXT NOT NULL, created INTEGER)`,
];
let schemaReady = false;
async function ensureSchema(env) {
  if (schemaReady) return;
  await env.DB.batch(SCHEMA.map(s => env.DB.prepare(s)));
  schemaReady = true;
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type,X-Init-Data,X-Book',
};
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', ...CORS } });
const err = (msg, status = 400) => json({ error: msg }, status);
const rid = (n = 10) => [...crypto.getRandomValues(new Uint8Array(n))].map(b => 'abcdefghijkmnpqrstuvwxyz23456789'[b % 32]).join('');
const money = n => 'GH¢' + (Math.round(n * 100) / 100).toLocaleString('en-GB', { maximumFractionDigits: 2 });
const esc = s => String(s ?? '').replace(/[<>&]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]));

/* ---------- Telegram initData check ---------- */
async function hmac(key, data) {
  const k = await crypto.subtle.importKey('raw', typeof key === 'string' ? new TextEncoder().encode(key) : key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(data)));
}
const hex = b => [...b].map(x => x.toString(16).padStart(2, '0')).join('');
async function verifyInitData(initData, botToken) {
  if (!initData) return null;
  const p = new URLSearchParams(initData);
  const hash = p.get('hash'); if (!hash) return null;
  p.delete('hash');
  const check = [...p.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join('\n');
  const secret = await hmac('WebAppData', botToken);
  if (hex(await hmac(secret, check)) !== hash) return null;
  const authDate = Number(p.get('auth_date') || 0);
  if (Date.now() / 1000 - authDate > 7 * 86400) return null; // stale
  try { return JSON.parse(p.get('user')); } catch { return null; }
}

/* ---------- Telegram Bot API ---------- */
async function tg(env, method, body) {
  try {
    const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return await r.json();
  } catch (e) { console.log('telegram ' + method + ' failed: ' + e.message); return {}; }
}
const openBtn = (env, text = 'Open CarBook') => ({ inline_keyboard: [[{ text, web_app: { url: env.APP_URL } }]] });

/* ---------- data helpers ---------- */
// A person can drive one car, and can own several cars (one book per car).
// Observers (an accountant or mediator) can see a book read-only.
const MEMBER = 'driver_id=?1 OR owner_id=?1 OR id IN (SELECT book_id FROM observers WHERE user_id=?1)';
const getBookFor = (env, uid) => env.DB.prepare(`SELECT * FROM books WHERE ${MEMBER} ORDER BY (driver_id=?1) DESC, (owner_id=?1) DESC, created LIMIT 1`).bind(uid).first();
async function booksOf(env, uid) {
  const { results } = await env.DB.prepare(`SELECT * FROM books WHERE ${MEMBER} ORDER BY created`).bind(uid).all();
  return results;
}
async function pickBook(env, uid, want) {
  if (want) { const b = (await booksOf(env, uid)).find(x => x.id === want); if (b) return b; }
  return getBookFor(env, uid);
}
const getBook = (env, id) => env.DB.prepare('SELECT * FROM books WHERE id=?').bind(id).first();
const roleOf = (b, uid) => b.driver_id === uid ? 'driver' : b.owner_id === uid ? 'owner' : 'observer';
async function observersOf(env, bookId) { const { results } = await env.DB.prepare('SELECT user_id FROM observers WHERE book_id=?').bind(bookId).all(); return results.map(r => r.user_id); }
async function tellObservers(env, book, text, reply_markup) { for (const id of await observersOf(env, book.id)) await tg(env, 'sendMessage', { chat_id: id, parse_mode: 'HTML', text, reply_markup }); }
function bookOut(b, uid) {
  return { id: b.id, role: roleOf(b, uid), linked: !!(b.driver_id && b.owner_id), has_driver: !!b.driver_id, has_owner: !!b.owner_id, settings: JSON.parse(b.settings || '{}') };
}
const RESET_TTL = 48 * 3600 * 1000;
async function resetOf(env, bookId) {
  const r = await env.DB.prepare('SELECT by_role, at FROM resets WHERE book_id=?').bind(bookId).first();
  if (!r) return null;
  if (Date.now() - r.at > RESET_TTL) { await env.DB.prepare('DELETE FROM resets WHERE book_id=?').bind(bookId).run(); return null; }
  return { by: r.by_role, at: r.at };
}
async function full(env, book, uid) {
  const out = bookOut(book, uid);
  out.reset = await resetOf(env, book.id);
  out.observers = (await observersOf(env, book.id)).length;
  if (out.role !== 'observer') {
    const { results: oq } = await env.DB.prepare('SELECT user_id, by_role FROM obs_requests WHERE book_id=?').bind(book.id).all();
    out.obs_pending = oq.map(r => ({ user: r.user_id, by: r.by_role }));
    const dl = await env.DB.prepare('SELECT by_role, at FROM deletions WHERE book_id=?').bind(book.id).first();
    out.del = dl && Date.now() - dl.at < RESET_TTL ? { by: dl.by_role } : null;
  }
  const books = (await booksOf(env, uid)).map(b => { const s = JSON.parse(b.settings || '{}'); return { id: b.id, role: roleOf(b, uid), car: s.car || '', linked: !!(b.driver_id && b.owner_id) }; });
  return json({ book: out, books, items: await itemsOf(env, book.id, out.role) });
}

/* ---------- month maths (Ghana is UTC) ---------- */
const isoDay = d => d.toISOString().slice(0, 10);
function workDays(from, to, days, off) {
  let n = 0; const d = new Date(from + 'T12:00Z'), e = new Date(to + 'T12:00Z');
  while (d <= e) { const w = d.getUTCDay(); if ((days >= 7 || (days === 6 && w !== 0) || (days <= 5 && w !== 0 && w !== 6)) && !(off && off.has(isoDay(d)))) n++; d.setUTCDate(d.getUTCDate() + 1); }
  return n;
}
function counts(x) { return !(((x.kind === 'exp' || x.kind === 'off') && x.ask && x.status !== 'ok') || ((x.kind === 'pay' || x.kind === 'exp') && x.status === 'draft')); } // waiting for approval: not counted yet
const offDays = items => new Set(items.filter(x => x.kind === 'off' && counts(x)).map(x => x.date));
async function monthSummary(env, book, month) { // month = 'YYYY-MM'
  const s = JSON.parse(book.settings || '{}'), daily = Number(s.daily) || 0, days = Number(s.days) || 7;
  const items = Object.values(await itemsOf(env, book.id, 'owner'));
  const first = items.map(x => x.date).sort()[0] || isoDay(new Date());
  const mStart = month + '-01', last = new Date(Date.UTC(+month.slice(0, 4), +month.slice(5, 7), 0)), mEnd = isoDay(last);
  const today = isoDay(new Date()), upto = mEnd < today ? mEnd : today, from = mStart < first ? first : mStart;
  const inM = items.filter(x => x.date >= mStart && x.date <= mEnd);
  const sales = inM.filter(x => x.kind === 'pay' && x.type === 'sales');
  const sum = a => a.reduce((t, x) => t + x.amount, 0);
  return {
    month, car: s.car || '', daily, days,
    target: from > mEnd ? 0 : daily * workDays(from, mEnd, days, offDays(items)),
    targetSoFar: from > upto ? 0 : daily * workDays(from, upto, days, offDays(items)),
    daysOff: inM.filter(x => x.kind === 'off'),
    sales: sum(sales), confirmed: sum(sales.filter(x => x.status === 'ok')),
    extra: sum(inM.filter(x => x.kind === 'pay' && x.type === 'extra')),
    expenses: sum(inM.filter(x => x.kind === 'exp' && counts(x))),
    pending: inM.filter(x => x.kind === 'pay' && x.status !== 'ok').length + items.filter(x => (x.kind === 'exp' || x.kind === 'off') && x.ask && x.status === 'pending').length,
    items: inM,
  };
}

/* ---------- statement page (signed link, opens in any browser) ---------- */
async function statementSig(env, bookId, month, role) { return hex(await hmac('carbook-statement:' + env.BOT_TOKEN, `${bookId}|${month}|${role}`)).slice(0, 32); }
const CATN = { petrol: 'Petrol', servicing: 'Servicing / repair', bolt: 'Bolt commission', misc: 'Miscellaneous' };
async function receiptPage(env, url) {
  const b = url.searchParams.get('b'), i = url.searchParams.get('i') || '';
  if (url.searchParams.get('s') !== await statementSig(env, b, i, 'receipt')) return new Response('This receipt link is not valid.', { status: 403 });
  const book = await getBook(env, b), row = book && await env.DB.prepare('SELECT data FROM items WHERE id=? AND book_id=?').bind(i, b).first();
  if (!row) return new Response('Not found', { status: 404 });
  const x = JSON.parse(row.data), paid = !!x.paid, car = carOf(book);
  const no = 'CB-' + i.slice(-6).toUpperCase();
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${paid ? 'Receipt' : 'Payment request'} ${no}</title>
<style>body{font:15px/1.5 -apple-system,Segoe UI,Roboto,sans-serif;color:#14171c;background:#f4f5f7;margin:0;padding:24px 16px}.r{max-width:420px;margin:0 auto;background:#fff;border-radius:14px;padding:22px;box-shadow:0 1px 3px rgba(0,0,0,.08)}h1{font-size:20px;margin:0}.m{color:#6b7280;font-size:13px}.amt{font-size:34px;font-weight:800;margin:14px 0 4px}.st{display:inline-block;padding:4px 12px;border-radius:99px;font-weight:700;font-size:13px;background:${paid ? '#dcfce7;color:#15803d' : '#fef3c7;color:#b45309'}}table{width:100%;border-collapse:collapse;margin-top:16px}td{padding:8px 0;border-bottom:1px solid #eee;vertical-align:top}td:first-child{color:#6b7280;width:38%}button{margin-top:18px;width:100%;padding:12px;border:0;border-radius:10px;background:#1f9d55;color:#fff;font-size:15px}@media print{body{background:#fff;padding:0}.r{box-shadow:none}button{display:none}}</style></head><body><div class="r">
<h1>${paid ? 'Trip receipt' : 'Trip payment request'}</h1><div class="m">${no}${car ? ' · ' + esc(car) : ''}</div>
<div class="amt">${money(x.amount)}</div><span class="st">${paid ? 'PAID' + (x.paid_date ? ' · ' + x.paid_date : '') : 'AWAITING PAYMENT'}</span>
<table><tr><td>For</td><td><b>${esc(x.name)}</b></td></tr>
<tr><td>Trip</td><td>${esc(x.from || '—')} → ${esc(x.to || '—')}</td></tr>
<tr><td>Date</td><td>${x.date}${x.time ? ' · about ' + x.time : ''}</td></tr>
${x.note ? `<tr><td>Details</td><td>${esc(x.note)}</td></tr>` : ''}${paid && x.paid_how ? `<tr><td>Paid by</td><td>${esc(x.paid_how)}</td></tr>` : ''}${paid && x.received !== undefined && x.received !== x.amount ? `<tr><td>Amount received</td><td>${money(x.received)} (${x.received > x.amount ? 'includes ' + money(x.received - x.amount) + ' tip' : money(x.amount - x.received) + ' less than charged'})</td></tr>` : ''}</table>
<div class="m" style="margin-top:14px">Issued ${new Date().toLocaleDateString('en-GB')} with CarBook</div>
<button onclick="print()">Save as PDF or print</button></div></body></html>`;
  return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}
async function statementPage(env, url) {
  const b = url.searchParams.get('b'), m = url.searchParams.get('m'), r = url.searchParams.get('r') === 'driver' ? 'driver' : 'owner';
  if (!/^\d{4}-\d{2}$/.test(m || '') || url.searchParams.get('s') !== await statementSig(env, b, m, r)) return new Response('This statement link is not valid.', { status: 403 });
  const book = await getBook(env, b); if (!book) return new Response('Not found', { status: 404 });
  const S = await monthSummary(env, book, m);
  const label = new Date(m + '-15T12:00Z').toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });
  const owed = Math.max(0, S.target - S.sales);
  const pays = S.items.filter(x => x.kind === 'pay').sort((a, c) => (a.date + (a.time || '')).localeCompare(c.date + (c.time || '')));
  const exps = S.items.filter(x => x.kind === 'exp').sort((a, c) => a.date.localeCompare(c.date));
  let earnRows = '';
  if (r === 'driver') {
    const all = Object.values(await itemsOf(env, book.id, 'driver')).filter(x => x.kind === 'earn' && x.date.startsWith(m));
    const earn = all.reduce((t, x) => t + x.amount, 0), paidByDriver = exps.filter(x => x.paidby !== 'owner' && counts(x)).reduce((t, x) => t + x.amount, 0);
    earnRows = `<h2>Driver's earnings</h2><table><tr><td>Bolt earnings</td><td class=n>${money(earn)}</td></tr><tr><td>Sent to owner</td><td class=n>− ${money(S.sales + S.extra)}</td></tr><tr><td>Expenses paid by driver</td><td class=n>− ${money(paidByDriver)}</td></tr><tr class=t><td>Driver kept</td><td class=n>${money(earn - S.sales - S.extra - paidByDriver)}</td></tr></table>`;
  }
  const st = x => x.kind === 'pay' ? (x.status === 'ok' ? '✓ confirmed' : x.status === 'no' ? '✗ disputed' : 'not confirmed') : x.ask ? (x.status === 'ok' ? 'approved' : x.status === 'no' ? 'declined' : 'awaiting approval') : '';
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>CarBook statement ${label}</title>
<style>body{font:14px/1.45 -apple-system,Segoe UI,Roboto,sans-serif;color:#14171c;max-width:760px;margin:0 auto;padding:24px 16px}h1{font-size:22px;margin:0}h2{font-size:16px;margin:24px 0 8px}.m{color:#6b7280}table{width:100%;border-collapse:collapse}td,th{padding:7px 6px;border-bottom:1px solid #e5e7eb;text-align:left;vertical-align:top}th{font-size:12px;color:#6b7280;font-weight:600}.n{text-align:right;white-space:nowrap}.t td{font-weight:700;border-top:2px solid #14171c}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin-top:16px}.box{border:1px solid #e5e7eb;border-radius:10px;padding:10px}.box b{display:block;font-size:20px}button{margin-top:20px;padding:10px 16px;border:0;border-radius:8px;background:#1f9d55;color:#fff;font-size:15px}@media print{button{display:none}body{padding:0}}</style></head><body>
<h1>CarBook statement: ${label}</h1><div class="m">${esc(S.car || 'Car')} · generated ${new Date().toLocaleDateString('en-GB')}</div>
<div class="grid"><div class="box"><span class="m">Daily sales received</span><b>${money(S.sales)}</b></div><div class="box"><span class="m">Target (${S.daily ? money(S.daily) + '/day' : 'not set'})</span><b>${money(S.target)}</b></div><div class="box"><span class="m">${owed ? 'Still owed' : 'Target'}</span><b style="color:${owed ? '#b91c1c' : '#15803d'}">${owed ? money(owed) : 'Made ✓'}</b></div><div class="box"><span class="m">Car expenses</span><b>${money(S.expenses)}</b></div></div>
<h2>Payments to the owner</h2><table><tr><th>Date</th><th>Type</th><th>Method / ref</th><th>Status</th><th class=n>Amount</th></tr>
${pays.map(x => `<tr><td>${x.date}${x.time ? ' ' + x.time : ''}</td><td>${x.type === 'sales' ? 'Daily sales' : 'Other: ' + esc(x.note || '')}</td><td>${esc(x.how || '')}${x.ref ? ' · ' + esc(x.ref) : ''}</td><td>${st(x)}</td><td class=n>${money(x.amount)}</td></tr>`).join('') || '<tr><td colspan=5 class=m>No payments this month</td></tr>'}
<tr class=t><td colspan=4>Total sent (daily sales ${money(S.sales)}, other ${money(S.extra)})</td><td class=n>${money(S.sales + S.extra)}</td></tr></table>
<h2>Car expenses</h2><table><tr><th>Date</th><th>Type</th><th>Details</th><th>Paid by</th><th class=n>Amount</th></tr>
${exps.map(x => `<tr><td>${x.date}</td><td>${CATN[x.cat] || ''}${x.part ? ' · ' + esc(x.part) : ''}</td><td>${esc(x.note || '')}${x.odo ? ' · ' + x.odo + ' km' : ''}${st(x) ? ' · ' + st(x) : ''}</td><td>${x.paidby === 'owner' ? 'Owner' : 'Driver'}</td><td class=n>${money(x.amount)}</td></tr>`).join('') || '<tr><td colspan=5 class=m>No expenses this month</td></tr>'}
<tr class=t><td colspan=4>Total expenses</td><td class=n>${money(S.expenses)}</td></tr></table>
${S.daysOff.length ? `<h2>Days off</h2><table><tr><th>Date</th><th>Reason</th><th>Status</th></tr>${S.daysOff.sort((a, c) => a.date.localeCompare(c.date)).map(x => `<tr><td>${x.date}</td><td>${esc(x.reason || '')}${x.note ? ' · ' + esc(x.note) : ''}</td><td>${x.ask ? (x.status === 'ok' ? 'approved' : x.status === 'no' ? 'declined' : 'awaiting approval') : 'logged'}</td></tr>`).join('')}</table>` : ''}
${earnRows}
<button onclick="print()">Print or save as PDF</button></body></html>`;
  return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}
async function wipe(env, book) { // delete every entry and go back to default targets; the two people stay linked
  await env.DB.batch([
    env.DB.prepare('DELETE FROM items WHERE book_id=?').bind(book.id),
    env.DB.prepare('DELETE FROM resets WHERE book_id=?').bind(book.id),
    env.DB.prepare('UPDATE books SET settings=? WHERE id=?').bind(JSON.stringify({ daily: 200, days: 7 }), book.id),
  ]);
}
const resetKb = id => ({ inline_keyboard: [[{ text: '✅ Agree to reset', callback_data: 'rs_ok:' + id }, { text: '❌ Decline', callback_data: 'rs_no:' + id }]] });
async function respondReset(env, book, role, agree) {
  const r = await resetOf(env, book.id);
  if (!r) return { error: 'There is no reset request waiting.' };
  if (r.by === role) return { error: 'You asked for this reset. The other person has to agree.' };
  const otherId = r.by === 'driver' ? book.driver_id : book.owner_id;
  if (agree) {
    await wipe(env, book);
    const msg = '🧹 CarBook has been reset. All entries were deleted by agreement of both the driver and the owner. You can start logging again.';
    for (const id of [book.driver_id, book.owner_id]) if (id) await tg(env, 'sendMessage', { chat_id: id, text: msg, reply_markup: openBtn(env) });
  } else {
    await env.DB.prepare('DELETE FROM resets WHERE book_id=?').bind(book.id).run();
    if (otherId) await tg(env, 'sendMessage', { chat_id: otherId, text: `❌ The ${role} declined the request to reset all entries. Nothing was deleted.` });
  }
  return { ok: true };
}
async function itemsOf(env, bookId, role) {
  const { results } = await env.DB.prepare('SELECT id,data,status,status_at FROM items WHERE book_id=?').bind(bookId).all();
  const out = {};
  for (const r of results) { try { const x = JSON.parse(r.data); if (role !== 'driver' && (x.kind === 'earn' || x.kind === 'trip' || r.status === 'draft')) continue; out[r.id] = { ...x, status: r.status, status_at: r.status_at }; } catch {} } // driver's earnings stay private
  if (env.BOT_TOKEN) for (const x of Object.values(out)) if (x.photo) x.photo_url = `/photo?id=${x.photo}&s=${await photoSig(env, x.photo)}`;
  return out;
}
async function photoSig(env, id) { return hex(await hmac('carbook-photo:' + env.BOT_TOKEN, id)).slice(0, 24); }
async function photoPage(env, url) {
  const id = url.searchParams.get('id') || '';
  if (url.searchParams.get('s') !== await photoSig(env, id)) return new Response('Not allowed', { status: 403 });
  const r = await env.DB.prepare('SELECT data FROM photos WHERE id=?').bind(id).first();
  if (!r) return new Response('Not found', { status: 404 });
  const m = r.data.match(/^data:(image\/(?:jpeg|png|webp));base64,(.+)$/);
  if (!m) return new Response('Bad image', { status: 500 });
  const bin = Uint8Array.from(atob(m[2]), c => c.charCodeAt(0));
  return new Response(bin, { headers: { 'Content-Type': m[1], 'Cache-Control': 'private, max-age=86400', ...CORS } });
}
function cleanItem(x) {
  const keep = ['kind', 'type', 'cat', 'part', 'amount', 'date', 'time', 'how', 'ref', 'note', 'paidby', 'odo', 'litres', 'ask', 'reason', 'photo', 'name', 'from', 'to', 'paid', 'paid_date', 'paid_how', 'received'];
  const o = {}; for (const k of keep) if (x[k] !== undefined && x[k] !== '') o[k] = x[k];
  if (!['pay', 'exp', 'earn', 'off', 'trip'].includes(o.kind)) throw new Error('bad kind');
  o.amount = Number(o.amount || 0);
  if (o.kind === 'off') o.amount = 0; else if (!(o.amount > 0) || o.amount > 1e7) throw new Error('bad amount');
  if (o.photo && !/^[a-z0-9]{6,20}$/.test(String(o.photo))) delete o.photo;
  if (o.reason) o.reason = String(o.reason).slice(0, 60);
  for (const k of ['name', 'from', 'to', 'paid_how']) if (o[k]) o[k] = String(o[k]).slice(0, 120);
  if (o.kind === 'trip') { if (!o.name) throw new Error('Add the name of the person'); o.paid = !!o.paid; if (o.paid_date && !/^\d{4}-\d{2}-\d{2}$/.test(o.paid_date)) delete o.paid_date; if (o.received !== undefined) { o.received = Number(o.received); if (!(o.received >= 0) || o.received > 1e7) delete o.received; } }
  else for (const k of ['name', 'from', 'to', 'paid', 'paid_date', 'paid_how', 'received']) delete o[k];
  if (!/^\d{4}-\d{2}-\d{2}$/.test(o.date || '')) throw new Error('bad date');
  for (const k of ['note', 'ref', 'part', 'how']) if (o[k]) o[k] = String(o[k]).slice(0, 500);
  if (o.ask && o.kind !== 'exp' && o.kind !== 'off') delete o.ask; if (o.ask) o.ask = true;
  return o;
}
function payLine(x, car) {
  const what = x.type === 'sales' ? 'daily sales' : 'other request' + (x.note ? `: ${esc(x.note)}` : '');
  return `💸 The driver${car ? ' of ' + esc(car) : ''} sent you <b>${money(x.amount)}</b>\n${what}\n${x.date}${x.time ? ' ' + x.time : ''} · ${esc(x.how || '')}${x.ref ? ' · ref ' + esc(x.ref) : ''}`;
}
const confirmKb = id => ({ inline_keyboard: [[{ text: '✅ Received', callback_data: 'ok:' + id }, { text: '⚠️ Not received', callback_data: 'no:' + id }]] });
const approveKb = id => ({ inline_keyboard: [[{ text: '✅ Approve', callback_data: 'ok:' + id }, { text: '❌ Decline', callback_data: 'no:' + id }]] });
function askLine(x, car) {
  return `🔧 The driver${car ? ' of ' + esc(car) : ''} is asking you to <b>approve a repair</b>\n<b>${money(x.amount)}</b> · ${esc(CATN[x.cat] || 'Expense')}${x.part ? ' · ' + esc(x.part) : ''}\n${esc(x.note || '')}${x.odo ? '\nOdometer ' + x.odo + ' km' : ''}`;
}
const carOf = b => JSON.parse(b.settings || '{}').car || '';
function offLine(x, car) {
  return `📅 The driver${car ? ' of ' + esc(car) : ''} is asking for a <b>day off</b> on <b>${x.date}</b>\nReason: ${esc(x.reason || 'not given')}${x.note ? '\n' + esc(x.note) : ''}\n\nIf you approve, that day won't count against the daily target.`;
}
function expLine(x, car) {
  return `🧾 The driver${car ? ' of ' + esc(car) : ''} logged a car expense\n<b>${money(x.amount)}</b> · ${esc(CATN[x.cat] || 'Expense')}${x.part ? ' · ' + esc(x.part) : ''}${x.litres ? ' · ' + x.litres + ' L' : ''}\n${x.date}${x.note ? ' · ' + esc(x.note) : ''}${x.odo ? '\nOdometer ' + x.odo + ' km' : ''}${x.paidby === 'owner' ? '\nPaid by: owner' : ''}`;
}
async function notifySent(env, book, id, x) { // the owner hears about an entry only once the driver sends it
  const car = carOf(book);
  if (x.kind === 'pay') return tg(env, 'sendMessage', { chat_id: book.owner_id, parse_mode: 'HTML', text: payLine(x, car), reply_markup: confirmKb(id) });
  if (x.ask) return tg(env, 'sendMessage', { chat_id: book.owner_id, parse_mode: 'HTML', text: askLine(x, car), reply_markup: approveKb(id) });
  return tg(env, 'sendMessage', { chat_id: book.owner_id, parse_mode: 'HTML', text: expLine(x, car), reply_markup: openBtn(env, 'View in CarBook') });
}
const lineFor = (x, car) => x.kind === 'off' ? offLine(x, car) : x.kind === 'exp' ? askLine(x, car) : payLine(x, car);

async function setStatus(env, book, id, status, viaChat) {
  const row = await env.DB.prepare('SELECT data,status FROM items WHERE id=? AND book_id=?').bind(id, book.id).first();
  if (!row) return null;
  await env.DB.prepare('UPDATE items SET status=?, status_at=? WHERE id=?').bind(status, Date.now(), id).run();
  const x = JSON.parse(row.data);
  const text = x.kind === 'off'
    ? (status === 'ok' ? `✅ The owner <b>approved</b> your day off on ${x.date}. It won't count against the target.` : `❌ The owner <b>declined</b> your day off on ${x.date}. It still counts towards the target.`)
    : x.kind === 'exp'
    ? (status === 'ok' ? `✅ The owner <b>approved</b> the ${money(x.amount)} repair${x.part ? ' (' + esc(x.part) + ')' : ''}. Go ahead.` : `❌ The owner <b>declined</b> the ${money(x.amount)} repair${x.part ? ' (' + esc(x.part) + ')' : ''}. Please talk to them before spending.`)
    : (status === 'ok' ? `✅ The owner confirmed receiving ${money(x.amount)} (${x.date}).` : `⚠️ The owner says the payment of ${money(x.amount)} (${x.date}${x.ref ? ', ref ' + esc(x.ref) : ''}) was <b>not received</b>. Please check with them.`);
  if (book.driver_id) await tg(env, 'sendMessage', { chat_id: book.driver_id, parse_mode: 'HTML', text });
  if (status === 'no' && x.kind === 'pay') await tellObservers(env, book, `👀 <b>Dispute${carOf(book) ? ' on ' + esc(carOf(book)) : ''}:</b> the owner says a payment of ${money(x.amount)} (${x.date}${x.ref ? ', ref ' + esc(x.ref) : ''}) was not received. The driver logged it as sent.`, openBtn(env));
  return x;
}

/* ---------- API ---------- */
async function api(req, env, path) {
  const user = await verifyInitData(req.headers.get('X-Init-Data'), env.BOT_TOKEN);
  if (!user) return err('Not signed in through Telegram', 401);
  const uid = user.id;
  const body = req.method === 'POST' ? await req.json().catch(() => ({})) : {};
  let book = await pickBook(env, uid, req.headers.get('X-Book') || body.book);

  if (path === 'me') {
    if (!book) return json({ book: null, items: {} });
    return full(env, book, uid);
  }

  if (path === 'start') { // first use, or an owner adding another car: create a new private book (imports anything saved on the phone)
    const role = body.role === 'owner' ? 'owner' : 'driver';
    if (book && body.another && role === 'owner') book = null;
    if (!book) {
      const id = rid(8);
      const settings = JSON.stringify(body.another ? { daily: 200, days: 7 } : (body.settings || { daily: 200, days: 7 }));
      const stmts = [env.DB.prepare(`INSERT INTO books (id,${role}_id,settings,created) VALUES (?,?,?,?)`).bind(id, uid, settings, Date.now())];
      for (const [iid, x] of (role === 'driver' && !body.another ? Object.entries(body.items || {}) : []).slice(0, 2000)) {
        try { stmts.push(env.DB.prepare('INSERT OR IGNORE INTO items (id,book_id,data,created,updated) VALUES (?,?,?,?,?)').bind(String(iid).slice(0, 40), id, JSON.stringify(cleanItem(x)), Date.now(), Date.now())); } catch {}
      }
      await env.DB.batch(stmts);
      book = await getBook(env, id);
    }
    return full(env, book, uid);
  }

  if (path === 'join') { // joining from inside the app with a code
    const raw = String(body.code || '').trim().toLowerCase();
    const r = /watch_/.test(raw) ? await joinObserver(env, raw.replace(/^.*watch_/, ''), uid) : await joinBook(env, raw.replace(/^.*join_/, ''), uid);
    if (r.error) return err(r.error);
    if (r.pending) return json({ pending: true });
    book = await getBook(env, r.book.id);
    return full(env, book, uid);
  }

  if (!book) return err('No CarBook yet', 404);
  const isDriver = book.driver_id === uid, myRole = roleOf(book, uid);

  if (myRole === 'observer') { // read-only, plus nudging and leaving
    if (path === 'statement') { const month = /^\d{4}-\d{2}$/.test(body.month || '') ? body.month : isoDay(new Date()).slice(0, 7); const u = new URL(req.url); return json({ url: `${u.origin}/statement?b=${book.id}&m=${month}&r=owner&s=${await statementSig(env, book.id, month, 'owner')}` }); }
    if (path === 'nudge') {
      const row = await env.DB.prepare('SELECT data,status FROM items WHERE id=? AND book_id=?').bind(String(body.id), book.id).first();
      if (!row) return err('Entry not found', 404);
      const x = JSON.parse(row.data), car = carOf(book);
      if (x.kind !== 'pay') return err('You can only nudge about payments');
      if (row.status === 'ok') return err('The owner has already confirmed this payment');
      if (row.status === 'no') {
        const t = `👀 <b>Message from the observer${car ? ' of ' + esc(car) : ''}:</b> the payment of ${money(x.amount)} on ${x.date}${x.ref ? ' (ref ' + esc(x.ref) + ')' : ''} is disputed. The driver says it was sent and the owner says it wasn't received. Please check your MoMo or bank records and settle it.`;
        for (const id of [book.driver_id, book.owner_id]) if (id) await tg(env, 'sendMessage', { chat_id: id, parse_mode: 'HTML', text: t, reply_markup: openBtn(env) });
      } else if (book.owner_id) {
        await tg(env, 'sendMessage', { chat_id: book.owner_id, parse_mode: 'HTML', reply_markup: confirmKb(String(body.id)),
          text: `👀 <b>Message from the observer${car ? ' of ' + esc(car) : ''}:</b> I can see a payment of ${money(x.amount)} from the driver on ${x.date}${x.ref ? ' (ref ' + esc(x.ref) + ')' : ''} that you haven't confirmed yet. Please confirm it, or mark it as not received.` });
      } else return err('There is no owner linked yet');
      return json({ ok: true });
    }
    if (path === 'leave') { await env.DB.prepare('DELETE FROM observers WHERE book_id=? AND user_id=?').bind(book.id, uid).run(); return json({ ok: true }); }
    return err('Observers can only view this CarBook', 403);
  }

  if (path === 'invite_observer') {
    const role = isDriver ? 'driver' : 'owner';
    const ex = await env.DB.prepare('SELECT code FROM obs_links WHERE book_id=? AND by_role=?').bind(book.id, role).first();
    const code = ex ? ex.code : rid(10);
    if (!ex) await env.DB.prepare('INSERT INTO obs_links (code, book_id, by_role) VALUES (?,?,?)').bind(code, book.id, role).run();
    return json({ link: `https://t.me/${env.BOT_USERNAME}?start=watch_${code}` });
  }

  if (path === 'observer_respond') {
    const r = await respondObserver(env, book, isDriver ? 'driver' : 'owner', Number(body.user), !!body.agree);
    if (r.error) return err(r.error, 409);
    return full(env, book, uid);
  }

  if (path === 'owe_link' || path === 'chase') { // a link the person who owes taps to get reminders; or remind them now
    if (!isDriver) return err('Only the driver can do this', 403);
    const name = String(body.name || '').trim().slice(0, 120); if (!name) return err('Missing name');
    const key = name.toLowerCase();
    let ol = await env.DB.prepare('SELECT * FROM owe_links WHERE book_id=? AND name_key=?').bind(book.id, key).first();
    if (!ol) { ol = { code: rid(10), user_id: null }; await env.DB.prepare('INSERT INTO owe_links (code, book_id, name_key) VALUES (?,?,?)').bind(ol.code, book.id, key).run(); }
    const link = `https://t.me/${env.BOT_USERNAME}?start=owe_${ol.code}`;
    if (path === 'owe_link') return json({ link, linked: !!ol.user_id });
    if (!ol.user_id) return json({ linked: false, link });
    const sent = await oweReminder(env, book, key, ol.user_id, new URL(req.url).origin);
    if (!sent) return err('Nothing is owed by this person right now');
    await env.DB.prepare('UPDATE owe_links SET last_nudge=?, nudges=COALESCE(nudges,0)+1 WHERE code=?').bind(Date.now(), ol.code).run();
    return json({ linked: true, sent: true });
  }

  if (path === 'receipt') {
    if (!isDriver) return err('Only the driver makes receipts', 403);
    const row = await env.DB.prepare('SELECT data FROM items WHERE id=? AND book_id=?').bind(String(body.id), book.id).first();
    if (!row || JSON.parse(row.data).kind !== 'trip') return err('Trip not found', 404);
    const u = new URL(req.url), id = String(body.id);
    return json({ url: `${u.origin}/receipt?b=${book.id}&i=${encodeURIComponent(id)}&s=${await statementSig(env, book.id, id, 'receipt')}` });
  }

  if (path === 'delete_request') { // delete the whole book from the server, with the other side's agreement
    const role = isDriver ? 'driver' : 'owner', otherId = isDriver ? book.owner_id : book.driver_id;
    if (!otherId) { await purge(env, book, `This CarBook${carOf(book) ? ' for ' + carOf(book) : ''} has been deleted.`); return json({ deleted: true }); }
    const ex = await env.DB.prepare('SELECT by_role FROM deletions WHERE book_id=?').bind(book.id).first();
    if (ex && ex.by_role !== role) return err(`The ${ex.by_role} has already asked to delete this CarBook. You can agree to it instead.`, 409);
    await env.DB.prepare('INSERT OR REPLACE INTO deletions (book_id, by_role, at) VALUES (?,?,?)').bind(book.id, role, Date.now()).run();
    await tg(env, 'sendMessage', { chat_id: otherId, parse_mode: 'HTML', reply_markup: openBtn(env, 'Review in CarBook'),
      text: `🗑 The ${role} wants to <b>delete this CarBook completely</b>${carOf(book) ? ' (' + esc(carOf(book)) + ')' : ''}. Every entry, photo and link would be removed from the server for good.\n\nNothing happens unless you agree in CarBook. The request expires in 48 hours.` });
    return full(env, book, uid);
  }

  if (path === 'delete_respond') {
    const ex = await env.DB.prepare('SELECT by_role, at FROM deletions WHERE book_id=?').bind(book.id).first(), role = isDriver ? 'driver' : 'owner';
    if (!ex || Date.now() - ex.at > RESET_TTL) return err('There is no delete request waiting.', 409);
    if (ex.by_role === role) return err('You asked for this. The other person has to agree.', 409);
    if (body.agree) { await purge(env, book, `🗑 This CarBook${carOf(book) ? ' for ' + carOf(book) : ''} has been deleted completely, by agreement of the driver and the owner.`); return json({ deleted: true }); }
    await env.DB.prepare('DELETE FROM deletions WHERE book_id=?').bind(book.id).run();
    const reqId = ex.by_role === 'driver' ? book.driver_id : book.owner_id;
    if (reqId) await tg(env, 'sendMessage', { chat_id: reqId, text: `The ${role} declined deleting the CarBook. Nothing was deleted.` });
    return full(env, book, uid);
  }

  if (path === 'delete_cancel') {
    await env.DB.prepare('DELETE FROM deletions WHERE book_id=? AND by_role=?').bind(book.id, isDriver ? 'driver' : 'owner').run();
    return full(env, book, uid);
  }

  if (path === 'remove_observers') {
    for (const id of await observersOf(env, book.id)) await tg(env, 'sendMessage', { chat_id: id, text: `You have been removed as an observer${carOf(book) ? ' of ' + carOf(book) : ''} in CarBook.` });
    await env.DB.batch([env.DB.prepare('DELETE FROM observers WHERE book_id=?').bind(book.id), env.DB.prepare('DELETE FROM obs_invites WHERE book_id=?').bind(book.id)]);
    return full(env, book, uid);
  }

  if (path === 'new_owner') { // driver moves on: the old records stay with the old owner, the driver starts a clean book
    if (!isDriver) return err('Only the driver can do this', 403);
    const s = JSON.parse(book.settings || '{}');
    if (book.owner_id) {
      await env.DB.prepare('UPDATE books SET driver_id=NULL, invite=NULL WHERE id=?').bind(book.id).run();
      await tg(env, 'sendMessage', { chat_id: book.owner_id, text: `The driver${s.car ? ' of ' + s.car : ''} has left this CarBook to work with a new owner. All the records stay with you. You can invite a new driver from Settings.`, reply_markup: openBtn(env) });
      await tellObservers(env, book, `The driver${s.car ? ' of ' + esc(s.car) : ''} has left this CarBook. The records stay with the owner.`);
    } else {
      await env.DB.batch([env.DB.prepare('DELETE FROM items WHERE book_id=?').bind(book.id), env.DB.prepare('DELETE FROM observers WHERE book_id=?').bind(book.id), env.DB.prepare('DELETE FROM books WHERE id=?').bind(book.id)]);
    }
    const id = rid(8);
    await env.DB.prepare('INSERT INTO books (id,driver_id,settings,created) VALUES (?,?,?,?)').bind(id, uid, JSON.stringify({ daily: s.daily || 200, days: s.days || 7 }), Date.now()).run();
    return full(env, await getBook(env, id), uid);
  }

  if (path === 'item') {
    if (!isDriver) return err('Only the driver can add entries', 403);
    let x; try { x = cleanItem(body.item || {}); } catch (e) { return err(e.message); }
    const id = String(body.id || rid()).slice(0, 40);
    const old = await env.DB.prepare('SELECT status,book_id,data FROM items WHERE id=?').bind(id).first();
    if (old && old.book_id !== book.id) return err('Not yours', 403);
    if (old && old.status === 'ok') {
      const o = JSON.parse(old.data);
      if (o.amount !== x.amount || o.kind !== x.kind) return err(`The owner already ${o.kind === 'exp' ? 'approved' : 'confirmed'} this, so the amount can't be changed`, 409);
    }
    if (x.kind === 'off' && book.owner_id) x.ask = true;
    if (x.ask && !book.owner_id) delete x.ask;
    // Payments stay on the driver's side ("draft") until the driver chooses to send them to the owner.
    const sendable = x.kind === 'pay' || x.kind === 'exp';
    const sendNow = sendable && !!body.send && !!book.owner_id && (!old || old.status === 'draft');
    if (sendable && body.send && !book.owner_id) return err('Invite the owner first, then you can send entries to them', 409);
    if (old) await env.DB.prepare(`UPDATE items SET data=?, updated=?, status=${sendNow ? "'pending'" : "CASE WHEN status='no' THEN 'pending' ELSE status END"} WHERE id=?`).bind(JSON.stringify(x), Date.now(), id).run();
    else await env.DB.prepare('INSERT INTO items (id,book_id,data,status,created,updated) VALUES (?,?,?,?,?,?)').bind(id, book.id, JSON.stringify(x), sendable && !sendNow ? 'draft' : 'pending', Date.now(), Date.now()).run();
    if (sendNow) await notifySent(env, book, id, x);
    if (!old && x.ask && book.owner_id && x.kind === 'off') {
      await tg(env, 'sendMessage', { chat_id: book.owner_id, parse_mode: 'HTML', text: lineFor(x, carOf(book)), reply_markup: approveKb(id) });
    }
    return json({ ok: true, id, status: sendable ? (sendNow ? 'pending' : (old ? old.status : 'draft')) : undefined });
  }

  if (path === 'send') { // send saved payments to the owner
    if (!isDriver) return err('Only the driver sends payments', 403);
    if (!book.owner_id) return err('Invite the owner first, then you can send payments to them', 409);
    const ids = (Array.isArray(body.ids) ? body.ids : []).map(String).slice(0, 100);
    let n = 0;
    for (const id of ids) {
      const row = await env.DB.prepare("SELECT data FROM items WHERE id=? AND book_id=? AND status='draft'").bind(id, book.id).first();
      if (!row) continue;
      const x = JSON.parse(row.data); if (x.kind !== 'pay' && x.kind !== 'exp') continue;
      await env.DB.prepare("UPDATE items SET status='pending', updated=? WHERE id=?").bind(Date.now(), id).run();
      await notifySent(env, book, id, x);
      n++;
    }
    return json({ ok: true, sent: n });
  }

  if (path === 'delete') {
    if (!isDriver) return err('Only the driver can delete entries', 403);
    const row = await env.DB.prepare('SELECT status FROM items WHERE id=? AND book_id=?').bind(body.id, book.id).first();
    if (!row) return json({ ok: true });
    if (row.status === 'ok') return err(`The owner already confirmed this, so it can't be deleted`, 409);
    await env.DB.prepare('DELETE FROM items WHERE id=?').bind(body.id).run();
    return json({ ok: true });
  }

  if (path === 'settings') {
    await env.DB.prepare('UPDATE books SET settings=? WHERE id=?').bind(JSON.stringify(body.settings || {}), book.id).run();
    return json({ ok: true });
  }

  if (path === 'invite') {
    const code = book.invite || rid(10);
    if (!book.invite) await env.DB.prepare('UPDATE books SET invite=? WHERE id=?').bind(code, book.id).run();
    return json({ link: `https://t.me/${env.BOT_USERNAME}?start=join_${code}` });
  }

  if (path === 'unlink') { // remove the other person from this book; the records stay in it
    const col = isDriver ? 'owner_id' : 'driver_id', gone = isDriver ? book.owner_id : book.driver_id;
    await env.DB.prepare(`UPDATE books SET ${col}=NULL, invite=NULL WHERE id=?`).bind(book.id).run();
    if (gone) await tg(env, 'sendMessage', { chat_id: gone, text: `The ${isDriver ? 'driver' : 'owner'} has removed you from their CarBook${carOf(book) ? ' for ' + carOf(book) : ''}.` });
    return json({ ok: true });
  }

  if (path === 'reset_request') {
    const role = isDriver ? 'driver' : 'owner';
    if (!(book.driver_id && book.owner_id)) { await wipe(env, book); return full(env, book, uid); } // alone: no one else to ask
    const r = await resetOf(env, book.id);
    if (r && r.by !== role) return err(`The ${r.by} has already asked for a reset. You can agree to it instead.`, 409);
    await env.DB.prepare('INSERT OR REPLACE INTO resets (book_id, by_role, at) VALUES (?,?,?)').bind(book.id, role, Date.now()).run();
    const otherId = isDriver ? book.owner_id : book.driver_id;
    await tg(env, 'sendMessage', { chat_id: otherId, parse_mode: 'HTML', reply_markup: resetKb(book.id),
      text: `🧹 The ${role} wants to <b>reset CarBook</b>. This deletes <b>every entry</b> (payments, expenses and earnings) for both of you and puts the targets back to default. It can't be undone.\n\nNothing is deleted unless you agree. The request expires in 48 hours.` });
    return full(env, book, uid);
  }

  if (path === 'reset_respond') {
    const r = await respondReset(env, book, isDriver ? 'driver' : 'owner', !!body.agree);
    if (r.error) return err(r.error, 409);
    return full(env, book, uid);
  }

  if (path === 'reset_cancel') {
    const r = await resetOf(env, book.id), role = isDriver ? 'driver' : 'owner';
    if (r && r.by === role) {
      await env.DB.prepare('DELETE FROM resets WHERE book_id=?').bind(book.id).run();
      const otherId = isDriver ? book.owner_id : book.driver_id;
      if (otherId) await tg(env, 'sendMessage', { chat_id: otherId, text: `The ${role} cancelled the reset request. Nothing was deleted.` });
    }
    return full(env, book, uid);
  }

  if (path === 'photo') { // receipt photo, already shrunk on the phone
    if (!isDriver) return err('Only the driver adds photos', 403);
    const data = String(body.data || '');
    if (!/^data:image\/(jpeg|png|webp);base64,/.test(data)) return err('Not an image');
    if (data.length > 900000) return err('Photo is too large');
    const id = rid(12);
    await env.DB.prepare('INSERT INTO photos (id,book_id,data,created) VALUES (?,?,?,?)').bind(id, book.id, data, Date.now()).run();
    return json({ id, url: `/photo?id=${id}&s=${await photoSig(env, id)}` });
  }

  if (path === 'overview') { // owner: every car at a glance for the current month
    const month = isoDay(new Date()).slice(0, 7), out = [];
    for (const b of await booksOf(env, uid)) {
      if (b.owner_id !== uid) continue;
      const S = await monthSummary(env, b, month); delete S.items;
      out.push({ id: b.id, linked: !!b.driver_id, ...S });
    }
    return json({ cars: out });
  }

  if (path === 'statement') {
    const month = /^\d{4}-\d{2}$/.test(body.month || '') ? body.month : isoDay(new Date()).slice(0, 7);
    const role = isDriver ? 'driver' : 'owner';
    const u = new URL(req.url);
    return json({ url: `${u.origin}/statement?b=${book.id}&m=${month}&r=${role}&s=${await statementSig(env, book.id, month, role)}` });
  }

  if (path === 'status') {
    if (isDriver) return err('Only the owner confirms payments', 403);
    if (!['ok', 'no'].includes(body.status)) return err('bad status');
    const x = await setStatus(env, book, String(body.id), body.status);
    return x ? json({ ok: true }) : err('Not found', 404);
  }

  return err('Unknown', 404);
}

/* ---------- Telegram webhook ---------- */
// The webhook secret is derived from the bot token, so the token is the only secret to set up.
async function hookSecret(env) { return hex(await hmac('carbook-webhook', env.BOT_TOKEN)).slice(0, 48); }
async function webhook(req, env) {
  if (req.headers.get('X-Telegram-Bot-Api-Secret-Token') !== await hookSecret(env)) return new Response('no', { status: 403 });
  const u = await req.json().catch(() => ({}));

  if (u.message && u.message.text) {
    const m = u.message, from = m.from, text = m.text.trim();
    const owe = text.match(/^\/start owe_([a-z0-9]+)/);
    if (owe) {
      const ol = await env.DB.prepare('SELECT * FROM owe_links WHERE code=?').bind(owe[1]).first();
      const book = ol && await getBook(env, ol.book_id);
      if (!book) return reply(env, m.chat.id, 'That link is not valid any more.');
      await env.DB.prepare('UPDATE owe_links SET user_id=?, last_nudge=?, nudges=0 WHERE code=?').bind(from.id, Date.now(), ol.code).run();
      const any = await oweReminder(env, book, ol.name_key, from.id, new URL(req.url).origin, true);
      if (!any) await reply(env, m.chat.id, 'Thanks! You have nothing to pay right now.');
      if (book.driver_id) await tg(env, 'sendMessage', { chat_id: book.driver_id, text: `🔔 ${titleCase(ol.name_key)} opened your payment reminder link. CarBook will remind them every 2 days until you mark their trips as paid.` });
      return new Response('ok');
    }
    const watch = text.match(/^\/start watch_([a-z0-9]+)/);
    if (watch) {
      const r = await joinObserver(env, watch[1], from.id);
      if (r.error) return reply(env, m.chat.id, r.error);
      if (r.pending) return reply(env, m.chat.id, `Thanks. You've asked to be an <b>observer</b>${carOf(r.book) ? ' of ' + esc(carOf(r.book)) : ''}. Both the driver and the owner have to agree, so you'll get a message here once the other side allows it.`);
      return reply(env, m.chat.id, `Welcome! You're now an <b>observer</b>${carOf(r.book) ? ' of ' + esc(carOf(r.book)) : ''}.\n\nYou can see every payment, expense and target, but you can't change anything. You'll get a message if a payment is disputed or goes unconfirmed, and you can nudge the owner or driver from the app.`, openBtn(env));
    }
    const join = text.match(/^\/start join_([a-z0-9]+)/);
    if (join) {
      const r = await joinBook(env, join[1], from.id);
      if (r.error) return reply(env, m.chat.id, r.error, r.mine ? openBtn(env) : undefined);
      return reply(env, m.chat.id, r.role === 'owner'
        ? `Welcome! You're now linked as the <b>owner</b> of this car.\n\nYou'll get a message here every time the driver sends you money, with buttons to confirm it. Tap below to see the full record.`
        : `Welcome! You're now linked as the <b>driver</b>.\n\nOpen CarBook to log each payment to the owner, your expenses and earnings.`, openBtn(env));
    }
    if (text.startsWith('/start') || text === '/help') {
      return reply(env, m.chat.id, 'CarBook keeps a shared record of every payment from a driver to the car owner, plus car expenses and targets.\n\nTap the button, choose whether you are the driver or the owner, then send the invite link to the other person.', openBtn(env));
    }
    return new Response('ok');
  }

  if (u.callback_query) {
    const q = u.callback_query, [act, id] = (q.data || '').split(':');
    if (act === 'ob_ok' || act === 'ob_no') {
      const [, bid, usr] = (q.data || '').split(':');
      const book = await getBook(env, bid);
      if (!book || (book.driver_id !== q.from.id && book.owner_id !== q.from.id)) { await tg(env, 'answerCallbackQuery', { callback_query_id: q.id, text: 'This request is not for you.' }); return new Response('ok'); }
      const r = await respondObserver(env, book, book.driver_id === q.from.id ? 'driver' : 'owner', Number(usr), act === 'ob_ok');
      await tg(env, 'answerCallbackQuery', { callback_query_id: q.id, text: r.error || (act === 'ob_ok' ? 'Observer allowed' : 'Observer declined') });
      if (!r.error && q.message) await tg(env, 'editMessageText', { chat_id: q.message.chat.id, message_id: q.message.message_id, text: act === 'ob_ok' ? '✅ You allowed the observer.' : '❌ You declined the observer.' });
      return new Response('ok');
    }
    if (act === 'rs_ok' || act === 'rs_no') {
      const book = await getBook(env, id);
      if (!book || (book.driver_id !== q.from.id && book.owner_id !== q.from.id)) { await tg(env, 'answerCallbackQuery', { callback_query_id: q.id, text: 'This request is not for you.' }); return new Response('ok'); }
      const r = await respondReset(env, book, book.driver_id === q.from.id ? 'driver' : 'owner', act === 'rs_ok');
      await tg(env, 'answerCallbackQuery', { callback_query_id: q.id, text: r.error || (act === 'rs_ok' ? 'CarBook has been reset' : 'Reset declined') });
      if (!r.error && q.message) await tg(env, 'editMessageText', { chat_id: q.message.chat.id, message_id: q.message.message_id, text: act === 'rs_ok' ? '🧹 You agreed. All entries were deleted.' : '❌ You declined the reset. Nothing was deleted.' });
      return new Response('ok');
    }
    const it = await env.DB.prepare('SELECT book_id FROM items WHERE id=?').bind(id).first();
    const ib = it && await getBook(env, it.book_id);
    if (!ib || ib.owner_id !== q.from.id) { await tg(env, 'answerCallbackQuery', { callback_query_id: q.id, text: it ? 'Only the owner can do this.' : 'Entry not found (it may have been deleted).' }); return new Response('ok'); }
    const x = await setStatus(env, ib, id, act === 'ok' ? 'ok' : 'no');
    const isExp = x && (x.kind === 'exp' || x.kind === 'off');
    await tg(env, 'answerCallbackQuery', { callback_query_id: q.id, text: !x ? 'Entry not found' : isExp ? (act === 'ok' ? 'Approved' : 'Declined') : (act === 'ok' ? 'Marked as received' : 'Driver has been told') });
    if (x && q.message) {
      const head = lineFor(x, carOf(ib));
      const tail = isExp ? (act === 'ok' ? '✅ You approved this' : '❌ You declined this') : (act === 'ok' ? '✅ You confirmed receiving this' : '⚠️ You marked this as not received');
      await tg(env, 'editMessageText', { chat_id: q.message.chat.id, message_id: q.message.message_id, parse_mode: 'HTML', text: head + `\n\n${tail}` });
    }
    return new Response('ok');
  }
  return new Response('ok');
}
async function joinObserver(env, code, uid) {
  const inv = code && await env.DB.prepare('SELECT book_id, by_role FROM obs_links WHERE code=?').bind(code).first();
  if (!inv) return { error: 'That observer link is not valid any more. Ask for a new one.' };
  const book = await getBook(env, inv.book_id);
  if (!book) return { error: 'That CarBook no longer exists.' };
  if (book.driver_id === uid || book.owner_id === uid) return { error: 'You are already the driver or owner of this CarBook.' };
  if (await env.DB.prepare('SELECT 1 FROM observers WHERE book_id=? AND user_id=?').bind(book.id, uid).first()) return { book, role: 'observer' };
  const otherId = inv.by_role === 'driver' ? book.owner_id : book.driver_id;
  if (otherId) { // both sides must agree to an observer
    await env.DB.prepare('INSERT OR REPLACE INTO obs_requests (book_id, user_id, by_role, at) VALUES (?,?,?,?)').bind(book.id, uid, inv.by_role, Date.now()).run();
    await tg(env, 'sendMessage', { chat_id: otherId, parse_mode: 'HTML', reply_markup: { inline_keyboard: [[{ text: '✅ Allow', callback_data: `ob_ok:${book.id}:${uid}` }, { text: '❌ Decline', callback_data: `ob_no:${book.id}:${uid}` }]] },
      text: `👀 The ${inv.by_role} has invited an <b>observer</b> (for example an accountant or mediator) to your CarBook${carOf(book) ? ' for ' + esc(carOf(book)) : ''}. They would see the records but not change anything.\n\nThey only get in if you allow it.` });
    return { book, pending: true };
  }
  await env.DB.prepare('INSERT OR IGNORE INTO observers (book_id, user_id, created) VALUES (?,?,?)').bind(book.id, uid, Date.now()).run();
  const inviter = inv.by_role === 'driver' ? book.driver_id : book.owner_id;
  if (inviter) await tg(env, 'sendMessage', { chat_id: inviter, text: `👀 Your observer has joined the CarBook${carOf(book) ? ' for ' + carOf(book) : ''}.` });
  return { book, role: 'observer' };
}
async function respondObserver(env, book, role, user, agree) {
  const rq = await env.DB.prepare('SELECT by_role FROM obs_requests WHERE book_id=? AND user_id=?').bind(book.id, user).first();
  if (!rq) return { error: 'That request is no longer waiting.' };
  if (rq.by_role === role) return { error: 'You invited this observer. The other side has to allow it.' };
  await env.DB.prepare('DELETE FROM obs_requests WHERE book_id=? AND user_id=?').bind(book.id, user).run();
  const inviter = rq.by_role === 'driver' ? book.driver_id : book.owner_id, car = carOf(book);
  if (agree) {
    await env.DB.prepare('INSERT OR IGNORE INTO observers (book_id, user_id, created) VALUES (?,?,?)').bind(book.id, user, Date.now()).run();
    await tg(env, 'sendMessage', { chat_id: user, parse_mode: 'HTML', reply_markup: openBtn(env), text: `✅ You're now an <b>observer</b>${car ? ' of ' + esc(car) : ''}. Both the driver and the owner agreed. You can see the records but can't change anything.` });
    if (inviter) await tg(env, 'sendMessage', { chat_id: inviter, text: `✅ The ${role} allowed your observer. They can now see the CarBook.` });
  } else {
    await tg(env, 'sendMessage', { chat_id: user, text: `The request to observe this CarBook${car ? ' (' + car + ')' : ''} was declined.` });
    if (inviter) await tg(env, 'sendMessage', { chat_id: inviter, text: `❌ The ${role} declined the observer you invited.` });
  }
  return { ok: true };
}
const titleCase = s => String(s).replace(/\b\w/g, c => c.toUpperCase());
async function oweReminder(env, book, key, chatId, origin, first) { // lists what this person still owes, with receipt links
  const { results } = await env.DB.prepare('SELECT id, data FROM items WHERE book_id=?').bind(book.id).all();
  const trips = results.map(r => ({ id: r.id, ...JSON.parse(r.data) })).filter(x => x.kind === 'trip' && !x.paid && String(x.name || '').toLowerCase() === key).sort((a, c) => a.date.localeCompare(c.date));
  if (!trips.length) return false;
  const total = trips.reduce((t, x) => t + x.amount, 0);
  const lines = [];
  for (const x of trips) lines.push(`• ${x.date}${x.time ? ' ' + x.time : ''}: ${esc(x.from || '?')} → ${esc(x.to || '?')} · <b>${money(x.amount)}</b>\n  <a href="${origin}/receipt?b=${book.id}&i=${encodeURIComponent(x.id)}&s=${await statementSig(env, book.id, x.id, 'receipt')}">View receipt</a>`);
  const head = first ? `Hello ${esc(titleCase(trips[0].name))} 👋 Here are the trips you took that are still waiting for payment:` : `⏰ <b>Payment reminder</b> for ${esc(titleCase(trips[0].name))}. These trips are still unpaid:`;
  await tg(env, 'sendMessage', { chat_id: chatId, parse_mode: 'HTML', disable_web_page_preview: true,
    text: `${head}\n\n${lines.join('\n')}\n\n<b>Total owed: ${money(total)}</b>\nPlease pay the driver${carOf(book) ? ' of ' + esc(carOf(book)) : ''} as soon as you can. You'll get a reminder every 2 days until it's settled.` });
  return true;
}
async function chaseDebts(env) { // every 2 days, for people who opened their reminder link
  const { results } = await env.DB.prepare('SELECT * FROM owe_links WHERE user_id IS NOT NULL').all();
  const origin = env.WORKER_URL || 'https://carbook.tenplusdigitalone.workers.dev';
  for (const ol of results) {
    if (ol.last_nudge && Date.now() - ol.last_nudge < 2 * 86400000 - 3600000) continue;
    const book = await getBook(env, ol.book_id); if (!book) continue;
    if (await oweReminder(env, book, ol.name_key, ol.user_id, origin)) await env.DB.prepare('UPDATE owe_links SET last_nudge=?, nudges=COALESCE(nudges,0)+1 WHERE code=?').bind(Date.now(), ol.code).run();
  }
}
async function purge(env, book, msg) {
  const people = [book.driver_id, book.owner_id, ...(await observersOf(env, book.id))].filter(Boolean);
  await env.DB.batch(['items', 'photos', 'observers', 'obs_invites', 'obs_links', 'obs_requests', 'resets', 'deletions', 'owe_links'].map(t => env.DB.prepare(`DELETE FROM ${t} WHERE book_id=?`).bind(book.id)).concat([env.DB.prepare('DELETE FROM books WHERE id=?').bind(book.id)]));
  for (const id of people) await tg(env, 'sendMessage', { chat_id: id, text: msg });
}
async function joinBook(env, code, uid) {
  if (!code) return { error: 'Missing invite code.' };
  const book = await env.DB.prepare('SELECT * FROM books WHERE invite=?').bind(code).first();
  if (!book) return { error: 'That invite link is not valid any more. Ask for a new one.' };
  if (book.driver_id === uid || book.owner_id === uid) return { error: 'This is your own invite link. Send it to the other person instead.', mine: true };
  const role = !book.owner_id ? 'owner' : !book.driver_id ? 'driver' : null;
  if (!role) return { error: 'This CarBook already has both a driver and an owner.' };
  if (role === 'driver') { // a person drives one car at a time; owners can have several
    const other = await env.DB.prepare('SELECT id FROM books WHERE driver_id=?').bind(uid).first();
    if (other) return { error: 'Your Telegram account is already the driver of a different CarBook.' };
  }
  await env.DB.prepare(`UPDATE books SET ${role}_id=? WHERE id=?`).bind(uid, book.id).run();
  const otherId = role === 'owner' ? book.driver_id : book.owner_id;
  if (otherId) await tg(env, 'sendMessage', { chat_id: otherId, text: role === 'owner' ? '✅ The owner has joined your CarBook. They will get a message every time you log a payment.' : '✅ The driver has joined your CarBook. You will get a message every time they log a payment.' });
  return { book, role };
}
async function reply(env, chat_id, text, reply_markup) { await tg(env, 'sendMessage', { chat_id, text, parse_mode: 'HTML', reply_markup }); return new Response('ok'); }

/* ---------- document expiry reminders ---------- */
const DOCS = { insurance: 'Insurance', roadworthy: 'Roadworthy certificate', licence: "Driver's licence", other: 'Other document' };
async function docReminders(env, b, s, today) {
  const d = s.docs || {};
  for (const [k, name] of Object.entries(DOCS)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d[k] || '')) continue;
    const left = Math.round((Date.parse(d[k] + 'T12:00Z') - Date.parse(today + 'T12:00Z')) / 86400000);
    if (![30, 14, 7, 3, 1, 0].includes(left) && !(left < 0 && left % 7 === 0 && left >= -28)) continue;
    const label = k === 'other' && d.otherName ? d.otherName : name;
    const when = left > 1 ? `expires in <b>${left} days</b> (${d[k]})` : left === 1 ? `expires <b>tomorrow</b> (${d[k]})` : left === 0 ? `expires <b>today</b>` : `<b>expired ${-left} days ago</b> (${d[k]})`;
    const text = `📄 ${esc(label)}${s.car ? ' for ' + esc(s.car) : ''} ${when}. Please renew it and update the date in CarBook settings.`;
    const to = k === 'licence' ? [b.driver_id, b.owner_id] : [b.owner_id, b.driver_id];
    for (const id of to) if (id) await tg(env, 'sendMessage', { chat_id: id, parse_mode: 'HTML', text, reply_markup: openBtn(env) });
  }
}

/* ---------- payments left unconfirmed for 2+ days ---------- */
async function staleCheck(env, b, today) {
  if (!b.owner_id) return;
  const cut = isoDay(new Date(Date.parse(today + 'T12:00Z') - 2 * 86400000));
  const { results } = await env.DB.prepare("SELECT data FROM items WHERE book_id=? AND status='pending'").bind(b.id).all();
  const stale = results.map(r => JSON.parse(r.data)).filter(x => x.kind === 'pay' && x.date <= cut);
  if (!stale.length) return;
  const total = stale.reduce((t, x) => t + x.amount, 0), car = carOf(b);
  await tg(env, 'sendMessage', { chat_id: b.owner_id, parse_mode: 'HTML', reply_markup: openBtn(env, 'Confirm them'), text: `⏳ You have ${stale.length} payment${stale.length > 1 ? 's' : ''} (${money(total)})${car ? ' for ' + esc(car) : ''} from the driver waiting for your confirmation for 2 days or more.` });
  await tellObservers(env, b, `👀 ${stale.length} payment${stale.length > 1 ? 's' : ''} (${money(total)})${car ? ' on ' + esc(car) : ''} have gone unconfirmed by the owner for 2 days or more. You can nudge the owner from the app.`, openBtn(env));
}

/* ---------- daily reminder (cron) ---------- */
async function remind(env) {
  await ensureSchema(env);
  try { await chaseDebts(env); } catch (e) { console.log('chase failed ' + e.message); }
  const today = new Date().toISOString().slice(0, 10); // Ghana is UTC
  const dow = new Date().getUTCDay();
  const { results } = await env.DB.prepare('SELECT * FROM books').all();
  for (const b of results) {
    const s = JSON.parse(b.settings || '{}'), daily = Number(s.daily) || 0, days = Number(s.days) || 7;
    await docReminders(env, b, s, today);
    await staleCheck(env, b, today);
    if (!b.driver_id || !daily || s.remind === false) continue;
    if ((days === 6 && dow === 0) || (days === 5 && (dow === 0 || dow === 6))) continue;
    const { results: rows } = await env.DB.prepare('SELECT data,status FROM items WHERE book_id=?').bind(b.id).all();
    const its = rows.map(r => ({ ...JSON.parse(r.data), status: r.status })).filter(x => x.status !== 'draft');
    if (offDays(its).has(today)) continue;
    const sent = its.filter(x => x.kind === 'pay' && x.type === 'sales' && x.date === today).reduce((a, x) => a + x.amount, 0);
    if (sent >= daily) continue;
    await tg(env, 'sendMessage', {
      chat_id: b.driver_id, parse_mode: 'HTML', reply_markup: openBtn(env, 'Log it now'),
      text: sent ? `Reminder: you've logged ${money(sent)} of today's ${money(daily)} to the owner. ${money(daily - sent)} to go.` : `Reminder: today's ${money(daily)} payment to the owner hasn't been logged yet.`,
    });
  }
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });
    try {
      await ensureSchema(env);
      if (url.pathname.startsWith('/api/')) return await api(req, env, url.pathname.slice(5));
      if (url.pathname === '/telegram') return await webhook(req, env);
      if (url.pathname === '/statement') return await statementPage(env, url);
      if (url.pathname === '/photo') return await photoPage(env, url);
      if (url.pathname === '/receipt') return await receiptPage(env, url);
      if (url.pathname === '/setup') { // one-time: point the bot at this worker (harmless to repeat)
        if (!env.BOT_TOKEN) return new Response('Add the BOT_TOKEN secret first.', { status: 400 });
        const r = await tg(env, 'setWebhook', { url: `${url.origin}/telegram`, secret_token: await hookSecret(env), allowed_updates: ['message', 'callback_query'] });
        await tg(env, 'setChatMenuButton', { menu_button: { type: 'web_app', text: 'CarBook GH', web_app: { url: env.APP_URL } } });
        return new Response(r.ok ? 'CarBook is connected to Telegram. You can close this page.' : 'Telegram said: ' + JSON.stringify(r), { headers: { 'Content-Type': 'text/plain' } });
      }
      return new Response('CarBook server is running.', { headers: CORS });
    } catch (e) {
      return err('Server error: ' + e.message, 500);
    }
  },
  async scheduled(event, env, ctx) { ctx.waitUntil(remind(env)); },
};
