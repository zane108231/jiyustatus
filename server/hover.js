// Hover-text (assets.large_text) lock: everyone gets "rpc by jiyustats" unless
// explicitly unlocked — either by being a member of the jiyustats Discord
// server (checked through the linolyum bot) or by manual grant.
const { getKv, setKv } = require('./db');

const LOCKED = 'rpc by jiyustats';
const INVITE = 'https://discord.gg/wrsnfZ24Tj';
const TTL = 10 * 60 * 1000;
const cache = new Map(); // discordId -> { ok, exp }

function grants() {
  try { return new Set(JSON.parse((getKv.get('hover_grants') || {}).v || '[]').map(String)); }
  catch { return new Set(); }
}
function isGranted(uid) { return grants().has(String(uid)); }
function grant(uid) {
  const s = grants(); s.add(String(uid));
  setKv.run('hover_grants', JSON.stringify([...s]));
}
function revoke(uid) {
  const s = grants(); s.delete(String(uid));
  setKv.run('hover_grants', JSON.stringify([...s]));
}
function grantedList() { return [...grants()]; }

// sync read for meJson/boot — defaults to locked until canUnlock() refreshes
function unlockedCached(uid) {
  const c = cache.get(String(uid));
  if (c && c.exp > Date.now()) return c.ok;
  return isGranted(uid);
}

async function canUnlock(uid) {
  uid = String(uid);
  if (isGranted(uid)) { cache.set(uid, { ok: true, exp: Date.now() + TTL }); return true; }
  let ok = false;
  try { ok = await require('./bot').isMember(uid); } catch {}
  cache.set(uid, { ok, exp: Date.now() + TTL });
  return ok;
}

module.exports = { LOCKED, INVITE, canUnlock, unlockedCached, isGranted, grant, revoke, grantedList };
