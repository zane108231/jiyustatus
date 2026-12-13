const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { encrypt, decrypt } = require('../crypto');
const discord = require('../discord');
const db = require('../db');
const presence = require('../presence');
const hover = require('../hover');
const events = require('../events');

const BASE_URL = process.env.BASE_URL || 'http://localhost:3000';
const BUILD = process.env.BUILD || 'clone1';
const STATE_COOKIE = 'st';
const SESSION_COOKIE = 'sid';
const SESSION_TTL = 30 * 24 * 3600 * 1000;

const PN = { type: 0, name: '', details: '', state: '', timer: true, tmode: 'elapsed', tlen: 0, at: 0, since: 0, start: 0, end: 0, large_image: '', large_text: '', small_image: '', small_text: '', buttons: [], platform: '', url: '' };
const SCHED_DEFAULT = { on: false, days: [0, 1, 2, 3, 4], from: 540, to: 1020, live: false, status: null };

function sessionUser(req) {
  const sid = req.cookies[SESSION_COOKIE];
  if (!sid) return null;
  const row = db.db.prepare('SELECT discord_id FROM sessions WHERE id = ? AND expires_at > unixepoch()').get(sid);
  if (!row) return null;
  return db.getByDiscordId.get(row.discord_id) || null;
}

function requireUser(req, res, next) {
  const u = sessionUser(req);
  if (!u) return res.status(401).json({ in: false, error: 'not_authenticated' });
  req.user = u;
  next();
}

function requireStaff(req, res, next) {
  const u = sessionUser(req);
  if (!u) return res.status(401).json({ in: false, error: 'not_authenticated' });
  if (!u.role || (u.role !== 'owner' && u.role !== 'mod')) return res.status(403).json({ error: 'forbidden' });
  req.user = u;
  next();
}

function j(col, fallback) {
  try { const v = JSON.parse(col); return v == null ? fallback : v; } catch { return fallback; }
}
const settings = u => j(u.settings, {});
function statusOf(u) {
  let st = j(u.status, null);
  if (!st) {
    // migrate legacy {card, discord, follow} blob
    const old = j(u.card, {});
    st = old.card || old.discord || old;
    if (st && typeof st === 'object' && Object.keys(st).length) {
      const merged = { ...PN, ...st };
      db.db.prepare('UPDATE users SET status=@s WHERE discord_id=@id').run({ s: JSON.stringify(merged), id: u.discord_id });
      u.status = JSON.stringify(merged);
      return merged;
    }
    return { ...PN };
  }
  return { ...PN, ...st };
}
function prefsOf(u) {
  const p = j(u.prefs, null);
  if (p) return p;
  const old = j(u.card, {});
  return { follow: old.follow !== false };
}
const schedOf = u => {
  const s = j(u.sched, null) || {};
  const merged = { ...SCHED_DEFAULT, ...s };
  merged.live = presence.schedLive(merged);
  return merged;
};
function histOf(u) {
  const h = j(u.hist, { undo: [], redo: [] });
  return { undo: (h.undo || []).length, redo: (h.redo || []).length };
}

async function guildJson() {
  let app_icon = null;
  try {
    const app = await discord.getApp();
    app_icon = discord.appIconUrl(app);
  } catch {}
  return {
    name: 'jiyu status',
    description: 'custom discord status',
    icon: null,
    banner: null,
    members: 0,
    online: 0,
    invite: '',
    credits: {},
    app_icon,
    users: 0,
  };
}

function meJson(u) {
  if (!u) return { in: false, ready: true, build: BUILD, rev: true };
  const st = settings(u);
  let dbg = null;
  try { dbg = JSON.parse((db.getKv.get('dbg_' + u.discord_id) || {}).v || 'null'); } catch {}
  return {
    in: true,
    dbg,
    ready: true,
    build: BUILD,
    rev: true,
    tpl: true,
    lab: st.lab !== false,
    admin: !!st.admin,
    role: u.role || 'owner',
    id: u.discord_id,
    name: u.global_name || u.username,
    username: u.username,
    avatar: u.avatar,
    banner: null,
    accent: null,
    decoration: null,
    tag: null,
    plate: null,
    presence: { found: true, status: 'online', custom: null, badges: [], mobile: false, activities: [] },
    status: statusOf(u),
    hover: { locked: !hover.unlockedCached(u.discord_id), text: hover.LOCKED, unlocked: hover.unlockedCached(u.discord_id), invite: hover.INVITE },
    sched: schedOf(u),
    slots: st.slots || [],
    cards: st.cards || [],
    cycle: st.cycle || null,
    extras: u.extras !== 0,
    prefs: prefsOf(u),
    hist: histOf(u),
    sv: u.sv || 0,
    on: !!u.active,
    conn: null,
    warming: null,
    notice: null,
    maint: false,
    blocked: false,
    expired: false,
    rules: !!st.rules_ok,
    bump: 0,
    auto: null,
    dm: !!st.dm_me,
    appeal: null,
    appealDm: !!st.appeal_dm,
    permanent: null,
  };
}

