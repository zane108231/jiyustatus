const API = 'https://discord.com/api/v10';
const CLIENT_ID = process.env.DISCORD_CLIENT_ID;
const CLIENT_SECRET = process.env.DISCORD_CLIENT_SECRET;
const SCOPE = 'openid sdk.social_layer_presence';

function authorizeUrl(redirectUri, state) {
  const p = new URLSearchParams({
    client_id: CLIENT_ID,
    response_type: 'code',
    redirect_uri: redirectUri,
    scope: SCOPE,
    state,
  });
  return `https://discord.com/oauth2/authorize?${p}`;
}

async function exchangeCode(code, redirectUri) {
  const body = new URLSearchParams({
    client_id: CLIENT_ID,
    client_secret: CLIENT_SECRET,
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri,
  });
  const res = await fetch(`${API}/oauth2/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  const json = await res.json();
  if (!res.ok) throw new Error(`token exchange failed: ${JSON.stringify(json)}`);
  return json; // { access_token, token_type, expires_in, refresh_token?, scope }
}

async function refresh(refreshToken) {
  const body = new URLSearchParams({
    client_id: CLIENT_ID,
    client_secret: CLIENT_SECRET,
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
  });
  const res = await fetch(`${API}/oauth2/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  const json = await res.json();
  if (!res.ok) throw new Error(`token refresh failed: ${JSON.stringify(json)}`);
  return json;
}

async function getUser(accessToken) {
  const res = await fetch(`${API}/users/@me`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) throw new Error(`get user failed: ${res.status}`);
  return res.json();
}

// app info (public rpc endpoint) for the app icon shown in previews
let appCache = null;
async function getApp() {
  if (appCache && Date.now() - appCache.at < 3600e3) return appCache.app;
  const res = await fetch(`${API}/applications/${CLIENT_ID}/rpc`);
  if (!res.ok) return appCache ? appCache.app : null;
  const app = await res.json();
  appCache = { app, at: Date.now() };
  return app;
}
function appIconUrl(app) {
  if (!app || !app.icon) return null;
  const ext = app.icon.startsWith('a_') ? 'gif' : 'png';
  return `https://cdn.discordapp.com/app-icons/${app.id}/${app.icon}.${ext}?size=128`;
}

// ---- headless presence sessions ----
// POST /users/@me/headless-sessions  { activities: [...] } -> { token, activities }
// sessions expire ~20min; heartbeat every ~15min; delete via /headless-sessions/delete

function statusTimestamps(st) {
  if (st && st.timer === false) return null;
  const mode = (st && st.tmode) || (st && st.timer ? 'elapsed' : 'off');
  if (mode === 'off') return null;
  const now = Date.now();
  // discord expects unix timestamps in MILLISECONDS — sending seconds makes
  // the client compute ~56 years of elapsed time
  switch (mode) {
    case 'elapsed': return { start: st.since || now };
    case 'custom': { const s = st.start || now - (st.tlen || 0) * 1000; return { start: s }; }
    case 'countdown': { const e = st.end || now + (st.tlen || 0) * 1000; return { end: e }; }
    case 'from': return st.at ? { start: st.at } : null;
    case 'until': return st.at ? { end: st.at } : null;
    case 'clock':
    default: {
      const d = new Date(); d.setHours(0, 0, 0, 0);
      return { start: d.getTime() };
    }
  }
}

function statusToActivity(st) {
  st = st || {};
  const a = {
    name: st.name || 'status',
    type: st.type == null ? 0 : st.type,
    application_id: CLIENT_ID,
  };
  if (a.type === 1) {
    a.status_display_type = 0;
  }
  if (st.details) a.details = st.details;
  if (st.state) a.state = st.state;
  if (a.type === 1) {
    // discord doesn't render `name` on streaming cards; the title field is
    // the first visible line, so map it onto details
    const d = String(st.name || '').trim() || st.details;
    if (d) a.details = d; else delete a.details;
  }
  a.platform = st.platform || 'desktop';
  if (st.url) a.url = st.url;
  const assets = {};
  if (st.large_image) assets.large_image = st.large_image;
  if (st.large_text) assets.large_text = st.large_text;
  if (st.small_image) assets.small_image = st.small_image;
  if (st.small_text) assets.small_text = st.small_text;
  if (Object.keys(assets).length) a.assets = assets;
  const btns = (st.buttons || []).filter(b => b && b.label && b.url).slice(0, 2)
    .map(b => ({ label: String(b.label).slice(0, 32), url: String(b.url).slice(0, 512) }));
  if (btns.length) {
    a.buttons = btns;
    a.metadata = { button_urls: btns.map(b => b.url) };
  }
  const ts = statusTimestamps(st);
  if (ts && a.type !== 1) a.timestamps = ts;
  return a;
}

// Discord's gateway does not proxy raw image URLs — assets must be sent as
// mp:external/... keys resolved through the external-assets endpoint.
const extAssetCache = new Map(); // url -> mp:external/... path
async function resolveAssetUrls(accessToken, activity) {
  const report = { requested: [], resolved: {}, status: null, error: null };
  const assets = activity && activity.assets;
  if (!assets) return { activity, report };
  const urls = [assets.large_image, assets.small_image].filter(u => u && /^https?:\/\//.test(u));
  const need = [...new Set(urls.filter(u => !extAssetCache.has(u)))];
  report.requested = need;
  if (need.length && accessToken) {
    try {
      const res = await fetch(`${API}/applications/${CLIENT_ID}/external-assets`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ urls: need }),
      });
      report.status = res.status;
      const txt = await res.text();
      if (res.ok) {
        let arr = [];
        try { arr = JSON.parse(txt); } catch {}
        need.forEach((u, i) => {
          const item = arr.find(x => x && x.url === u) || arr[i] || {};
          const p = typeof item.external_asset_path === 'string' ? item.external_asset_path.trim() : '';
          if (!p) {
            report.error = 'Discord returned no external asset path';
            return;
          }
          const key = p.startsWith('mp:') ? p : `mp:${p.replace(/^\/+/, '')}`;
          report.resolved[u] = key;
          extAssetCache.set(u, key);
        });
      } else {
        report.error = txt.slice(0, 300);
      }
    } catch (e) {
      report.error = e.message;
    }
    if (extAssetCache.size > 1000) extAssetCache.clear();
  }
  for (const k of ['large_image', 'small_image']) {
    const u = assets[k];
    if (u && extAssetCache.has(u)) { report.resolved[u] = extAssetCache.get(u); assets[k] = extAssetCache.get(u); }
  }
  return { activity, report };
}

