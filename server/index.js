require('dotenv').config();
const path = require('path');
const fs = require('fs');
const express = require('express');
const cookieParser = require('cookie-parser');

const app = express();
app.use(express.json({ limit: '2mb' }));
app.use(cookieParser());

const api = require('./routes/api');
const { sessionUser, meJson, guildJson } = api;

const BUILD = process.env.BUILD || 'clone1';
const publicDir = path.join(__dirname, '..', 'public');
app.use(express.static(publicDir));
app.use('/u', express.static(path.join(__dirname, '..', 'data', 'uploads')));

app.use('/api', api);
app.use(api); // /login, /callback at root for oauth redirects

// SPA shell: their index.html with per-request boot JSON injected
const shellPath = path.join(__dirname, 'shell.html');
let shellTpl = null;
function shell() {
  if (!shellTpl) shellTpl = fs.readFileSync(shellPath, 'utf8');
  return shellTpl;
}

let guildCache = { at: 0, json: null };
app.use(async (req, res, next) => {
  if (req.method !== 'GET' || req.path.startsWith('/api') || req.path.startsWith('/u')) return next();
  try {
    const u = sessionUser(req);
    let g = guildCache.json;
    if (!g || Date.now() - guildCache.at > 300e3) {
      g = await guildJson();
      guildCache = { at: Date.now(), json: g };
    }
    const boot = { me: meJson(u), guild: g, cc: 'US' };
    const html = shell().replace(
      /(<script id="boot" type="application\/json">)[\s\S]*?(<\/script>)/,
      `$1${JSON.stringify(boot).replace(/</g, '\\u003c')}$2`
    );
    res.type('html').send(html);
  } catch (e) {
    next(e);
  }
});

require('./presence').resumeAll().catch(() => {});
require('./bot').setup().catch(() => {});

app.use((req, res) => res.status(404).json({ error: 'not found' }));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`listening on http://localhost:${PORT}`));