function saveSettings(u, patch) {
  const st = settings(u);
  db.db.prepare('UPDATE users SET settings=@s, updated_at=unixepoch() WHERE discord_id=@id')
    .run({ s: JSON.stringify({ ...st, ...patch }), id: u.discord_id });
}

function cleanStatus(body) {
  const s = { ...PN };
  for (const k of ['type', 'name', 'details', 'state', 'timer', 'tmode', 'tlen', 'at', 'since', 'start', 'end', 'large_image', 'large_text', 'small_image', 'small_text', 'platform', 'url', 'tz']) {
    if (body[k] !== undefined) s[k] = body[k];
  }
  s.name = String(s.name || '').slice(0, 128);
  s.details = String(s.details || '').slice(0, 128);
  s.state = String(s.state || '').slice(0, 128);
  s.type = [0, 1, 2, 3, 5].includes(s.type) ? s.type : 0;
  if (s.type === 1) {
    if (!s.name.trim()) s.name = 'Twitch';
    if (!String(s.url || '').trim()) s.url = 'https://twitch.tv/twitch';
  }
  s.buttons = (Array.isArray(body.buttons) ? body.buttons : [])
    .filter(b => b && String(b.label || '').trim() && String(b.url || '').trim())
    .slice(0, 2)
    .map(b => ({ label: String(b.label).slice(0, 32), url: String(b.url).slice(0, 512) }));
  if (typeof s.timer !== 'boolean') s.timer = !!s.timer;
  return s;
}

function pushHist(u, prevStatus) {
  const h = j(u.hist, { undo: [], redo: [] });
  h.undo = [...(h.undo || []), prevStatus].slice(-20);
  h.redo = [];
  db.db.prepare('UPDATE users SET hist=@h, sv=sv+1, updated_at=unixepoch() WHERE discord_id=@id')
    .run({ h: JSON.stringify(h), id: u.discord_id });
}

async function afterStatusChange(u) {
  const fresh = db.getByDiscordId.get(u.discord_id);
  if (fresh && fresh.active) {
    const r = await presence.push(fresh);
    const wait = r.retryAfter ? Math.ceil(r.retryAfter / 1000) : 0;
    return { live: r.ok, wait };
  }
  return { live: false, wait: 0 };
}

// ---------- public ----------

router.get('/me', async (req, res) => {
  const u = sessionUser(req);
  if (u) await hover.canUnlock(u.discord_id).catch(() => {});
  res.json(meJson(u));
});

router.get('/guild', async (req, res) => {
  res.json(await guildJson());
});

router.get('/status/live', (req, res) => {
  const days = [];
  const today = new Date();
  for (let i = 89; i >= 0; i--) {
    const d = new Date(today.getTime() - i * 86400e3);
    days.push({ day: d.toISOString().slice(0, 10), up: 100 });
  }
  res.json({
    state: 'ok',
    eta: 0,
    conn: { total: 0, connected: 0, queue: 0, trouble: 0 },
    site: { since: Math.floor(Date.now() / 1000) - 86400, build: BUILD },
    history: { site: days, conn: days },
    back: false,
  });
});

router.get('/notice', (req, res) => {
  res.json({});
});
router.post('/notice/ack', (req, res) => res.json({ ok: true }));

router.post('/rules/ok', requireUser, (req, res) => {
  saveSettings(req.user, { rules_ok: true });
  res.json({ ok: true });
});

router.post('/device', (req, res) => {
  res.json({ ok: true });
});

router.post('/bug', (req, res) => {
  try {
    const b = req.body || {};
    db.db.prepare('INSERT INTO reports (kind, ref_id, uid, why, images) VALUES (?,?,?,?,?)')
      .run('bug', null, sessionUser(req)?.discord_id || null, String(b.message || '').slice(0, 2000), JSON.stringify({ stack: b.stack, page: b.page }));
  } catch {}
  res.json({ ok: true });
});

router.post('/report', (req, res) => {
  const b = req.body || {};
  if (!b.id || !String(b.why || '').trim()) return res.json({ ok: false, error: 'missing' });
  db.db.prepare('INSERT INTO reports (kind, ref_id, uid, why, images) VALUES (?,?,?,?,?)')
    .run('status', String(b.id), sessionUser(req)?.discord_id || null, String(b.why).slice(0, 2000), JSON.stringify(b.images || []));
  res.json({ ok: true });
});

router.post('/appeal-dm', requireUser, (req, res) => {
  saveSettings(req.user, { appeal_dm: !!(req.body || {}).on });
  res.json({ ok: true });
});
router.post('/dm-me', requireUser, (req, res) => {
  saveSettings(req.user, { dm_me: !!(req.body || {}).on });
  res.json({ ok: true });
});

// ---------- auth ----------

router.get('/login', (req, res) => {
  const state = crypto.randomBytes(16).toString('hex');
  res.cookie(STATE_COOKIE, state, { httpOnly: true, sameSite: 'lax', maxAge: 10 * 60 * 1000, secure: BASE_URL.startsWith('https') });
  res.redirect(discord.authorizeUrl(`${BASE_URL}/callback`, state));
});

