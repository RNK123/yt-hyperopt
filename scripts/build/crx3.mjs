/**
 * Pure-Node CRX3 signer, verifier, and Chromium App ID generator.
 * Uses only `node:crypto` (RSA-2048 PKCS#8 + SHA-256 + CRX3 protobuf wire format).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const CRX3_MAGIC = Buffer.from('Cr24', 'ascii');
const CRX3_SIGNED_DATA_PREFIX = Buffer.from('CRX3 SignedData\x00', 'ascii');
const DEFAULT_KEY_CANDIDATES = [
  '.crx-key.pem',
  '.ytho-crx-key.pem',
  'keys/crx-private.pem',
  'crx-private.pem',
];

function encodeVarint(num) {
  const bytes = [];
  let n = num >>> 0;
  while (n >= 0x80) {
    bytes.push((n & 0x7f) | 0x80);
    n >>>= 7;
  }
  bytes.push(n & 0x7f);
  return Buffer.from(bytes);
}

function encodeLengthDelimited(fieldNumber, payload) {
  const tag = encodeVarint((fieldNumber << 3) | 2);
  const len = encodeVarint(payload.length);
  return Buffer.concat([tag, len, payload]);
}

function decodeVarint(buf, offset) {
  let result = 0;
  let shift = 0;
  let pos = offset;
  while (pos < buf.length) {
    const byte = buf[pos];
    pos += 1;
    result |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return { value: result >>> 0, nextOffset: pos };
    }
    shift += 7;
    if (shift > 35) throw new Error('Invalid protobuf varint');
  }
  throw new Error('Truncated protobuf varint');
}

function parseProtoFields(buf) {
  const fields = [];
  let pos = 0;
  while (pos < buf.length) {
    const tag = decodeVarint(buf, pos);
    pos = tag.nextOffset;
    const fieldNumber = tag.value >>> 3;
    const wireType = tag.value & 7;
    if (wireType === 0) {
      const v = decodeVarint(buf, pos);
      pos = v.nextOffset;
      fields.push({ fieldNumber, wireType, value: v.value });
    } else if (wireType === 2) {
      const len = decodeVarint(buf, pos);
      pos = len.nextOffset;
      const end = pos + len.value;
      if (end > buf.length) throw new Error('Truncated protobuf length-delimited field');
      fields.push({ fieldNumber, wireType, value: buf.subarray(pos, end) });
      pos = end;
    } else if (wireType === 1) {
      pos += 8;
    } else if (wireType === 5) {
      pos += 4;
    } else {
      throw new Error(`Unsupported protobuf wire type ${wireType}`);
    }
  }
  return fields;
}

export function crxIdBytesToAppId(crxIdBytes) {
  if (!Buffer.isBuffer(crxIdBytes) || crxIdBytes.length < 16) {
    throw new Error('crxIdBytes must be a Buffer of at least 16 bytes');
  }
  let out = '';
  for (let i = 0; i < 16; i += 1) {
    const b = crxIdBytes[i];
    out += String.fromCharCode(97 + ((b >>> 4) & 0x0f));
    out += String.fromCharCode(97 + (b & 0x0f));
  }
  return out;
}

export function generateCrxKeyPair() {
  const { privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return privateKey;
}

export function deriveCrxKeyInfo(privateKeyPem) {
  const privKey = crypto.createPrivateKey(privateKeyPem);
  const pubKey = crypto.createPublicKey(privKey);
  const publicKeyDer = pubKey.export({ type: 'spki', format: 'der' });
  const crxIdBytes = crypto.createHash('sha256').update(publicKeyDer).digest().subarray(0, 16);
  const appId = crxIdBytesToAppId(crxIdBytes);
  return {
    appId,
    crxIdBytes,
    publicKeyDer,
    publicKeyBase64: publicKeyDer.toString('base64'),
  };
}

function normalizePrivateKeyPem(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.includes('-----BEGIN')) {
    return trimmed.replace(/\\n/g, '\n');
  }
  try {
    const decoded = Buffer.from(trimmed, 'base64').toString('utf8').trim();
    if (decoded.includes('-----BEGIN')) return decoded;
  } catch {}
  return trimmed;
}

export function loadCrxPrivateKey(rootDir, options = {}) {
  if (typeof options.privateKeyPem === 'string' && options.privateKeyPem.trim()) {
    return normalizePrivateKeyPem(options.privateKeyPem);
  }
  if (typeof options.keyPath === 'string' && options.keyPath.trim()) {
    const abs = path.resolve(rootDir, options.keyPath);
    if (fs.existsSync(abs)) return normalizePrivateKeyPem(fs.readFileSync(abs, 'utf8'));
    return null;
  }
  for (const envName of ['CRX_PRIVATE_KEY', 'YTHO_CRX_KEY_PEM']) {
    const val = process.env[envName];
    if (typeof val === 'string' && val.trim()) {
      return normalizePrivateKeyPem(val);
    }
  }
  for (const envName of ['CRX_PRIVATE_KEY_PATH', 'YTHO_CRX_KEY_PATH']) {
    const val = process.env[envName];
    if (typeof val === 'string' && val.trim()) {
      const abs = path.resolve(rootDir, val.trim());
      if (fs.existsSync(abs)) return normalizePrivateKeyPem(fs.readFileSync(abs, 'utf8'));
    }
  }
  for (const rel of DEFAULT_KEY_CANDIDATES) {
    const abs = path.join(rootDir, rel);
    if (fs.existsSync(abs)) return normalizePrivateKeyPem(fs.readFileSync(abs, 'utf8'));
  }
  return null;
}

export function packCrx3(zipBuffer, privateKeyPem) {
  const info = deriveCrxKeyInfo(privateKeyPem);
  const signedData = encodeLengthDelimited(1, info.crxIdBytes);
  const signedDataLen = Buffer.alloc(4);
  signedDataLen.writeUInt32LE(signedData.length, 0);

  const signer = crypto.createSign('RSA-SHA256');
  signer.update(CRX3_SIGNED_DATA_PREFIX);
  signer.update(signedDataLen);
  signer.update(signedData);
  signer.update(zipBuffer);
  const signature = signer.sign(privateKeyPem);

  const proof = Buffer.concat([
    encodeLengthDelimited(1, info.publicKeyDer),
    encodeLengthDelimited(2, signature),
  ]);

  const header = Buffer.concat([
    encodeLengthDelimited(2, proof),
    encodeLengthDelimited(10000, signedData),
  ]);

  const versionBuf = Buffer.alloc(4);
  versionBuf.writeUInt32LE(3, 0);
  const headerLenBuf = Buffer.alloc(4);
  headerLenBuf.writeUInt32LE(header.length, 0);

  const crxBuffer = Buffer.concat([CRX3_MAGIC, versionBuf, headerLenBuf, header, zipBuffer]);
  const sha256 = crypto.createHash('sha256').update(crxBuffer).digest('hex');

  return {
    crxBuffer,
    appId: info.appId,
    publicKeyBase64: info.publicKeyBase64,
    sha256,
  };
}

export function verifyCrx3(crxBuffer) {
  try {
    if (!Buffer.isBuffer(crxBuffer) || crxBuffer.length < 16) {
      return { valid: false, reason: 'Buffer too short' };
    }
    if (crxBuffer.subarray(0, 4).toString('ascii') !== 'Cr24') {
      return { valid: false, reason: 'Invalid CRX magic' };
    }
    if (crxBuffer.readUInt32LE(4) !== 3) {
      return { valid: false, reason: 'Unsupported CRX version' };
    }
    const headerLen = crxBuffer.readUInt32LE(8);
    if (12 + headerLen > crxBuffer.length) {
      return { valid: false, reason: 'Truncated CRX3 header' };
    }
    const headerBuf = crxBuffer.subarray(12, 12 + headerLen);
    const zipBuffer = crxBuffer.subarray(12 + headerLen);

    const headerFields = parseProtoFields(headerBuf);
    const signedDataField = headerFields.find((f) => f.fieldNumber === 10000 && f.wireType === 2);
    const proofFields = headerFields.filter((f) => f.fieldNumber === 2 && f.wireType === 2);
    if (!signedDataField || proofFields.length === 0) {
      return { valid: false, reason: 'Missing CRX3 signed data or RSA proof' };
    }

    const signedData = signedDataField.value;
    const signedFields = parseProtoFields(signedData);
    const crxIdField = signedFields.find((f) => f.fieldNumber === 1 && f.wireType === 2);
    if (!crxIdField || crxIdField.value.length !== 16) {
      return { valid: false, reason: 'Missing crx_id in signed_header_data' };
    }
    const crxIdBytes = crxIdField.value;
    const appId = crxIdBytesToAppId(crxIdBytes);

    const signedDataLen = Buffer.alloc(4);
    signedDataLen.writeUInt32LE(signedData.length, 0);

    for (const pf of proofFields) {
      const inner = parseProtoFields(pf.value);
      const pkField = inner.find((f) => f.fieldNumber === 1 && f.wireType === 2);
      const sigField = inner.find((f) => f.fieldNumber === 2 && f.wireType === 2);
      if (!pkField || !sigField) continue;

      const derivedId = crypto.createHash('sha256').update(pkField.value).digest().subarray(0, 16);
      if (!derivedId.equals(crxIdBytes)) continue;

      const pubKey = crypto.createPublicKey({ key: pkField.value, format: 'der', type: 'spki' });
      const verifier = crypto.createVerify('RSA-SHA256');
      verifier.update(CRX3_SIGNED_DATA_PREFIX);
      verifier.update(signedDataLen);
      verifier.update(signedData);
      verifier.update(zipBuffer);
      const ok = verifier.verify(pubKey, sigField.value);
      if (ok) {
        return {
          valid: true,
          appId,
          publicKeyBase64: pkField.value.toString('base64'),
          zipBuffer,
        };
      }
    }

    return { valid: false, appId, reason: 'Signature verification failed' };
  } catch (err) {
    return { valid: false, reason: err?.message || 'CRX3 verification error' };
  }
}
