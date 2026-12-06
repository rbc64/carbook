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
const getBookFor = (env, uid) => env.DB.prepare('SELECT * FROM books WHERE driver_id=?1 OR owner_id=?1 ORDER BY (driver_id=?1) DESC, created LIMIT 1').bind(uid).first();
async function booksOf(env, uid) {
  const { results } = await env.DB.prepare('SELECT * FROM books WHERE driver_id=?1 OR owner_id=?1 ORDER BY created').bind(uid).all();
  return results;
}
async function pickBook(env, uid, want) {
  if (want) { const b = await getBook(env, want); if (b && (b.driver_id === uid || b.owner_id === uid)) return b; }
  return getBookFor(env, uid);
}
const getBook = (env, id) => env.DB.prepare('SELECT * FROM books WHERE id=?').bind(id).first();
function bookOut(b, uid) {
  return { id: b.id, role: b.driver_id === uid ? 'driver' : 'owner', linked: !!(b.driver_id && b.owner_id), settings: JSON.parse(b.settings || '{}') };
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
  const books = (await booksOf(env, uid)).map(b => { const s = JSON.parse(b.settings || '{}'); return { id: b.id, role: b.driver_id === uid ? 'driver' : 'owner', car: s.car || '', linked: !!(b.driver_id && b.owner_id) }; });
  return json({ book: out, books, items: await itemsOf(env, book.id, out.role) });
}

/* ---------- month maths (Ghana is UTC) ---------- */
const isoDay = d => d.toISOString().slice(0, 10);
function workDays(from, to, days) {
  let n = 0; const d = new Date(from + 'T12:00Z'), e = new Date(to + 'T12:00Z');
  while (d <= e) { const w = d.getUTCDay(); if (days >= 7 || (days === 6 && w !== 0) || (days <= 5 && w !== 0 && w !== 6)) n++; d.setUTCDate(d.getUTCDate() + 1); }
  return n;
}
function counts(x) { return !(x.kind === 'exp' && x.ask && x.status !== 'ok'); } // repairs still waiting for approval are not spent yet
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
    target: from > mEnd ? 0 : daily * workDays(from, mEnd, days),
    targetSoFar: from > upto ? 0 : daily * workDays(from, upto, days),
    sales: sum(sales), confirmed: sum(sales.filter(x => x.status === 'ok')),
    extra: sum(inM.filter(x => x.kind === 'pay' && x.type === 'extra')),
    expenses: sum(inM.filter(x => x.kind === 'exp' && counts(x))),
    pending: inM.filter(x => x.kind === 'pay' && x.status !== 'ok').length + items.filter(x => x.kind === 'exp' && x.ask && x.status === 'pending').length,
    items: inM,
  };
}

/* ---------- statement page (signed link, opens in any browser) ---------- */
async function statementSig(env, bookId, month, role) { return hex(await hmac('carbook-statement:' + env.BOT_TOKEN, `${bookId}|${month}|${role}`)).slice(0, 32); }
const CATN = { petrol: 'Petrol', servicing: 'Servicing / repair', bolt: 'Bolt commission', misc: 'Miscellaneous' };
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
  for (const r of results) { try { const x = JSON.parse(r.data); if (role === 'owner' && x.kind === 'earn') continue; out[r.id] = { ...x, status: r.status, status_at: r.status_at }; } catch {} } // driver's earnings stay private
  return out;
}
function cleanItem(x) {
  const keep = ['kind', 'type', 'cat', 'part', 'amount', 'date', 'time', 'how', 'ref', 'note', 'paidby', 'odo', 'litres', 'ask'];
  const o = {}; for (const k of keep) if (x[k] !== undefined && x[k] !== '') o[k] = x[k];
  if (!['pay', 'exp', 'earn'].includes(o.kind)) throw new Error('bad kind');
  o.amount = Number(o.amount); if (!(o.amount > 0) || o.amount > 1e7) throw new Error('bad amount');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(o.date || '')) throw new Error('bad date');
  for (const k of ['note', 'ref', 'part', 'how']) if (o[k]) o[k] = String(o[k]).slice(0, 500);
  if (o.ask && o.kind !== 'exp') delete o.ask; if (o.ask) o.ask = true;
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