router.get('/callback', async (req, res) => {
  const { code, state, error } = req.query;
  if (error) {
    const map = { access_denied: 'cancelled' };
    return res.redirect('/?error=' + encodeURIComponent(map[error] || 'failed'));
  }
  if (!code || !state || state !== req.cookies[STATE_COOKIE]) {
    return res.redirect('/?error=expired');
  }
  try {
    const redirectUri = `${BASE_URL}/callback`;
    const tok = await discord.exchangeCode(code, redirectUri);
    const me = await discord.getUser(tok.access_token);
    const avatar = me.avatar
      ? `https://cdn.discordapp.com/avatars/${me.id}/${me.avatar}.png?size=256`
      : `https://cdn.discordapp.com/embed/avatars/${Number(BigInt(me.id) >> 22n) % 6}.png`;
    db.upsert.run({
      discord_id: me.id,
      username: me.username,
      global_name: me.global_name || me.username,
      avatar,
      access_token: encrypt(tok.access_token),
      refresh_token: tok.refresh_token ? encrypt(tok.refresh_token) : null,
      expires_at: tok.expires_in ? Math.floor(Date.now() / 1000) + tok.expires_in : null,
      scope: tok.scope || '',
    });
    db.promoteFirst.run();
    const sid = crypto.randomBytes(32).toString('hex');
    db.db.prepare('INSERT INTO sessions (id, discord_id, expires_at) VALUES (?, ?, unixepoch() + ?)')
      .run(sid, me.id, Math.floor(SESSION_TTL / 1000));
    res.cookie(SESSION_COOKIE, sid, { httpOnly: true, sameSite: 'lax', maxAge: SESSION_TTL, secure: BASE_URL.startsWith('https') });
    res.clearCookie(STATE_COOKIE);
    events.emit(`🔑 **${me.global_name || me.username}** (${me.id}) logged in`).catch(() => {});
    res.redirect('/');
  } catch (e) {
    console.error('callback error:', e.message);
    res.redirect('/?error=failed');
  }
});

router.post('/logout', (req, res) => {
  const sid = req.cookies[SESSION_COOKIE];
  if (sid) db.db.prepare('DELETE FROM sessions WHERE id = ?').run(sid);
  res.clearCookie(SESSION_COOKIE);
  res.json({ ok: true });
});

router.post('/logout-all', requireUser, (req, res) => {
  db.db.prepare('DELETE FROM sessions WHERE discord_id = ?').run(req.user.discord_id);
  res.clearCookie(SESSION_COOKIE);
  res.json({ ok: true });
});

router.post('/delete', requireUser, async (req, res) => {
  const u = req.user;
  await presence.stop(u.discord_id).catch(() => {});
  db.remove.run(u.discord_id);
  db.db.prepare('DELETE FROM sessions WHERE discord_id = ?').run(u.discord_id);
  res.clearCookie(SESSION_COOKIE);
  res.json({ ok: true });
});

// ---------- editor ----------

router.post('/save', requireUser, async (req, res) => {
  const u = req.user;
  const s = cleanStatus(req.body || {});
  if (!s.name.trim()) return res.json({ ok: false, error: 'ed.miss.title' });
  if (!(await hover.canUnlock(u.discord_id).catch(() => false))) { s.large_text = hover.LOCKED; s.small_text = hover.LOCKED; }
  const prev = statusOf(u);
  db.db.prepare('UPDATE users SET status=@s, updated_at=unixepoch() WHERE discord_id=@id')
    .run({ s: JSON.stringify(s), id: u.discord_id });
  pushHist(db.getByDiscordId.get(u.discord_id), prev);
  events.emit(`💾 **${u.global_name || u.username}** saved a status`).catch(() => {});
  const { live, wait } = await afterStatusChange(db.getByDiscordId.get(u.discord_id));
  const fresh = db.getByDiscordId.get(u.discord_id);
  res.json({ ok: true, status: s, sv: fresh.sv, hist: histOf(fresh), live, wait });
});

router.post('/on', requireUser, async (req, res) => {
  const r = await presence.start(req.user.discord_id);
  if (!r.ok) return res.json({ ok: false, error: r.error });
  events.emit(`🟢 **${req.user.global_name || req.user.username}** turned status ON`).catch(() => {});
  res.json({ ok: true });
});

router.post('/off', requireUser, async (req, res) => {
  await presence.stop(req.user.discord_id);
  events.emit(`⚪ **${req.user.global_name || req.user.username}** turned status OFF`).catch(() => {});
  res.json({ ok: true });
});

router.post('/prefs', requireUser, (req, res) => {
  const cur = prefsOf(req.user);
  const next = { ...cur, ...(req.body || {}) };
  db.db.prepare('UPDATE users SET prefs=@p, updated_at=unixepoch() WHERE discord_id=@id')
    .run({ p: JSON.stringify(next), id: req.user.discord_id });
  res.json({ ok: true, prefs: next });
});

