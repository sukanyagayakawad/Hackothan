const crypto = require('crypto');

function base64urlEncode(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64urlDecode(str) {
  str = str.replace(/-/g, '+').replace(/_/g, '/');
  while (str.length % 4) str += '=';
  return Buffer.from(str, 'base64');
}

const SECRET = process.env.CERT_SIGN_SECRET || process.env.SESSION_SECRET || 'dev_cert_secret';

function signPayload(obj) {
  const payload = JSON.stringify(obj);
  const h = crypto.createHmac('sha256', SECRET).update(payload).digest();
  const token = `${base64urlEncode(Buffer.from(payload))}.${base64urlEncode(h)}`;
  return token;
}

function verifyToken(token) {
  try {
    const parts = token.split('.');
    if (parts.length !== 2) return { ok: false };
    const payloadBuf = base64urlDecode(parts[0]);
    const sig = base64urlDecode(parts[1]);
    const expected = crypto.createHmac('sha256', SECRET).update(payloadBuf).digest();
    if (!crypto.timingSafeEqual(expected, sig)) return { ok: false };
    const payload = JSON.parse(payloadBuf.toString());
    return { ok: true, payload };
  } catch (e) {
    return { ok: false };
  }
}

module.exports = { signPayload, verifyToken };
