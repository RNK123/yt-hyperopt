/**
 * Zero-dependency CRX3 key generator, packager, and verifier for Chromium / Brave / Helium.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const CRX3_MAGIC = Buffer.from('Cr24', 'ascii');
const CRX3_VERSION = 3;
const CRX3_SIGNED_DATA_PREFIX = Buffer.from('CRX3 SignedData\x00', 'ascii');

function encodeVarint(value) {
  let v = value >>> 0;
  const bytes = [];
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  bytes.push(v);
  return Buffer.from(bytes);
}

function encodeLengthDelimitedField(fieldNumber, payload) {
  const tag = encodeVarint((fieldNumber << 3) | 2);
  const len = encodeVarint(payload.length);
  return Buffer.concat([tag, len, payload]);
}

function decodeVarint(buf, offset) {
  let val = 0;
  let shift = 0;
  let pos = offset;
  while (pos < buf.length && shift <= 35) {
    const b = buf[pos++];
    val += (b & 0x7f) * (2 ** shift);
    if ((b & 0x80) === 0) return { value: val, next: pos };
    shift += 7;
  }
  return null;
}

function decodeProtobufFields(buf) {
  const fields = [];
  let pos = 0;
  while (pos < buf.length) {
    const tagRes = decodeVarint(buf, pos);
    if (!tagRes) return null;
    pos = tagRes.next;
    const fieldNumber = Math.floor(tagRes.value / 8);
    const wireType = tagRes.value & 7;
    if (wireType === 2) {
      const lenRes = decodeVarint(buf, pos);
      if (!lenRes || pos + lenRes.value > buf.length) return null;
      pos = lenRes.next;
      const data = buf.subarray(pos, pos + lenRes.value);
      pos += lenRes.value;
      fields.push({ fieldNumber, wireType, data });
    } else if (wireType === 0) {
      const vRes = decodeVarint(buf, pos);
      if (!vRes) return null;
      pos = vRes.next;
      fields.push({ fieldNumber, wireType, value: vRes.value });
    } else if (wireType === 1) {
      if (pos + 8 > buf.length) return null;
      pos += 8;
    } else if (wireType === 5) {
      if (pos + 4 > buf.length) return null;
      pos += 4;
    } else {
      return null;
    }
  }
  return fields;
}

export function crxIdBytesToAppId(crxIdBytes) {
  if (!Buffer.isBuffer(crxIdBytes) || crxIdBytes.length !== 16) {
    throw new Error('CRX ID must be a 16-byte Buffer');
  }
  let out = '';
  for (let i = 0; i < 16; i += 1) {
    const b = crxIdBytes[i];
    out += String.fromCharCode(97 + ((b >> 4) & 0x0f));
    out += String.fromCharCode(97 + (b & 0x0f));
  }
  return out;
}

export function generateCrxKeyPair() {
  const { privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  return privateKey;
}

export function deriveCrxKeyInfo(privateKeyPem) {
  const keyObj = crypto.createPrivateKey(privateKeyPem);
  const pubKeyObj = crypto.createPublicKey(keyObj);
  const publicKeyDer = pubKeyObj.export({ type: 'spki', format: 'der' });
  const crxIdBytes = crypto.createHash('sha256').update(publicKeyDer).digest().subarray(0, 16);
  return {
    publicKeyDer,
    publicKeyBase64: publicKeyDer.toString('base64'),
    crxIdBytes,
    appId: crxIdBytesToAppId(crxIdBytes),
  };
}

export function loadCrxPrivateKey(rootDir, options = {}) {
  if (typeof options.privateKeyPem === 'string' && options.privateKeyPem.trim()) {
    return options.privateKeyPem.trim();
  }
  const envInline = process.env.CRX_PRIVATE_KEY;
  if (typeof envInline === 'string' && envInline.includes('PRIVATE KEY')) {
    return envInline.trim();
  }
  const candidates = [];
  if (options.keyPath) candidates.push(path.resolve(options.keyPath));
  if (process.env.CRX_KEY_PATH) candidates.push(path.resolve(process.env.CRX_KEY_PATH));
  if (rootDir) candidates.push(path.join(rootDir, '.crx-key.pem'));
  for (const p of candidates) {
    if (p && fs.existsSync(p)) {
      const content = fs.readFileSync(p, 'utf8').trim();
      if (content) return content;
    }
  }
  return null;
}

function buildSignedInput(signedHeaderData, zipBuffer) {
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32LE(signedHeaderData.length, 0);
  return Buffer.concat([CRX3_SIGNED_DATA_PREFIX, lenBuf, signedHeaderData, zipBuffer]);
}

export function packCrx3(zipBuffer, privateKeyPem) {
  const zip = Buffer.isBuffer(zipBuffer) ? zipBuffer : Buffer.from(zipBuffer);
  const info = deriveCrxKeyInfo(privateKeyPem);
  const signedHeaderData = encodeLengthDelimitedField(1, info.crxIdBytes);
  const signedInput = buildSignedInput(signedHeaderData, zip);
  const signature = crypto.sign('sha256', signedInput, privateKeyPem);

  const proof = Buffer.concat([
    encodeLengthDelimitedField(1, info.publicKeyDer),
    encodeLengthDelimitedField(2, signature),
  ]);
  const header = Buffer.concat([
    encodeLengthDelimitedField(2, proof),
    encodeLengthDelimitedField(10000, signedHeaderData),
  ]);

  const prefix = Buffer.alloc(12);
  CRX3_MAGIC.copy(prefix, 0);
  prefix.writeUInt32LE(CRX3_VERSION, 4);
  prefix.writeUInt32LE(header.length, 8);

  const crxBuffer = Buffer.concat([prefix, header, zip]);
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
    if (!Buffer.isBuffer(crxBuffer) || crxBuffer.length < 12) return { valid: false };
    if (!crxBuffer.subarray(0, 4).equals(CRX3_MAGIC)) return { valid: false };
    if (crxBuffer.readUInt32LE(4) !== CRX3_VERSION) return { valid: false };
    const headerLen = crxBuffer.readUInt32LE(8);
    if (12 + headerLen > crxBuffer.length) return { valid: false };

    const headerBuf = crxBuffer.subarray(12, 12 + headerLen);
    const zipBuffer = crxBuffer.subarray(12 + headerLen);
    const headerFields = decodeProtobufFields(headerBuf);
    if (!headerFields) return { valid: false };

    const signedDataField = headerFields.find((f) => f.fieldNumber === 10000 && f.wireType === 2);
    if (!signedDataField) return { valid: false };
    const signedHeaderData = signedDataField.data;
    const signedFields = decodeProtobufFields(signedHeaderData);
    if (!signedFields) return { valid: false };
    const crxIdField = signedFields.find((f) => f.fieldNumber === 1 && f.wireType === 2);
    if (!crxIdField || crxIdField.data.length !== 16) return { valid: false };
    const crxIdBytes = crxIdField.data;

    const proofs = headerFields.filter((f) => f.fieldNumber === 2 && f.wireType === 2);
    const signedInput = buildSignedInput(signedHeaderData, zipBuffer);

    for (const p of proofs) {
      const pFields = decodeProtobufFields(p.data);
      if (!pFields) continue;
      const pubField = pFields.find((f) => f.fieldNumber === 1 && f.wireType === 2);
      const sigField = pFields.find((f) => f.fieldNumber === 2 && f.wireType === 2);
      if (!pubField || !sigField) continue;
      const expectedCrxId = crypto.createHash('sha256').update(pubField.data).digest().subarray(0, 16);
      if (!expectedCrxId.equals(crxIdBytes)) continue;
      const pubKey = crypto.createPublicKey({ key: pubField.data, format: 'der', type: 'spki' });
      const ok = crypto.verify('sha256', signedInput, pubKey, sigField.data);
      if (ok) {
        return {
          valid: true,
          appId: crxIdBytesToAppId(crxIdBytes),
          publicKeyBase64: pubField.data.toString('base64'),
          zipBuffer,
        };
      }
    }
    return { valid: false };
  } catch {
    return { valid: false };
  }
}