router.post('/schedule', requireUser, async (req, res) => {
  const u = req.user;
  const b = req.body || {};
  const when = b.when || b;
  const sched = {
    on: !!when.on,
    days: Array.isArray(when.days) ? when.days : SCHED_DEFAULT.days,
    from: when.from == null ? SCHED_DEFAULT.from : when.from,
    to: when.to == null ? SCHED_DEFAULT.to : when.to,
    tz: when.tz != null ? when.tz : b.tz,
    status: b.status ? cleanStatus(b.status) : null,
    live: false,
  };
  if (sched.status && !(await hover.canUnlock(u.discord_id).catch(() => false))) { sched.status.large_text = hover.LOCKED; sched.status.small_text = hover.LOCKED; }
  sched.live = presence.schedLive(sched);
  db.db.prepare('UPDATE users SET sched=@s, updated_at=unixepoch() WHERE discord_id=@id')
    .run({ s: JSON.stringify(sched), id: u.discord_id });
  const fresh = db.getByDiscordId.get(u.discord_id);
  let live = false, wait = 0;
  if (fresh.active) { const r = await presence.push(fresh); live = r.ok; wait = r.retryAfter ? Math.ceil(r.retryAfter / 1000) : 0; }
  res.json({ ok: true, schedule: schedOf(fresh), status: sched.status, live, wait });
});

router.post('/undo', requireUser, async (req, res) => {
  const u = req.user;
  const h = j(u.hist, { undo: [], redo: [] });
  const doUndo = (req.body || {}).do !== 'redo';
  const from = doUndo ? 'undo' : 'redo';
  const to = doUndo ? 'redo' : 'undo';
  if (!(h[from] || []).length) return res.json({ ok: false, error: 'nothing' });
  const st = h[from].pop();
  h[to] = [...(h[to] || []), statusOf(u)];
  db.db.prepare('UPDATE users SET hist=@h, status=@st, sv=sv+1, updated_at=unixepoch() WHERE discord_id=@id')
    .run({ h: JSON.stringify(h), st: JSON.stringify(st), id: u.discord_id });
  const fresh = db.getByDiscordId.get(u.discord_id);
  const { live, wait } = await afterStatusChange(fresh);
  res.json({ ok: true, sv: fresh.sv, status: st, hist: histOf(fresh), live, wait });
});

// lab/staff extras stored in settings
router.post('/cards', requireUser, (req, res) => {
  const u = req.user;
  const st = settings(u);
  const cards = st.cards || [];
  const b = req.body || {};
  if (b.do === 'delete' && b.id != null) st.cards = cards.filter(c => c.id !== b.id);
  else if (b.do === 'save' || b.status) {
    const card = { ...(b.card || {}), status: cleanStatus(b.status || {}), id: b.card && b.card.id || 'c' + Date.now().toString(36) };
    const i = cards.findIndex(c => c.id === card.id);
    if (i >= 0) cards[i] = card; else cards.push(card);
    st.cards = cards;
  }
  saveSettings(u, { cards: st.cards });
  res.json({ ok: true, cards: st.cards || [] });
});

router.post('/slots', requireUser, (req, res) => {
  const u = req.user;
  const st = settings(u);
  const slots = st.slots || [];
  const b = req.body || {};
  if (b.do === 'clear') st.slots = slots.map(s => s.n === b.n ? { n: s.n } : s);
  else if (b.do === 'save') { const i = slots.findIndex(s => s.n === b.n); const v = { n: b.n, status: cleanStatus(b.status || {}) }; if (i >= 0) slots[i] = v; else slots.push(v); st.slots = slots; }
  else if (b.do === 'use') { /* preview only client-side */ }
  saveSettings(u, { slots: st.slots });
  res.json({ ok: true, slots: st.slots || [] });
});

router.post('/slotsched', requireUser, (req, res) => {
  const u = req.user;
  const st = settings(u);
  st.slotsched = { ...(req.body || {}), tz: (req.body || {}).tz };
  saveSettings(u, { slotsched: st.slotsched });
  res.json({ ok: true, slotsched: st.slotsched });
});

router.post('/cycle', requireUser, (req, res) => {
  const u = req.user;
  const st = settings(u);
  const cyc = { ...(req.body || {}) };
  saveSettings(u, { cycle: cyc });
  res.json({ ok: true, cycle: cyc });
});

router.post('/share', requireUser, (req, res) => {
  const on = !!(req.body || {}).on;
  saveSettings(req.user, { share_on: on });
  res.json({ ok: true, on });
});

// ---------- templates ----------

const tid = () => crypto.randomBytes(6).toString('hex');
const tplRow = r => r && ({
  id: r.id, name: r.name, desc: r.desc || '', tags: j(r.tags, []),
  status: j(r.status, {}), uses: r.uses, fav: !!r.fav, private: !!r.private,
  state: r.state, by: r.author_name, avatar: r.author_avatar,
  mine: r.author_id != null, canPrivate: true,
  reports: r.reports, down: !!r.down, downWhy: r.down_why || null,
  at: r.created_at,
});