async function createSession(accessToken, activity, sessionToken) {
  // passing an existing session token UPDATES that session in place; without
  // it Discord spawns a new session and the old one keeps its activity alive
  // for ~20min, which makes presence appear "stuck" on the previous type
  const res = await fetch(`${API}/users/@me/headless-sessions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ activities: [activity], ...(sessionToken ? { token: sessionToken } : {}) }),
  });
  const json = await res.json().catch(() => ({}));
  if (res.status === 202) {
    const err = new Error('application_not_cached');
    err.retryAfter = (json.retry_after || 5) * 1000;
    throw err;
  }
  if (res.status === 429) {
    const err = new Error('rate_limited');
    err.retryAfter = ((json.retry_after || json.global_retry_after || 5)) * 1000;
    throw err;
  }
  if (!res.ok) throw new Error(`headless session failed: ${res.status} ${JSON.stringify(json)}`);
  return json;
}

async function deleteSession(accessToken, sessionToken) {
  const res = await fetch(`${API}/users/@me/headless-sessions/delete`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: sessionToken || '' }),
  });
  return res.ok;
}

module.exports = { authorizeUrl, exchangeCode, refresh, getUser, getApp, appIconUrl, createSession, deleteSession, statusToActivity, resolveAssetUrls, CLIENT_ID, SCOPE };
