const crypto = require('crypto');

const KEY = Buffer.from(process.env.ENC_KEY || 'dev-only-key-change-me-32bytes!', 'utf8').subarray(0, 32);
if (!process.env.ENC_KEY) console.warn('[warn] ENC_KEY not set — using insecure dev key');

function encrypt(plain) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  const enc = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return iv.toString('base64') + '.' + tag.toString('base64') + '.' + enc.toString('base64');
}

function decrypt(payload) {
  const [ivB, tagB, encB] = String(payload).split('.');
  const decipher = crypto.createDecipheriv('aes-256-gcm', KEY, Buffer.from(ivB, 'base64'));
  decipher.setAuthTag(Buffer.from(tagB, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(encB, 'base64')), decipher.final()]).toString('utf8');
}

module.exports = { encrypt, decrypt };
