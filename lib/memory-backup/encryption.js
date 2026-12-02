import {
  createCipheriv,
  createDecipheriv,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  scrypt,
} from 'node:crypto';
import { promisify } from 'node:util';
import { canonical, fault, fields, MAX_FILE } from './format.js';

const derive = promisify(scrypt),
  magic = Buffer.from('FISHMEM\x01', 'binary');
const publicDer = (key) => key.export({ type: 'spki', format: 'der' });
function passwordBytes(password) {
  if (typeof password !== 'string' || !password.length || Buffer.byteLength(password) > 1024)
    throw fault('请输入有效的备份密码。');
  return Buffer.from(password, 'utf8');
}
async function passwordKey(password, salt) {
  const bytes = passwordBytes(password);
  try {
    return await derive(bytes, salt, 32, { N: 131072, r: 8, p: 1, maxmem: 192 * 1024 * 1024 });
  } finally {
    bytes.fill(0);
  }
}
function encrypt(bytes, key, nonce, aad) {
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(aad);
  return Buffer.concat([cipher.update(bytes), cipher.final(), cipher.getAuthTag()]);
}
function decrypt(bytes, key, nonce, aad) {
  const cipher = createDecipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(aad);
  cipher.setAuthTag(bytes.subarray(-16));
  return Buffer.concat([cipher.update(bytes.subarray(0, -16)), cipher.final()]);
}
function binary(value, size) {
  if (typeof value !== 'string' || value.length !== 4 * Math.ceil(size / 3)) throw fault('加密文件头无效。');
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length !== size || bytes.toString('base64') !== value) throw fault('加密文件头无效。');
  return bytes;
}
const b64 = (bytes) => bytes.toString('base64');
const wrapAAD = (pub) => Buffer.from('fishmemory/password/x25519/v1/' + pub);
function recipientFields(r) {
  if (!fields(r, ['pub', 'salt', 'nonce', 'wrapped'])) throw fault('备份密钥信息无效。');
  const pub = createPublicKey({ key: binary(r.pub, 44), type: 'spki', format: 'der' });
  if (pub.asymmetricKeyType !== 'x25519') throw fault('备份密钥类型无效。');
  return { pub, salt: binary(r.salt, 16), nonce: binary(r.nonce, 12), wrapped: binary(r.wrapped, 64) };
}
// Scheduled writers retain only this public key and a password-encrypted recovery key.
export async function createRecipient(password) {
  if (typeof password !== 'string' || [...password].length < 8) throw fault('新备份密码至少需要 8 个字符。');
  const { publicKey, privateKey } = generateKeyPairSync('x25519');
  const pub = b64(publicDer(publicKey)),
    salt = randomBytes(16),
    nonce = randomBytes(12);
  const key = await passwordKey(password, salt),
    raw = privateKey.export({ type: 'pkcs8', format: 'der' });
  try {
    return { pub, salt: b64(salt), nonce: b64(nonce), wrapped: b64(encrypt(raw, key, nonce, wrapAAD(pub))) };
  } finally {
    raw.fill(0);
    key.fill(0);
  }
}
function contentKey(privateKey, publicKey, salt) {
  const shared = diffieHellman({ privateKey, publicKey });
  try {
    return Buffer.from(hkdfSync('sha256', shared, salt, 'fishmemory/content/v1', 32));
  } finally {
    shared.fill(0);
  }
}
export function seal(parts, recipient) {
  const { pub } = recipientFields(recipient);
  const ephemeral = generateKeyPairSync('x25519'),
    nonce = randomBytes(12);
  const header = Buffer.from(
    canonical({ recipient, ephemeral: b64(publicDer(ephemeral.publicKey)), nonce: b64(nonce) })
  );
  const length = Buffer.alloc(4);
  length.writeUInt32BE(header.length);
  const aad = Buffer.concat([magic, length, header]),
    clear = Buffer.from(JSON.stringify(parts));
  const key = contentKey(ephemeral.privateKey, pub, nonce);
  try {
    if (aad.length + clear.length + 16 > MAX_FILE) throw fault('备份超过单文件容量。');
    return Buffer.concat([aad, encrypt(clear, key, nonce, aad)]);
  } finally {
    clear.fill(0);
    key.fill(0);
  }
}
export async function unseal(bytes, password) {
  if (bytes.length < 32 || bytes.length > MAX_FILE || !bytes.subarray(0, 8).equals(magic))
    throw fault('请选择有效的 .fishmemory 加密文件。');
  const end = 12 + bytes.readUInt32BE(8);
  if (end > 4096 || end + 16 >= bytes.length) throw fault('备份文件已损坏。');
  try {
    const h = JSON.parse(bytes.subarray(12, end));
    if (!fields(h, ['recipient', 'ephemeral', 'nonce'])) throw Error();
    const { pub, salt, nonce, wrapped } = recipientFields(h.recipient);
    const ephemeral = createPublicKey({ key: binary(h.ephemeral, 44), type: 'spki', format: 'der' });
    const iv = binary(h.nonce, 12),
      wrapping = await passwordKey(password, salt);
    let raw, key, clear;
    try {
      raw = decrypt(wrapped, wrapping, nonce, wrapAAD(h.recipient.pub));
      const privateKey = createPrivateKey({ key: raw, type: 'pkcs8', format: 'der' });
      if (!publicDer(createPublicKey(privateKey)).equals(publicDer(pub))) throw Error();
      key = contentKey(privateKey, ephemeral, iv);
      clear = decrypt(bytes.subarray(end), key, iv, bytes.subarray(0, end));
      return { parts: JSON.parse(clear), recipient: h.recipient };
    } finally {
      wrapping.fill(0);
      raw?.fill(0);
      key?.fill(0);
      clear?.fill(0);
    }
  } catch {
    throw fault('密码错误或备份文件已损坏。');
  }
}
