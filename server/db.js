const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');

const dataDir = path.join(__dirname, '..', 'data');
fs.mkdirSync(path.join(dataDir, 'uploads'), { recursive: true });

const db = new Database(path.join(dataDir, 'app.db'));
db.pragma('journal_mode = WAL');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  discord_id TEXT UNIQUE NOT NULL,
  username TEXT,
  global_name TEXT,
  avatar TEXT,
  access_token TEXT NOT NULL,
  refresh_token TEXT,
  expires_at INTEGER,
  scope TEXT,
  card TEXT NOT NULL DEFAULT '{}',
  active INTEGER NOT NULL DEFAULT 0,
  session_token TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  discord_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS templates (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  status TEXT NOT NULL,
  desc TEXT,
  tags TEXT,
  private INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT 'approved',
  author_id TEXT,
  author_name TEXT,
  author_avatar TEXT,
  uses INTEGER NOT NULL DEFAULT 0,
  favs INTEGER NOT NULL DEFAULT 0,
  reports INTEGER NOT NULL DEFAULT 0,
  down INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE TABLE IF NOT EXISTS template_favs (
  tid TEXT NOT NULL,
  uid TEXT NOT NULL,
  PRIMARY KEY (tid, uid)
);
CREATE TABLE IF NOT EXISTS reviews (
  id TEXT PRIMARY KEY,
  uid TEXT,
  name TEXT,
  avatar TEXT,
  stars INTEGER NOT NULL,
  text TEXT NOT NULL,
  anon INTEGER NOT NULL DEFAULT 0,
  vote INTEGER NOT NULL DEFAULT 0,
  hearts INTEGER NOT NULL DEFAULT 0,
  reply TEXT,
  state TEXT NOT NULL DEFAULT 'ok',
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  edited_at INTEGER
);
CREATE TABLE IF NOT EXISTS review_votes (
  rid TEXT NOT NULL,
  uid TEXT NOT NULL,
  v INTEGER NOT NULL,
  PRIMARY KEY (rid, uid)
);
CREATE TABLE IF NOT EXISTS reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT,
  ref_id TEXT,
  uid TEXT,
  why TEXT,
  images TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE TABLE IF NOT EXISTS kv (
  k TEXT PRIMARY KEY,
  v TEXT
);
`);

// migrate users columns
const ucols = db.prepare('PRAGMA table_info(users)').all().map(c => c.name);
const addCol = (name, def) => { if (!ucols.includes(name)) db.exec(`ALTER TABLE users ADD COLUMN ${name} ${def}`); };
addCol('status', 'TEXT');
addCol('prefs', 'TEXT');
addCol('sched', 'TEXT');
addCol('hist', 'TEXT');
addCol('sv', 'INTEGER NOT NULL DEFAULT 0');
addCol('extras', 'INTEGER NOT NULL DEFAULT 1');
addCol('role', 'TEXT');
addCol('settings', 'TEXT');
addCol('live', 'INTEGER NOT NULL DEFAULT 0');

const getByDiscordId = db.prepare('SELECT * FROM users WHERE discord_id = ?');
const upsert = db.prepare(`
INSERT INTO users (discord_id, username, global_name, avatar, access_token, refresh_token, expires_at, scope)
VALUES (@discord_id, @username, @global_name, @avatar, @access_token, @refresh_token, @expires_at, @scope)
ON CONFLICT(discord_id) DO UPDATE SET
  username=@username, global_name=@global_name, avatar=@avatar,
  access_token=@access_token, refresh_token=@refresh_token,
  expires_at=@expires_at, scope=@scope, updated_at=unixepoch()
`);
const setCard = db.prepare('UPDATE users SET card=@card, updated_at=unixepoch() WHERE discord_id=@discord_id');
const setTokens = db.prepare('UPDATE users SET access_token=@at, refresh_token=@rt, expires_at=@exp, updated_at=unixepoch() WHERE discord_id=@id');
const setActive = db.prepare('UPDATE users SET active=@active, session_token=@session_token, live=@live, updated_at=unixepoch() WHERE discord_id=@discord_id');
const remove = db.prepare('DELETE FROM users WHERE discord_id = ?');
const allActive = db.prepare('SELECT * FROM users WHERE active = 1');

const getKv = db.prepare('SELECT v FROM kv WHERE k = ?');
const setKv = db.prepare('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v');

// seed templates on first boot (fresh deploys have an empty db)
try {
  const count = db.prepare('SELECT COUNT(*) c FROM templates').get().c;
  if (count === 0) {
    const seed = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'seed_templates.json'), 'utf8'));
    const ins = db.prepare(`INSERT OR IGNORE INTO templates (id,name,status,desc,tags,private,state,author_id,author_name,author_avatar,uses,created_at)
      VALUES (?,?,?,?,?,0,'approved',NULL,?,?,?,?)`);
    const tx = db.transaction(() => {
      for (const x of seed) ins.run(x.id, x.name, JSON.stringify(x.status || {}), x.desc || '', JSON.stringify(x.tags || []), x.by || '', x.avatar || '', x.uses || 0, x.at || Math.floor(Date.now() / 1000));
    });
    tx();
    console.log(`[db] seeded ${seed.length} templates`);
  }
} catch (e) {
  console.warn('[db] template seed skipped:', e.message);
}

// rebrand cloned vyl template hover texts (runs every boot, cheap no-op once clean)
try {
  db.prepare(`UPDATE templates SET status = replace(replace(status, 'rpc powered by vyl.hollow.best', 'rpc by jiyustats'), 'rpc powered by status.vyl.social', 'rpc by jiyustats') WHERE status LIKE '%rpc powered by%'`).run();
} catch {}

// personal deployment: every user is staff so lab/admin endpoints work
const promoteFirst = db.prepare(`UPDATE users SET role='owner' WHERE role IS NULL`);
promoteFirst.run();

module.exports = { db, getByDiscordId, upsert, setCard, setTokens, setActive, remove, allActive, getKv, setKv, dataDir, promoteFirst };
