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
  'Access-Control-Allow-Headers': 'Content-Type,X-Init-Data',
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
const getBookFor = (env, uid) => env.DB.prepare('SELECT * FROM books WHERE driver_id=?1 OR owner_id=?1 ORDER BY created LIMIT 1').bind(uid).first();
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
  return json({ book: out, items: await itemsOf(env, book.id, out.role) });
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
  const keep = ['kind', 'type', 'cat', 'part', 'amount', 'date', 'time', 'how', 'ref', 'note', 'paidby', 'odo', 'litres'];
  const o = {}; for (const k of keep) if (x[k] !== undefined && x[k] !== '') o[k] = x[k];
  if (!['pay', 'exp', 'earn'].includes(o.kind)) throw new Error('bad kind');
  o.amount = Number(o.amount); if (!(o.amount > 0) || o.amount > 1e7) throw new Error('bad amount');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(o.date || '')) throw new Error('bad date');
  for (const k of ['note', 'ref', 'part', 'how']) if (o[k]) o[k] = String(o[k]).slice(0, 500);
  return o;
}
function payLine(x) {
  const what = x.type === 'sales' ? 'daily sales' : 'other request' + (x.note ? `: ${esc(x.note)}` : '');
  return `💸 The driver sent you <b>${money(x.amount)}</b>\n${what}\n${x.date}${x.time ? ' ' + x.time : ''} · ${esc(x.how || '')}${x.ref ? ' · ref ' + esc(x.ref) : ''}`;
}
const confirmKb = id => ({ inline_keyboard: [[{ text: '✅ Received', callback_data: 'ok:' + id }, { text: '⚠️ Not received', callback_data: 'no:' + id }]] });

async function setStatus(env, book, id, status, viaChat) {
  const row = await env.DB.prepare('SELECT data,status FROM items WHERE id=? AND book_id=?').bind(id, book.id).first();
  if (!row) return null;
  await env.DB.prepare('UPDATE items SET status=?, status_at=? WHERE id=?').bind(status, Date.now(), id).run();
  const x = JSON.parse(row.data);
  if (book.driver_id) await tg(env, 'sendMessage', {
    chat_id: book.driver_id, parse_mode: 'HTML',
    text: status === 'ok' ? `✅ The owner confirmed receiving ${money(x.amount)} (${x.date}).` : `⚠️ The owner says the payment of ${money(x.amount)} (${x.date}${x.ref ? ', ref ' + esc(x.ref) : ''}) was <b>not received</b>. Please check with them.`,
  });
  return x;
}

/* ---------- API ---------- */
async function api(req, env, path) {
  const user = await verifyInitData(req.headers.get('X-Init-Data'), env.BOT_TOKEN);
  if (!user) return err('Not signed in through Telegram', 401);
  const uid = user.id;
  const body = req.method === 'POST' ? await req.json().catch(() => ({})) : {};
  let book = await getBookFor(env, uid);

  if (path === 'me') {
    if (!book) return json({ book: null, items: {} });
    return full(env, book, uid);
  }

  if (path === 'start') { // first use: pick a role and create a new private book (imports anything saved on the phone)
    if (!book) {
      const role = body.role === 'owner' ? 'owner' : 'driver';
      const id = rid(8);
      const settings = JSON.stringify(body.settings || { daily: 200, days: 7 });
      const stmts = [env.DB.prepare(`INSERT INTO books (id,${role}_id,settings,created) VALUES (?,?,?,?)`).bind(id, uid, settings, Date.now())];
      for (const [iid, x] of (role === 'driver' ? Object.entries(body.items || {}) : []).slice(0, 2000)) {
        try { stmts.push(env.DB.prepare('INSERT OR IGNORE INTO items (id,book_id,data,created,updated) VALUES (?,?,?,?,?)').bind(String(iid).slice(0, 40), id, JSON.stringify(cleanItem(x)), Date.now(), Date.now())); } catch {}
      }
      await env.DB.batch(stmts);
      book = await getBook(env, id);
    }
    return full(env, book, uid);
  }

  if (path === 'join') { // joining from inside the app with a code
    if (book) return err('You are already in a CarBook', 409);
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
      if (o.amount !== x.amount || o.kind !== x.kind) return err(`The owner already confirmed this payment, so the amount can't be changed`, 409);
    }
    if (old) await env.DB.prepare('UPDATE items SET data=?, updated=?, status=CASE WHEN status=\'no\' THEN \'pending\' ELSE status END WHERE id=?').bind(JSON.stringify(x), Date.now(), id).run();
    else await env.DB.prepare('INSERT INTO items (id,book_id,data,created,updated) VALUES (?,?,?,?,?)').bind(id, book.id, JSON.stringify(x), Date.now(), Date.now()).run();
    if (!old && x.kind === 'pay' && book.owner_id) {
      await tg(env, 'sendMessage', { chat_id: book.owner_id, parse_mode: 'HTML', text: payLine(x), reply_markup: confirmKb(id) });
    }
    return json({ ok: true, id });
  }

  if (path === 'delete') {
    if (!isDriver) return err('Only the driver can delete entries', 403);
    const row = await env.DB.prepare('SELECT status FROM items WHERE id=? AND book_id=?').bind(body.id, book.id).first();
    if (!row) return json({ ok: true });
    if (row.status === 'ok') return err(`The owner already confirmed this payment, so it can't be deleted`, 409);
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
    const book = await getBookFor(env, q.from.id);
    if (act === 'rs_ok' || act === 'rs_no') {
      if (!book || book.id !== id) { await tg(env, 'answerCallbackQuery', { callback_query_id: q.id, text: 'This request is not for you.' }); return new Response('ok'); }
      const r = await respondReset(env, book, book.driver_id === q.from.id ? 'driver' : 'owner', act === 'rs_ok');
      await tg(env, 'answerCallbackQuery', { callback_query_id: q.id, text: r.error || (act === 'rs_ok' ? 'CarBook has been reset' : 'Reset declined') });
      if (!r.error && q.message) await tg(env, 'editMessageText', { chat_id: q.message.chat.id, message_id: q.message.message_id, text: act === 'rs_ok' ? '🧹 You agreed. All entries were deleted.' : '❌ You declined the reset. Nothing was deleted.' });
      return new Response('ok');
    }
    if (!book || book.owner_id !== q.from.id) { await tg(env, 'answerCallbackQuery', { callback_query_id: q.id, text: 'Only the owner can confirm.' }); return new Response('ok'); }
    const x = await setStatus(env, book, id, act === 'ok' ? 'ok' : 'no');
    await tg(env, 'answerCallbackQuery', { callback_query_id: q.id, text: x ? (act === 'ok' ? 'Marked as received' : 'Driver has been told') : 'Entry not found' });
    if (x && q.message) {
      await tg(env, 'editMessageText', { chat_id: q.message.chat.id, message_id: q.message.message_id, parse_mode: 'HTML', text: payLine(x) + `\n\n${act === 'ok' ? '✅ You confirmed receiving this' : '⚠️ You marked this as not received'}` });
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
  const other = await env.DB.prepare('SELECT id FROM books WHERE (owner_id=?1 OR driver_id=?1)').bind(uid).first();
  if (other) return { error: 'Your Telegram account is already in a different CarBook.' };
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