async function setStatus(env, book, id, status, viaChat) {
  const row = await env.DB.prepare('SELECT data,status FROM items WHERE id=? AND book_id=?').bind(id, book.id).first();
  if (!row) return null;
  await env.DB.prepare('UPDATE items SET status=?, status_at=? WHERE id=?').bind(status, Date.now(), id).run();
  const x = JSON.parse(row.data);
  const text = x.kind === 'exp'
    ? (status === 'ok' ? `✅ The owner <b>approved</b> the ${money(x.amount)} repair${x.part ? ' (' + esc(x.part) + ')' : ''}. Go ahead.` : `❌ The owner <b>declined</b> the ${money(x.amount)} repair${x.part ? ' (' + esc(x.part) + ')' : ''}. Please talk to them before spending.`)
    : (status === 'ok' ? `✅ The owner confirmed receiving ${money(x.amount)} (${x.date}).` : `⚠️ The owner says the payment of ${money(x.amount)} (${x.date}${x.ref ? ', ref ' + esc(x.ref) : ''}) was <b>not received</b>. Please check with them.`);
  if (book.driver_id) await tg(env, 'sendMessage', { chat_id: book.driver_id, parse_mode: 'HTML', text });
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
    const r = await joinBook(env, String(body.code || '').trim().toLowerCase().replace(/^.*join_/, ''), uid);
    if (r.error) return err(r.error);
    book = await getBook(env, r.book.id);
    return full(env, book, uid);
  }

  if (!book) return err('No CarBook yet', 404);
  const isDriver = book.driver_id === uid;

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
    if (x.ask && !book.owner_id) delete x.ask;
    if (old) await env.DB.prepare('UPDATE items SET data=?, updated=?, status=CASE WHEN status=\'no\' THEN \'pending\' ELSE status END WHERE id=?').bind(JSON.stringify(x), Date.now(), id).run();
    else await env.DB.prepare('INSERT INTO items (id,book_id,data,created,updated) VALUES (?,?,?,?,?)').bind(id, book.id, JSON.stringify(x), Date.now(), Date.now()).run();
    if (!old && x.kind === 'pay' && book.owner_id) {
      await tg(env, 'sendMessage', { chat_id: book.owner_id, parse_mode: 'HTML', text: payLine(x, carOf(book)), reply_markup: confirmKb(id) });
    }
    if (!old && x.ask && book.owner_id) {
      await tg(env, 'sendMessage', { chat_id: book.owner_id, parse_mode: 'HTML', text: askLine(x, carOf(book)), reply_markup: approveKb(id) });
    }
    return json({ ok: true, id });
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

  if (path === 'unlink') { // remove the other person from this book
    const col = isDriver ? 'owner_id' : 'driver_id';
    await env.DB.prepare(`UPDATE books SET ${col}=NULL, invite=NULL WHERE id=?`).bind(book.id).run();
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
    const isExp = x && x.kind === 'exp';
    await tg(env, 'answerCallbackQuery', { callback_query_id: q.id, text: !x ? 'Entry not found' : isExp ? (act === 'ok' ? 'Repair approved' : 'Repair declined') : (act === 'ok' ? 'Marked as received' : 'Driver has been told') });
    if (x && q.message) {
      const head = isExp ? askLine(x, carOf(ib)) : payLine(x, carOf(ib));
      const tail = isExp ? (act === 'ok' ? '✅ You approved this' : '❌ You declined this') : (act === 'ok' ? '✅ You confirmed receiving this' : '⚠️ You marked this as not received');
      await tg(env, 'editMessageText', { chat_id: q.message.chat.id, message_id: q.message.message_id, parse_mode: 'HTML', text: head + `\n\n${tail}` });
    }
    return new Response('ok');
  }
  return new Response('ok');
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

/* ---------- daily reminder (cron) ---------- */
async function remind(env) {
  await ensureSchema(env);
  const today = new Date().toISOString().slice(0, 10); // Ghana is UTC
  const dow = new Date().getUTCDay();
  const { results } = await env.DB.prepare('SELECT * FROM books').all();
  for (const b of results) {
    const s = JSON.parse(b.settings || '{}'), daily = Number(s.daily) || 0, days = Number(s.days) || 7;
    if (!b.driver_id || !daily || s.remind === false) continue;
    if ((days === 6 && dow === 0) || (days === 5 && (dow === 0 || dow === 6))) continue;
    const { results: rows } = await env.DB.prepare('SELECT data FROM items WHERE book_id=?').bind(b.id).all();
    const sent = rows.map(r => JSON.parse(r.data)).filter(x => x.kind === 'pay' && x.type === 'sales' && x.date === today).reduce((a, x) => a + x.amount, 0);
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