router.get('/templates', (req, res) => {
  const q = req.query;
  const sort = q.sort || 'popular';
  const page = Math.max(1, parseInt(q.page) || 1);
  const per = 24;
  const me = sessionUser(req);
  const uid = me ? me.discord_id : null;
  const favs = uid ? db.db.prepare('SELECT tid FROM template_favs WHERE uid = ?').all(uid).map(r => r.tid) : [];
  let rows, total;
  const where = [];
  const args = [];
  if (sort === 'mine') { where.push('author_id = ?'); args.push(uid || ''); }
  else if (sort === 'favs') { where.push('id IN (' + (favs.length ? favs.map(() => '?').join(',') : "''") + ')'); args.push(...favs); }
  else { where.push("state = 'approved' AND private = 0"); }
  if (!me && (sort === 'mine' || sort === 'favs')) {
    return res.json({ templates: [], page: 1, pages: 1, total: 0, favs: 0, mine: 0, cap: 500, waiting: 0, wait: 0 });
  }
  const needle = (q.q || '').trim().toLowerCase();
  if (needle) { where.push('(lower(name) LIKE ? OR lower(desc) LIKE ? OR lower(tags) LIKE ?)'); const like = `%${needle}%`; args.push(like, like, like); }
  if (q.tag) { where.push('tags LIKE ?'); args.push(`%"${q.tag}"%`); }
  const w = where.length ? 'WHERE ' + where.join(' AND ') : '';
  const order = sort === 'new' ? 'created_at DESC' : sort === 'old' ? 'created_at ASC' : sort === 'az' ? 'name COLLATE NOCASE ASC' : 'uses DESC, created_at DESC';
  total = db.db.prepare(`SELECT COUNT(*) c FROM templates ${w}`).get(...args).c;
  rows = db.db.prepare(`SELECT * FROM templates ${w} ORDER BY ${order} LIMIT ? OFFSET ?`).all(...args, per, (page - 1) * per);
  const cap = 500;
  const mineCount = uid ? db.db.prepare('SELECT COUNT(*) c FROM templates WHERE author_id = ?').get(uid).c : 0;
  res.json({
    templates: rows.map(r => ({ ...tplRow(r), fav: favs.includes(r.id), mine: uid ? r.author_id === uid : false })),
    page, pages: Math.max(1, Math.ceil(total / per)), total,
    favs: favs.length, mine: mineCount, cap,
    waiting: db.db.prepare("SELECT COUNT(*) c FROM templates WHERE state='pending'").get().c,
    wait: 0,
  });
});

router.get('/template', (req, res) => {
  const r = db.db.prepare('SELECT * FROM templates WHERE id = ?').get(req.query.id || '');
  if (!r) return res.json({ error: 'not found' });
  const u = sessionUser(req);
  if (r.private && (!u || r.author_id !== u.discord_id)) return res.json({ error: 'private' });
  if (r.state !== 'approved' && r.state !== 'pending' && (!u || r.author_id !== u.discord_id)) return res.json({ error: 'not found' });
  let fav = false;
  if (u) fav = !!db.db.prepare('SELECT 1 FROM template_favs WHERE tid=? AND uid=?').get(r.id, u.discord_id);
  res.json({ ...tplRow(r), fav, mine: u ? r.author_id === u.discord_id : false, canPrivate: true });
});

router.post('/template/use', requireUser, (req, res) => {
  const r = db.db.prepare('SELECT * FROM templates WHERE id = ?').get((req.body || {}).id || '');
  if (!r || r.state === 'draft' || r.state === 'rejected') return res.json({ ok: false, error: 'unavailable' });
  db.db.prepare('UPDATE templates SET uses=uses+1 WHERE id=?').run(r.id);
  res.json({ ok: true, status: j(r.status, {}) });
});

