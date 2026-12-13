// Fire-and-forget webhook logging to the jiyustats logs channel.
// The webhook URL is stored in kv 'jiyu_webhook' (set by /setup-logs).
const { getKv } = require('./db');

let cached = { url: null, at: 0 };

function webhookUrl() {
  if (Date.now() - cached.at < 30000) return cached.url;
  try { cached = { url: (getKv.get('jiyu_webhook') || {}).v || null, at: Date.now() }; }
  catch { cached = { url: null, at: Date.now() }; }
  return cached.url;
}

function setWebhook(url) { cached = { url: url || null, at: Date.now() }; }

async function emit(text) {
  const url = webhookUrl();
  if (!url) { console.warn('[logs] no webhook configured'); return false; }
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: String(text).slice(0, 1900) }),
    });
    if (!res.ok) console.warn('[logs] webhook failed:', res.status, await res.text().catch(() => ''));
    return res.ok;
  } catch (e) { console.warn('[logs] webhook error:', e.message); return false; }
}

module.exports = { emit, setWebhook, webhookUrl };
