/**
 * Zero-dependency Chromium CRX3 key generator, packager, and signature verifier.
 * Implements Google's CRX3 binary container & CrxFileHeader protobuf format using node:crypto.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const CRX3_MAGIC = Buffer.from('Cr24', 'ascii');
const CRX3_SIGNED_DATA_PREFIX = Buffer.from('CRX3 SignedData\x00', 'utf8');

function encodeVarint(num) {
  const bytes = [];
  let v = num >>> 0;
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
    const byte = buf[pos++];
    result |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return { value: result >>> 0, nextOffset: pos };
    }
    shift += 7;
    if (shift > 35) throw new Error('Malformed CRX3 protobuf varint');
  }
  throw new Error('Truncated CRX3 protobuf varint');
}

function encodeBytesField(fieldNumber, payload) {
  const tag = (fieldNumber << 3) | 2;
  return Buffer.concat([encodeVarint(tag), encodeVarint(payload.length), payload]);
}

function parseProtoFields(buf) {
  const fields = [];
  let offset = 0;
  while (offset < buf.length) {
    const tagInfo = decodeVarint(buf, offset);
    offset = tagInfo.nextOffset;
    const fieldNumber = tagInfo.value >>> 3;
    const wireType = tagInfo.value & 0x07;
    if (wireType === 0) {
      const valInfo = decodeVarint(buf, offset);
      offset = valInfo.nextOffset;
      fields.push({ fieldNumber, wireType, value: valInfo.value });
    } else if (wireType === 2) {
      const lenInfo = decodeVarint(buf, offset);
      offset = lenInfo.nextOffset;
      const end = offset + lenInfo.value;
      if (end > buf.length) throw new Error('Truncated CRX3 protobuf length-delimited field');
      fields.push({ fieldNumber, wireType, data: buf.subarray(offset, end) });
      offset = end;
    } else if (wireType === 5) {
      offset += 4;
    } else if (wireType === 1) {
      offset += 8;
    } else {
      throw new Error(`Unsupported CRX3 protobuf wire type ${wireType}`);
    }
  }
  return fields;
}

export function crxIdBytesToAppId(crxIdBytes) {
  if (!crxIdBytes || crxIdBytes.length !== 16) {
    throw new Error('CRX ID buffer must be 16 bytes');
  }
  let out = '';
  for (let i = 0; i < 16; i++) {
    const byte = crxIdBytes[i];
    out += String.fromCharCode(97 + ((byte >>> 4) & 0x0f));
    out += String.fromCharCode(97 + (byte & 0x0f));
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
  const pubKeyObj = crypto.createPublicKey(privateKeyPem);
  const publicKeyDer = pubKeyObj.export({ type: 'spki', format: 'der' });
  const digest = crypto.createHash('sha256').update(publicKeyDer).digest();
  const crxIdBytes = Buffer.from(digest.subarray(0, 16));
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
  if (typeof process.env.CRX_PRIVATE_KEY === 'string' && process.env.CRX_PRIVATE_KEY.trim()) {
    return process.env.CRX_PRIVATE_KEY.trim();
  }
  const candidate = options.keyPath
    ? path.resolve(options.keyPath)
    : path.join(rootDir, '.crx-key.pem');
  if (fs.existsSync(candidate)) {
    const raw = fs.readFileSync(candidate, 'utf8').trim();
    if (raw) return raw;
  }
  return null;
}

function buildSigningPayload(signedHeaderData, zipBuffer) {
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32LE(signedHeaderData.length, 0);
  return Buffer.concat([CRX3_SIGNED_DATA_PREFIX, lenBuf, signedHeaderData, zipBuffer]);
}

export function packCrx3(zipBuffer, privateKeyPem) {
  if (!Buffer.isBuffer(zipBuffer) || zipBuffer.length === 0) {
    throw new Error('packCrx3 requires a non-empty ZIP Buffer');
  }
  const { publicKeyDer, publicKeyBase64, crxIdBytes, appId } = deriveCrxKeyInfo(privateKeyPem);

  // SignedData message: field 1 = crx_id (16 bytes)
  const signedHeaderData = encodeBytesField(1, crxIdBytes);

  const signer = crypto.createSign('RSA-SHA256');
  signer.update(buildSigningPayload(signedHeaderData, zipBuffer));
  signer.end();
  const signature = signer.sign(privateKeyPem);

  // AsymmetricKeyProof message: field 1 = public_key, field 2 = signature
  const rsaProof = Buffer.concat([
    encodeBytesField(1, publicKeyDer),
    encodeBytesField(2, signature),
  ]);

  // CrxFileHeader message: field 2 = sha256_with_rsa, field 10000 = signed_header_data
  const fileHeader = Buffer.concat([
    encodeBytesField(2, rsaProof),
    encodeBytesField(10000, signedHeaderData),
  ]);

  const prefix = Buffer.alloc(12);
  CRX3_MAGIC.copy(prefix, 0);
  prefix.writeUInt32LE(3, 4);
  prefix.writeUInt32LE(fileHeader.length, 8);

  const crxBuffer = Buffer.concat([prefix, fileHeader, zipBuffer]);
  const sha256 = crypto.createHash('sha256').update(crxBuffer).digest('hex');

  return {
    crxBuffer,
    appId,
    sha256,
    publicKeyBase64,
  };
}

export function verifyCrx3(crxBuffer) {
  const invalid = { valid: false, appId: null, publicKeyBase64: null, zipBuffer: null };
  try {
    if (!Buffer.isBuffer(crxBuffer) || crxBuffer.length < 16) return invalid;
    if (!crxBuffer.subarray(0, 4).equals(CRX3_MAGIC)) return invalid;
    if (crxBuffer.readUInt32LE(4) !== 3) return invalid;

    const headerLen = crxBuffer.readUInt32LE(8);
    if (12 + headerLen > crxBuffer.length) return invalid;

    const headerBuf = crxBuffer.subarray(12, 12 + headerLen);
    const zipBuffer = crxBuffer.subarray(12 + headerLen);
    const topFields = parseProtoFields(headerBuf);

    const signedDataField = topFields.find((f) => f.fieldNumber === 10000 && f.wireType === 2);
    if (!signedDataField) return invalid;
    const signedHeaderData = signedDataField.data;
    const signedSubFields = parseProtoFields(signedHeaderData);
    const crxIdField = signedSubFields.find((f) => f.fieldNumber === 1 && f.wireType === 2);
    if (!crxIdField || crxIdField.data.length !== 16) return invalid;

    const rsaProofFields = topFields.filter((f) => f.fieldNumber === 2 && f.wireType === 2);
    if (rsaProofFields.length === 0) return invalid;

    const payloadToVerify = buildSigningPayload(signedHeaderData, zipBuffer);

    for (const proofField of rsaProofFields) {
      const sub = parseProtoFields(proofField.data);
      const pubField = sub.find((f) => f.fieldNumber === 1 && f.wireType === 2);
      const sigField = sub.find((f) => f.fieldNumber === 2 && f.wireType === 2);
      if (!pubField || !sigField) continue;

      const expectedCrxId = crypto.createHash('sha256').update(pubField.data).digest().subarray(0, 16);
      if (!expectedCrxId.equals(crxIdField.data)) continue;

      const pubKeyObj = crypto.createPublicKey({ key: pubField.data, format: 'der', type: 'spki' });
      const verifier = crypto.createVerify('RSA-SHA256');
      verifier.update(payloadToVerify);
      verifier.end();
      if (verifier.verify(pubKeyObj, sigField.data)) {
        return {
          valid: true,
          appId: crxIdBytesToAppId(crxIdField.data),
          publicKeyBase64: pubField.data.toString('base64'),
          zipBuffer,
        };
      }
    }
    return invalid;
  } catch {
    return invalid;
  }
}
