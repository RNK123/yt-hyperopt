import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const CRX3_MAGIC = Buffer.from('Cr24', 'ascii');
const CRX3_SIGNED_DATA_PREFIX = Buffer.from('CRX3 SignedData\x00', 'ascii');
const APP_ID_ALPHABET = 'abcdefghijklmnop';

function encodeVarint(n) {
  const bytes = [];
  let v = n >>> 0;
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  bytes.push(v);
  return Buffer.from(bytes);
}

function decodeVarint(buf, offset) {
  let result = 0;
  let shift = 0;
  let pos = offset;
  while (pos < buf.length) {
    const b = buf[pos++];
    result |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) return { value: result >>> 0, nextOffset: pos };
    shift += 7;
    if (shift > 35) throw new Error('Varint overflow');
  }
  throw new Error('Truncated varint');
}

function encodeLengthDelimited(fieldNum, payload) {
  const tag = encodeVarint((fieldNum << 3) | 2);
  const len = encodeVarint(payload.length);
  return Buffer.concat([tag, len, payload]);
}

function parseProtoFields(buf) {
  const fields = [];
  let pos = 0;
  while (pos < buf.length) {
    const { value: tag, nextOffset } = decodeVarint(buf, pos);
    pos = nextOffset;
    const fieldNum = tag >>> 3;
    const wireType = tag & 0x07;
    if (wireType === 2) {
      const { value: len, nextOffset: dataStart } = decodeVarint(buf, pos);
      const dataEnd = dataStart + len;
      if (dataEnd > buf.length) throw new Error('Truncated protobuf field');
      fields.push({ fieldNum, wireType, data: buf.subarray(dataStart, dataEnd) });
      pos = dataEnd;
    } else if (wireType === 0) {
      const { value, nextOffset: next } = decodeVarint(buf, pos);
      fields.push({ fieldNum, wireType, value });
      pos = next;
    } else {
      throw new Error(`Unsupported protobuf wireType ${wireType}`);
    }
  }
  return fields;
}

