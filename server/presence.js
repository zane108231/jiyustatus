const { getByDiscordId, setActive, setTokens, setKv, allActive } = require('./db');
const { decrypt, encrypt } = require('./crypto');
const discord = require('./discord');
const gw = require('./gw');

const HEARTBEAT_MS = 15 * 60 * 1000; // sessions expire ~20min
const MIN_PUSH_GAP = 5 * 1000;       // discord rate limit
const timers = new Map(); // discordId -> {timer, lastPush, pending}

function parse(user, col) {
  try { return JSON.parse(user[col] || 'null'); } catch { return null; }
}

function tokenFor(user) {
  try { return decrypt(user.access_token); } catch { return null; }
}

// returns a valid access token, refreshing via the stored refresh token when near expiry
async function ensureToken(user) {
  const now = Math.floor(Date.now() / 1000);
  const fresh = user.expires_at && user.expires_at - now > 300;
  if (fresh) return tokenFor(user);
  if (user.refresh_token) {
    try {
      const tok = await discord.refresh(decrypt(user.refresh_token));
      const at = encrypt(tok.access_token);
      const rt = tok.refresh_token ? encrypt(tok.refresh_token) : user.refresh_token;
      const exp = tok.expires_in ? now + tok.expires_in : null;
      setTokens.run({ id: user.discord_id, at, rt, exp });
      user.access_token = at; user.refresh_token = rt; user.expires_at = exp;
      return tok.access_token;
    } catch { /* fall through to stored token */ }
  }
  return tokenFor(user);
}

// the status that should be live right now (schedule overrides when in window)
function liveStatus(user) {
  const sched = parse(user, 'sched');
  if (sched && sched.on) {
    const st = parse(user, 'status') || {};
    if (schedLive(sched)) return sched.status && sched.status.name ? { ...st, ...sched.status } : st;
  }
  return parse(user, 'status') || {};
}

function schedLive(sched) {
  if (!sched || !sched.on) return false;
  const now = new Date();
  // days: 0=Sun..6=Sat (client sends JS getDay values); from/to are minutes since midnight in user tz
  const mins = now.getHours() * 60 + now.getMinutes();
  const days = Array.isArray(sched.days) && sched.days.length ? sched.days : [0, 1, 2, 3, 4, 5, 6];
  if (!days.includes(now.getDay())) return false;
  const from = sched.from == null ? 0 : sched.from;
  const to = sched.to == null ? 1439 : sched.to;
  return from <= to ? (mins >= from && mins <= to) : (mins >= from || mins <= to);
}

async function push(user, { force = false } = {}) {
  const state = timers.get(user.discord_id) || {};
  if (state.pending) {
    // a push is already running/deferred — queue one follow-up so the latest
    // saved status isn't swallowed (fixes "stuck on old activity type")
    state.queued = true;
    timers.set(user.discord_id, state);
    return state.pending;
  }
  const gap = Date.now() - (state.lastPush || 0);
  if (!force && gap < MIN_PUSH_GAP) {
    state.pending = new Promise((res) => setTimeout(() => { state.pending = null; res(push(user, { force: true })); }, MIN_PUSH_GAP - gap));
    timers.set(user.discord_id, state);
    return state.pending;
  }
  state.lastPush = Date.now();
  state.pending = (async () => {
    try {
      const st = liveStatus(user);
      const activity = discord.statusToActivity(st);
      // hover text is locked to branding for everyone unless unlocked
      if (!(await require('./hover').canUnlock(user.discord_id).catch(() => false))) {
        const h = require('./hover');
        activity.assets = { ...(activity.assets || {}), large_text: h.LOCKED, small_text: h.LOCKED };
      }
      // kill any stale gateway session BEFORE anything that can throw —
      // otherwise a failed push leaves the old streaming activity alive
      if (activity.type !== 1) gw.disconnect(user.discord_id);
      const token = await ensureToken(user);
      if (!token) throw new Error('no token');
      const { report } = await discord.resolveAssetUrls(token, activity);
      try { setKv.run('dbg_' + user.discord_id, JSON.stringify({ sent: activity, ext: report })); } catch {}
      // gateway sessions are required for the purple streaming dot, but user
      // accounts can't send activity buttons over the gateway — Discord drops
      // the whole presence update. So: streaming -> gateway, everything else
      // -> headless session (buttons work there).
      if (activity.type === 1) {
        try {
          await gw.push(user.discord_id, () => ensureToken(user), activity);
          if (user.session_token) discord.deleteSession(token, user.session_token).catch(() => {});
          setActive.run({ discord_id: user.discord_id, active: 1, session_token: null, live: 1 });
          return { ok: true, session: { gateway: true } };
        } catch (gwErr) {
          // gateway unavailable -> headless fallback (status works, dot stays green)
        }
      }
      let res;
      if (user.session_token) {
        try {
          res = await discord.createSession(token, activity, user.session_token);
        } catch {
          res = await discord.createSession(token, activity);
        }
      } else {
        res = await discord.createSession(token, activity);
      }
      const newToken = res.token || user.session_token;
      if (newToken) {
        setActive.run({ discord_id: user.discord_id, active: 1, session_token: newToken, live: 1 });
        try { setKv.run('dbg_' + user.discord_id, JSON.stringify(res.activities && res.activities[0] || null)); } catch {}
      }
      return { ok: true, session: res };
    } catch (e) {
      if (e.retryAfter) {
        state.lastPush = Date.now() - MIN_PUSH_GAP + e.retryAfter;
      }
      return { ok: false, error: e.message, retryAfter: e.retryAfter };
    } finally {
      state.pending = null;
      timers.set(user.discord_id, state);
      if (state.queued) {
        state.queued = false;
        // re-fetch: the queued push must use the LATEST saved status, not the
        // stale user object this invocation was called with
        const fresh = getByDiscordId.get(user.discord_id) || user;
        push(fresh).catch(() => {});
      }
    }
  })();
  timers.set(user.discord_id, state);
  return state.pending;
}

async function stop(discordId) {
  const t = timers.get(discordId);
  if (t && t.timer) clearInterval(t.timer);
  timers.delete(discordId);
  const user = getByDiscordId.get(discordId);
  if (!user) return;
  gw.disconnect(discordId);
  const token = user ? await ensureToken(user).catch(() => tokenFor(user)) : null;
  if (token) await discord.deleteSession(token, user.session_token).catch(() => {});
  setActive.run({ discord_id: discordId, active: 0, session_token: null, live: 0 });
}

async function start(discordId) {
  await stop(discordId).catch(() => {});
  const r = await push(getByDiscordId.get(discordId));
  if (!r.ok) return r;
  const timer = setInterval(async () => {
    const u = getByDiscordId.get(discordId);
    if (u && u.active) await push(u);
  }, HEARTBEAT_MS);
  timers.set(discordId, { ...(timers.get(discordId) || {}), timer });
  return r;
}

// resume heartbeats for users marked active (e.g. after restart)
async function resumeAll() {
  for (const u of allActive.all()) {
    if (tokenFor(u)) start(u.discord_id).catch(() => {});
  }
}

module.exports = { push, start, stop, resumeAll, liveStatus, schedLive };