router.post('/templates', requireUser, (req, res) => {
  const b = req.body || {};
  const me = req.user;
  // template moderation actions (templateDo)
  if (b.do && ['fav', 'private', 'submit', 'report', 'tags', 'notify'].includes(b.do)) {
    const r = db.db.prepare('SELECT * FROM templates WHERE id=?').get(b.id || '');
    if (!r) return res.json({ ok: false, error: 'not found' });
    const own = r.author_id === me.discord_id;
    if (b.do === 'fav') {
      const has = db.db.prepare('SELECT 1 FROM template_favs WHERE tid=? AND uid=?').get(r.id, me.discord_id);
      if (has) db.db.prepare('DELETE FROM template_favs WHERE tid=? AND uid=?').run(r.id, me.discord_id);
      else db.db.prepare('INSERT OR IGNORE INTO template_favs (tid,uid) VALUES (?,?)').run(r.id, me.discord_id);
      return res.json({ ok: true, fav: !has });
    }
    if (b.do === 'private') {
      if (!own) return res.json({ ok: false, error: 'forbidden' });
      db.db.prepare('UPDATE templates SET private=? WHERE id=?').run(b.on ? 1 : 0, r.id);
      return res.json({ ok: true });
    }
    if (b.do === 'submit') {
      if (!own) return res.json({ ok: false, error: 'forbidden' });
      db.db.prepare("UPDATE templates SET state='pending' WHERE id=?").run(r.id);
      return res.json({ ok: true });
    }
    if (b.do === 'report') {
      db.db.prepare('UPDATE templates SET reports=reports+1 WHERE id=?').run(r.id);
      return res.json({ ok: true });
    }
    if (b.do === 'tags') {
      if (!own) return res.json({ ok: false, error: 'forbidden' });
      db.db.prepare('UPDATE templates SET tags=? WHERE id=?').run(JSON.stringify(b.tags || []), r.id);
      return res.json({ ok: true, tags: b.tags || [] });
    }
    return res.json({ ok: true }); // notify
  }
  if (b.do === 'delete') {
    const r = db.db.prepare('SELECT * FROM templates WHERE id=?').get(b.id);
    if (!r || r.author_id !== me.discord_id) return res.json({ ok: false, error: 'forbidden' });
    db.db.prepare('DELETE FROM templates WHERE id=?').run(b.id);
    return res.json({ ok: true });
  }
  if (b.do === 'copy') {
    const orig = db.db.prepare('SELECT * FROM templates WHERE id=?').get(b.id);
    if (!orig) return res.json({ ok: false, error: 'not found' });
    const id = tid();
    db.db.prepare(`INSERT INTO templates (id,name,status,desc,tags,private,state,author_id,author_name,author_avatar)
      VALUES (?,?,?,?,?,0,'draft',?,?,?,?,?)`)
      .run(id, orig.name, orig.status, orig.desc, orig.tags, me.discord_id, me.global_name || me.username, me.avatar);
    return res.json({ ok: true, id });
  }
  // make
  const name = String(b.name || '').trim().slice(0, 80);
  if (!name) return res.json({ ok: false, error: 'name' });
  const status = cleanStatus(b.status || {});
  const id = tid();
  const state = b.draft ? 'draft' : 'pending';
  db.db.prepare(`INSERT INTO templates (id,name,status,desc,tags,private,state,author_id,author_name,author_avatar)
    VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .run(id, name, JSON.stringify(status), String(b.desc || '').slice(0, 500), JSON.stringify(b.tags || []), 0, state, me.discord_id, me.global_name || me.username, me.avatar);
  res.json({ ok: true, id, state });
});

// lab endpoints — backed by real template data; collections persist in kv
const PUB = "state='approved' AND private=0";
const COL_KEY = 'lab_collections';
const getCols = () => { try { return JSON.parse((db.getKv.get(COL_KEY) || {}).v || '[]'); } catch { return []; } };
const setCols = v => db.setKv.run(COL_KEY, JSON.stringify(v));
const colJson = c => {
  const tids = c.tids || [];
  const covers = tids.map(id => db.db.prepare('SELECT status FROM templates WHERE id=?').get(id))
    .map(r => r && j(r.status, {}).large_image).filter(Boolean).slice(0, 4);
  return { id: c.id, name: c.name, desc: c.desc || '', covers, count: tids.length, by: c.by, byName: c.byName, mine: false };
};

router.get('/lab/home', requireStaff, (req, res) => {
  const me = req.user;
  const trending = db.db.prepare(`SELECT * FROM templates WHERE ${PUB} ORDER BY uses DESC LIMIT 12`).all()
    .map(r => ({ ...tplRow(r), week: 0 }));
  const fresh = db.db.prepare(`SELECT * FROM templates WHERE ${PUB} ORDER BY created_at DESC LIMIT 12`).all()
    .map(r => tplRow(r));
  const cols = getCols().map(colJson).map(c => ({ ...c, mine: c.by === me.discord_id }));
  const leaders = db.db.prepare(`SELECT author_name n, author_avatar a, SUM(uses) u FROM templates
    WHERE ${PUB} AND author_name IS NOT NULL AND author_name != '' GROUP BY author_name ORDER BY u DESC LIMIT 10`).all()
    .map((r, i) => ({ id: r.n, rank: i + 1, name: r.n, avatar: r.a, uses: r.u }));
  res.json({ trending, fresh, collections: cols, leaders });
});

router.get('/lab/creator', requireStaff, (req, res) => {
  const id = String(req.query.id || '');
  const rows = db.db.prepare(`SELECT * FROM templates WHERE ${PUB} AND (author_name = ? OR author_id = ?) ORDER BY uses DESC`).all(id, id);
  if (!rows.length) return res.json({ error: 'not found' });
  const uses = rows.reduce((s, r) => s + (r.uses || 0), 0);
  const rank = db.db.prepare(`SELECT COUNT(*) c FROM (SELECT author_name, SUM(uses) u FROM templates
    WHERE ${PUB} AND author_name != '' GROUP BY author_name HAVING u > ?)`).get(uses).c + 1;
  const cols = getCols().filter(c => c.by === id || c.byName === id).map(colJson)
    .map(c => ({ ...c, mine: c.by === req.user.discord_id }));
  res.json({
    creator: {
      name: rows[0].author_name || id, avatar: rows[0].author_avatar || '',
      rank, uses, count: rows.length,
      templates: rows.map(r => tplRow(r)), collections: cols,
    },
  });
});

router.get('/lab/collection', requireStaff, (req, res) => {
  const c = getCols().find(x => x.id === String(req.query.id || ''));
  if (!c) return res.json({ error: 'not found' });
  const tids = c.tids || [];
  const templates = tids.map(id => db.db.prepare('SELECT * FROM templates WHERE id=?').get(id)).filter(Boolean).map(r => tplRow(r));
  res.json({ collection: { ...colJson(c), mine: c.by === req.user.discord_id }, templates });
});

router.post('/lab/collections', requireStaff, (req, res) => {
  const b = req.body || {};
  const cols = getCols();
  const i = cols.findIndex(c => c.id === b.id);
  if (b.do === 'create') {
    const c = { id: tid(), name: String(b.name || '').slice(0, 60), desc: String(b.desc || '').slice(0, 300), by: req.user.discord_id, byName: req.user.global_name || req.user.username, tids: [] };
    cols.push(c); setCols(cols);
    return res.json({ ok: true, id: c.id });
  }
  if (i < 0) return res.json({ ok: false, error: 'not found' });
  if (b.do === 'edit') { cols[i].name = String(b.name || cols[i].name).slice(0, 60); cols[i].desc = String(b.desc || '').slice(0, 300); }
  else if (b.do === 'delete') cols.splice(i, 1);
  else if (b.do === 'add' || b.do === 'remove') {
    const t = cols[i].tids || (cols[i].tids = []);
    const at = t.indexOf(b.tid);
    if (b.do === 'add' && at < 0) t.push(b.tid);
    if (b.do === 'remove' && at >= 0) t.splice(at, 1);
  }
  setCols(cols);
  res.json({ ok: true, id: b.id });
});

router.get('/lab/stats', requireStaff, (req, res) => res.json({
  days: [], count: 0, total: 0, week: 0, before: 0, templates: [],
  end: new Date().toISOString().slice(0, 10),
}));
router.get('/lab/incidents', requireStaff, (req, res) => res.json({ rows: [] }));
router.post('/lab/wipe', requireStaff, (req, res) => res.json({ ok: false, error: 'forbidden' }));
router.get('/admin', requireStaff, (req, res) => res.json({ counts: {} }));
router.use(['/admin', '/lab'], requireStaff, (req, res) => {
  if (req.method === 'GET') return res.json({});
  res.json({ ok: true });
});

// ---------- reviews ----------

const revRow = (r, me) => ({
  id: r.id, stars: r.stars, text: r.text, anon: !!r.anon, at: r.created_at,
  edited: !!r.edited_at, vote: me ? (db.db.prepare('SELECT v FROM review_votes WHERE rid=? AND uid=?').get(r.id, me.discord_id)?.v || 0) : 0,
  who: r.anon && !(me && r.uid === me.discord_id) ? null : { id: r.uid, name: r.name, avatar: r.avatar },
  mine: me ? r.uid === me.discord_id : false,
  hearts: r.hearts, reply: r.reply || null, down: r.state === 'down', flagged: r.state === 'flagged',
  nocount: r.state === 'nocount', held: r.state === 'held', reports: null, canCount: true,
});

router.get('/reviews', (req, res) => {
  const q = req.query;
  const sort = q.sort || 'new';
  const page = Math.max(1, parseInt(q.page) || 1);
  const per = 10;
  const view = q.view || 'all';
  const me = sessionUser(req);
  if (view === 'reporters') {
    const rows = db.db.prepare(`SELECT uid, COUNT(*) total, SUM(CASE WHEN state='down' THEN 1 ELSE 0 END) false,
      SUM(CASE WHEN state='flagged' THEN 1 ELSE 0 END) right FROM reports WHERE kind='review' GROUP BY uid ORDER BY total DESC LIMIT 100`).all();
    return res.json({ reporters: rows });
  }
  const states = view === 'flagged' ? "('flagged')" : view === 'removed' ? "('down')" : "('ok','nocount','held')";
  const order = sort === 'top' ? 'hearts DESC, created_at DESC' : sort === 'low' ? 'stars ASC, created_at DESC' : 'created_at DESC';
  const where = `WHERE state IN ${states}` + (q.stars ? ` AND stars = ${parseInt(q.stars) || 5}` : '');
  const total = db.db.prepare(`SELECT COUNT(*) c FROM reviews ${where}`).get().c;
  const rows = db.db.prepare(`SELECT * FROM reviews ${where} ORDER BY ${order} LIMIT ? OFFSET ?`).all(per, (page - 1) * per);
  const counts = db.db.prepare('SELECT stars, COUNT(*) c FROM reviews GROUP BY stars').all();
  const stars = [0, 0, 0, 0, 0];
  for (const r of counts) if (r.stars >= 1 && r.stars <= 5) stars[r.stars - 1] = r.c;
  const openRow = db.getKv.get('reviews_open');
  res.json({
    reviews: rows.map(r => revRow(r, me)),
    page, pages: Math.max(1, Math.ceil(total / per)), total,
    count: total, stars, open: openRow ? openRow.v === '1' : true,
    mine: me ? !!db.db.prepare('SELECT 1 FROM reviews WHERE uid=?').get(me.discord_id) : null,
    owner: !!(me && me.role === 'owner'),
  });
});

router.post('/review', requireUser, (req, res) => {
  const b = req.body || {};
  const stars = parseInt(b.stars) || 0;
  const text = String(b.text || '').trim();
  if (stars < 1 || stars > 5) return res.json({ ok: false, error: 'stars' });
  if (text.length < 3) return res.json({ ok: false, error: 'short' });
  const me = req.user;
  const existing = db.db.prepare('SELECT * FROM reviews WHERE uid=?').get(me.discord_id);
  if (existing) return res.json({ ok: false, error: 'exists' });
  const id = 'r' + crypto.randomBytes(5).toString('hex');
  db.db.prepare('INSERT INTO reviews (id,uid,name,avatar,stars,text,anon) VALUES (?,?,?,?,?,?,?)')
    .run(id, me.discord_id, me.global_name || me.username, me.avatar, stars, text.slice(0, 2000), b.anon ? 1 : 0);
  const r = db.db.prepare('SELECT * FROM reviews WHERE id=?').get(id);
  res.json({ ok: true, review: revRow(r, me) });
});

router.post('/review/vote', requireUser, (req, res) => {
  const b = req.body || {};
  const r = db.db.prepare('SELECT * FROM reviews WHERE id=?').get(b.id);
  if (!r) return res.json({ ok: false, error: 'not found' });
  const v = parseInt(b.v) || 0;
  if (v === 0) db.db.prepare('DELETE FROM review_votes WHERE rid=? AND uid=?').run(r.id, req.user.discord_id);
  else db.db.prepare('INSERT INTO review_votes (rid,uid,v) VALUES (?,?,?) ON CONFLICT(rid,uid) DO UPDATE SET v=excluded.v').run(r.id, req.user.discord_id, v);
  res.json({ ok: true, review: revRow(r, req.user) });
});

router.post('/review/report', requireUser, (req, res) => {
  const b = req.body || {};
  db.db.prepare("INSERT INTO reports (kind,ref_id,uid,why) VALUES ('review',?,?,?)")
    .run(b.id, req.user.discord_id, String(b.why || '').slice(0, 500));
  res.json({ ok: true });
});

router.post('/review/delete', requireUser, (req, res) => {
  const b = req.body || {};
  const r = db.db.prepare('SELECT * FROM reviews WHERE id=?').get(b.id);
  if (!r) return res.json({ ok: false, error: 'not found' });
  if (r.uid !== req.user.discord_id && req.user.role !== 'owner') return res.json({ ok: false, error: 'forbidden' });
  db.db.prepare('DELETE FROM reviews WHERE id=?').run(r.id);
  res.json({ ok: true });
});

router.post('/review/mod', requireStaff, (req, res) => {
  const b = req.body || {};
  const r = db.db.prepare('SELECT * FROM reviews WHERE id=?').get(b.id);
  if (!r) return res.json({ ok: false, error: 'not found' });
  const doo = b.do;
  if (doo === 'remove' || doo === 'delete') db.db.prepare('DELETE FROM reviews WHERE id=?').run(r.id);
  else if (doo === 'dismiss' || doo === 'restore') db.db.prepare("UPDATE reviews SET state='ok' WHERE id=?").run(r.id);
  else if (doo === 'down') db.db.prepare("UPDATE reviews SET state='down' WHERE id=?").run(r.id);
  else if (doo === 'reply') db.db.prepare('UPDATE reviews SET reply=? WHERE id=?').run(String(b.text || '').slice(0, 1000), r.id);
  const nr = db.db.prepare('SELECT * FROM reviews WHERE id=?').get(r.id);
  res.json({ ok: true, review: nr ? revRow(nr, req.user) : null });
});

router.post('/review/open', requireStaff, (req, res) => {
  db.setKv.run('reviews_open', (req.body || {}).on ? '1' : '0');
  res.json({ ok: true, open: !!(req.body || {}).on });
});

router.post('/review/noreport', requireStaff, (req, res) => {
  res.json({ ok: true, reporters: [] });
});

// ---------- misc ----------

router.post('/app', (req, res) => {
  res.json({ ok: true });
});

router.post('/status/alert', requireUser, (req, res) => {
  res.json({ ok: true, alert: false, member: false });
});

// ---------- upload ----------

const parseImageUpload = express.raw({ type: () => true, limit: '8mb' });
router.post('/upload', requireUser, (req, res, next) => parseImageUpload(req, res, err => {
  if (err && err.type === 'entity.too.large') return res.status(413).json({ error: 'too_large' });
  if (err) return next(err);
  next();
}), (req, res) => {
  const mime = req.headers['content-type'] || '';
  const ext = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' }[mime];
  if (!ext || !req.body || !req.body.length) return res.status(400).json({ error: 'bad_type' });
  const name = crypto.createHash('sha1').update(req.body).digest('hex').slice(0, 20) + '.' + ext;
  fs.writeFileSync(path.join(db.dataDir, 'uploads', name), req.body);
  res.json({ url: `${BASE_URL}/u/${name}` });
});

module.exports = router;
module.exports.sessionUser = sessionUser;
module.exports.meJson = meJson;
module.exports.guildJson = guildJson;