export function generateCrxKeyPair() {
  const { privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  return privateKey;
}

export function loadCrxPrivateKey(rootDir, options = {}) {
  if (typeof options.privateKeyPem === 'string' && options.privateKeyPem.includes('PRIVATE KEY')) {
    return options.privateKeyPem;
  }
  if (options.keyPath) {
    const resolved = path.resolve(options.keyPath);
    if (fs.existsSync(resolved)) return fs.readFileSync(resolved, 'utf8');
  }
  if (typeof process.env.CRX_PRIVATE_KEY === 'string' && process.env.CRX_PRIVATE_KEY.includes('PRIVATE KEY')) {
    return process.env.CRX_PRIVATE_KEY;
  }
  const defaultPath = path.join(rootDir, '.crx-key.pem');
  if (fs.existsSync(defaultPath)) {
    return fs.readFileSync(defaultPath, 'utf8');
  }
  return null;
}

export function crxIdBytesToAppId(crxIdBytes) {
  let out = '';
  for (let i = 0; i < 16 && i < crxIdBytes.length; i++) {
    const b = crxIdBytes[i];
    out += APP_ID_ALPHABET[(b >>> 4) & 0x0f] + APP_ID_ALPHABET[b & 0x0f];
  }
  return out;
}

export function deriveCrxKeyInfo(privateKeyPem) {
  const privKey = crypto.createPrivateKey(privateKeyPem);
  const pubKey = crypto.createPublicKey(privKey);
  const publicKeyDer = pubKey.export({ type: 'spki', format: 'der' });
  const digest = crypto.createHash('sha256').update(publicKeyDer).digest();
  const crxIdBytes = digest.subarray(0, 16);
  return {
    publicKeyDer,
    publicKeyBase64: publicKeyDer.toString('base64'),
    crxIdBytes,
    appId: crxIdBytesToAppId(crxIdBytes),
  };
}

function buildSignedContent(signedHeaderData, zipBuffer) {
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32LE(signedHeaderData.length, 0);
  return Buffer.concat([CRX3_SIGNED_DATA_PREFIX, lenBuf, signedHeaderData, zipBuffer]);
}

export function packCrx3(zipBuffer, privateKeyPem) {
  const zipBuf = Buffer.isBuffer(zipBuffer) ? zipBuffer : Buffer.from(zipBuffer);
  const keyInfo = deriveCrxKeyInfo(privateKeyPem);

  // SignedData { bytes crx_id = 1; }
  const signedHeaderData = encodeLengthDelimited(1, keyInfo.crxIdBytes);

  const signer = crypto.createSign('RSA-SHA256');
  signer.update(buildSignedContent(signedHeaderData, zipBuf));
  signer.end();
  const signature = signer.sign(privateKeyPem);

  // AsymmetricKeyProof { bytes public_key = 1; bytes signature = 2; }
  const proof = Buffer.concat([
    encodeLengthDelimited(1, keyInfo.publicKeyDer),
    encodeLengthDelimited(2, signature),
  ]);

  // CrxFileHeader { repeated AsymmetricKeyProof sha256_with_rsa = 2; bytes signed_header_data = 10000; }
  const header = Buffer.concat([
    encodeLengthDelimited(2, proof),
    encodeLengthDelimited(10000, signedHeaderData),
  ]);

  const versionBuf = Buffer.alloc(4);
  versionBuf.writeUInt32LE(3, 0);
  const headerLenBuf = Buffer.alloc(4);
  headerLenBuf.writeUInt32LE(header.length, 0);

  const crxBuffer = Buffer.concat([CRX3_MAGIC, versionBuf, headerLenBuf, header, zipBuf]);
  const sha256 = crypto.createHash('sha256').update(crxBuffer).digest('hex');

  return {
    crxBuffer,
    appId: keyInfo.appId,
    publicKeyBase64: keyInfo.publicKeyBase64,
    sha256,
  };
}

export function verifyCrx3(crxBuffer) {
  try {
    const buf = Buffer.isBuffer(crxBuffer) ? crxBuffer : Buffer.from(crxBuffer);
    if (buf.length < 12 || !buf.subarray(0, 4).equals(CRX3_MAGIC)) {
      return { valid: false };
    }
    const version = buf.readUInt32LE(4);
    if (version !== 3) return { valid: false };
    const headerLen = buf.readUInt32LE(8);
    if (12 + headerLen > buf.length) return { valid: false };

    const headerBuf = buf.subarray(12, 12 + headerLen);
    const zipBuffer = buf.subarray(12 + headerLen);
    const headerFields = parseProtoFields(headerBuf);

    const signedDataField = headerFields.find((f) => f.fieldNum === 10000 && f.wireType === 2);
    const proofFields = headerFields.filter((f) => f.fieldNum === 2 && f.wireType === 2);
    if (!signedDataField || proofFields.length === 0) return { valid: false };

    const signedHeaderData = signedDataField.data;
    const sdInner = parseProtoFields(signedHeaderData);
    const crxIdField = sdInner.find((f) => f.fieldNum === 1 && f.wireType === 2);
    if (!crxIdField || crxIdField.data.length !== 16) return { valid: false };

    const expectedAppId = crxIdBytesToAppId(crxIdField.data);
    const signedContent = buildSignedContent(signedHeaderData, zipBuffer);

    for (const pf of proofFields) {
      const inner = parseProtoFields(pf.data);
      const pkField = inner.find((f) => f.fieldNum === 1 && f.wireType === 2);
      const sigField = inner.find((f) => f.fieldNum === 2 && f.wireType === 2);
      if (!pkField || !sigField) continue;

      const pkDigest = crypto.createHash('sha256').update(pkField.data).digest().subarray(0, 16);
      if (!pkDigest.equals(crxIdField.data)) continue;

      const pubKey = crypto.createPublicKey({ key: pkField.data, format: 'der', type: 'spki' });
      const verifier = crypto.createVerify('RSA-SHA256');
      verifier.update(signedContent);
      verifier.end();
      if (verifier.verify(pubKey, sigField.data)) {
        return {
          valid: true,
          appId: expectedAppId,
          publicKeyBase64: pkField.data.toString('base64'),
          zipBuffer,
        };
      }
    }
    return { valid: false };
  } catch {
    return { valid: false };
  }
}
