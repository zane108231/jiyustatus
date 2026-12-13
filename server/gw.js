// Gateway presence: connect to Discord's gateway as the user via their OAuth
// bearer token (identify + gateway.connect scopes, included in
// sdk.social_layer_presence). Unlike headless sessions, a real gateway session
// is what makes the purple "Streaming" dot and full activity card appear for
// other users.
const WebSocket = require('ws');

const GW_URL = 'wss://gateway.discord.gg';
const READY_TIMEOUT = 20000;
const RECONNECT_MS = 5000;
const ACK_TIMEOUT = 15000;

const clients = new Map(); // discordId -> client

function send(client, op, d) {
  if (client.ws && client.ws.readyState === WebSocket.OPEN) {
    client.ws.send(JSON.stringify({ op, d }));
  }
}

// Gateway wire format for buttons differs from the headless REST format:
// buttons = array of label strings, urls in metadata.button_urls (by index).
function toGatewayActivity(a) {
  if (!a || !Array.isArray(a.buttons)) return a;
  const objs = a.buttons.every(b => b && typeof b === 'object');
  if (!objs) return a;
  const urls = a.buttons.map(b => b.url);
  return {
    ...a,
    buttons: a.buttons.map(b => b.label),
    metadata: { ...(a.metadata || {}), button_urls: urls },
  };
}

function sendPresence(client) {
  send(client, 3, {
    since: 0,
    activities: client.activity ? [toGatewayActivity(client.activity)] : [],
    status: 'online',
    afk: false,
  });
}

function scheduleReconnect(client) {
  if (!client.want || client.authFailed || client.reconnectTimer) return;
  client.reconnectTimer = setTimeout(() => {
    client.reconnectTimer = null;
    open(client);
  }, RECONNECT_MS);
}

function teardownSocket(client) {
  if (client.hbTimer) { clearInterval(client.hbTimer); client.hbTimer = null; }
  if (client.ackTimer) { clearTimeout(client.ackTimer); client.ackTimer = null; }
  client.identified = false;
  client.ready = false;
}

function open(client) {
  teardownSocket(client);
  const ws = new WebSocket(GW_URL);
  client.ws = ws;

  ws.on('open', () => {});

  ws.on('message', async (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    const { op, d } = msg;
    if (op === 10) { // hello
      const interval = (d && d.heartbeat_interval) || 41250;
      client.hbTimer = setInterval(() => heartbeat(client), interval);
      const token = await client.tokenFn().catch(() => client.token);
      if (token) client.token = token;
      send(client, 2, {
        token: `Bearer ${client.token}`,
        properties: {
          os: 'Windows',
          browser: 'Chrome',
          device: '',
          system_locale: 'en-US',
          browser_user_agent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) discord/1.0 Chrome/120.0.0.0 Electron/28.0.0 Safari/537.36',
        },
        intents: 0,
        capabilities: 0,
        compress: false,
      });
    } else if (op === 0) { // dispatch
      client.seq = msg.s;
      if (msg.t === 'READY') {
        client.identified = true;
        client.ready = true;
        if (client.readyResolve) { client.readyResolve(); client.readyResolve = null; client.readyReject = null; }
        sendPresence(client);
      }
    } else if (op === 1) { // heartbeat request
      heartbeat(client);
    } else if (op === 11) { // heartbeat ack
      if (client.ackTimer) { clearTimeout(client.ackTimer); client.ackTimer = null; }
    } else if (op === 7 || op === 9) { // reconnect / invalid session
      try { ws.close(); } catch {}
    }
  });

  ws.on('close', (code) => {
    // 4004 = authentication failed; don't hammer Discord with retries
    if (code === 4004 || code === 4010 || code === 4011) client.authFailed = true;
    teardownSocket(client);
    scheduleReconnect(client);
  });
  ws.on('error', () => {});
}

function heartbeat(client) {
  if (!client.ws || client.ws.readyState !== WebSocket.OPEN) return;
  send(client, 1, client.seq || null);
  if (client.ackTimer) clearTimeout(client.ackTimer);
  client.ackTimer = setTimeout(() => {
    try { client.ws.terminate(); } catch {}
  }, ACK_TIMEOUT);
}

// Ensures a gateway session exists for the user and pushes the activity.
// tokenFn returns a Promise<string> for a fresh access token.
async function push(discordId, tokenFn, activity, timeout = READY_TIMEOUT) {
  let client = clients.get(discordId);
  if (!client) {
    client = {
      discordId, want: true, token: null, activity: null,
      ws: null, hbTimer: null, ackTimer: null, reconnectTimer: null,
      identified: false, ready: false, seq: null,
      tokenFn,
    };
    clients.set(discordId, client);
    open(client);
  } else {
    client.want = true;
    client.tokenFn = tokenFn;
  }
  client.activity = activity || null;

  if (!client.ready) {
    if (client.authFailed) throw new Error('gateway_auth_failed');
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        client.readyResolve = null; client.readyReject = null;
        reject(new Error('gateway_ready_timeout'));
      }, timeout);
      client.readyResolve = () => { clearTimeout(t); resolve(); };
      client.readyReject = (e) => { clearTimeout(t); reject(e); };
    });
  }
  sendPresence(client);
  return { ok: true };
}

// Update the activity on an already-connected session without reconnecting.
function update(discordId, activity) {
  const client = clients.get(discordId);
  if (!client) return false;
  client.activity = activity || null;
  if (client.ready) sendPresence(client);
  return client.ready === true;
}

function isReady(discordId) {
  const c = clients.get(discordId);
  return !!(c && c.ready);
}

function disconnect(discordId) {
  const client = clients.get(discordId);
  if (!client) return;
  client.want = false;
  clients.delete(discordId);
  if (client.reconnectTimer) { clearTimeout(client.reconnectTimer); client.reconnectTimer = null; }
  const ws = client.ws;
  // explicitly clear presence before closing — Discord does not always reap
  // the session's activity on socket close alone, which left stale streaming
  // cards showing after switching to other activity types
  client.activity = null;
  if (ws && ws.readyState === WebSocket.OPEN && client.ready) {
    sendPresence(client);
  }
  teardownSocket(client);
  const t = setTimeout(() => { try { if (ws) ws.close(); } catch {} }, 500);
  if (t.unref) t.unref();
}

module.exports = { push, update, isReady, disconnect };
