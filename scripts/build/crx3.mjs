/**
 * Zero-dependency CRX3 packager and cryptographic verifier using Node.js `node:crypto`.
 * Implements the official Chromium CRX3 format:
 *   magic ("Cr24") | version (uint32 LE = 3) | header_size (uint32 LE) | CrxFileHeader (protobuf) | zip_archive
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const CRX3_MAGIC = Buffer.from('Cr24', 'ascii');
const CRX3_VERSION = 3;
const CRX3_SIGNED_DATA_PREFIX = Buffer.from('CRX3 SignedData\0', 'ascii');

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

function decodeVarint(buf, offset) {
  let result = 0;
  let shift = 0;
  let pos = offset;
  while (pos < buf.length && shift <= 28) {
    const b = buf[pos++];
    result |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) return { value: result >>> 0, offset: pos };
    shift += 7;
  }
  throw new Error('Invalid protobuf varint in CRX3 header');
}

function encodeLengthDelimited(fieldNumber, payload) {
  const tag = encodeVarint((fieldNumber << 3) | 2);
  const len = encodeVarint(payload.length);
  return Buffer.concat([tag, len, payload]);
}

function parseProtoFields(buf) {
  const fields = [];
  let pos = 0;
  while (pos < buf.length) {
    const tagRes = decodeVarint(buf, pos);
    pos = tagRes.offset;
    const fieldNumber = tagRes.value >>> 3;
    const wireType = tagRes.value & 0x07;
    if (wireType === 2) {
      const lenRes = decodeVarint(buf, pos);
      pos = lenRes.offset;
      if (pos + lenRes.value > buf.length) {
        throw new Error(`Truncated protobuf field ${fieldNumber}`);
      }
      fields.push({ fieldNumber, wireType, value: buf.subarray(pos, pos + lenRes.value) });
      pos += lenRes.value;
    } else if (wireType === 0) {
      const valRes = decodeVarint(buf, pos);
      pos = valRes.offset;
      fields.push({ fieldNumber, wireType, value: valRes.value });
    } else {
      throw new Error(`Unsupported protobuf wire type ${wireType} in CRX3 header`);
    }
  }
  return fields;
}

/**
 * Converts the 16-byte CRX ID into the 32-character Chromium extension ID (`a`..`p` alphabet).
 */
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

/**
 * Generates a fresh RSA-2048 private key in PKCS#8 PEM format suitable for CRX3 signing.
 */
export function generateCrxKeyPair() {
  const { privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'der' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return privateKey;
}

/**
 * Derives the DER SPKI public key, base64 manifest `key`, 16-byte CRX ID, and 32-char Chromium App ID.
 */
export function deriveCrxKeyInfo(privateKeyPem) {
  if (!privateKeyPem || typeof privateKeyPem !== 'string') {
    throw new Error('Missing CRX private key PEM');
  }
  const privKeyObj = crypto.createPrivateKey(privateKeyPem);
  const pubKeyObj = crypto.createPublicKey(privKeyObj);
  const publicKeyDer = pubKeyObj.export({ type: 'spki', format: 'der' });
  const digest = crypto.createHash('sha256').update(publicKeyDer).digest();
  const crxIdBytes = digest.subarray(0, 16);
  return {
    publicKeyDer,
    publicKeyBase64: publicKeyDer.toString('base64'),
    crxIdBytes,
    appId: crxIdBytesToAppId(crxIdBytes),
  };
}

/**
 * Packages a ZIP buffer into a cryptographically signed CRX3 buffer.
 */
export function packCrx3(zipBuffer, privateKeyPem) {
  if (!Buffer.isBuffer(zipBuffer) || zipBuffer.length < 22) {
    throw new Error('zipBuffer must be a valid ZIP Buffer');
  }
  const { publicKeyDer, publicKeyBase64, crxIdBytes, appId } = deriveCrxKeyInfo(privateKeyPem);

  // SignedData { bytes crx_id = 1; }
  const signedHeaderData = encodeLengthDelimited(1, crxIdBytes);
  const signedHeaderLen = Buffer.alloc(4);
  signedHeaderLen.writeUInt32LE(signedHeaderData.length, 0);

  // Signature over "CRX3 SignedData\0" + uint32le(len(signedHeaderData)) + signedHeaderData + zip
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(CRX3_SIGNED_DATA_PREFIX);
  signer.update(signedHeaderLen);
  signer.update(signedHeaderData);
  signer.update(zipBuffer);
  const signature = signer.sign(privateKeyPem);

  // AsymmetricKeyProof { bytes public_key = 1; bytes signature = 2; }
  const keyProof = Buffer.concat([
    encodeLengthDelimited(1, publicKeyDer),
    encodeLengthDelimited(2, signature),
  ]);

  // CrxFileHeader { repeated AsymmetricKeyProof sha256_with_rsa = 2; bytes signed_header_data = 10000; }
  const crxHeader = Buffer.concat([
    encodeLengthDelimited(2, keyProof),
    encodeLengthDelimited(10000, signedHeaderData),
  ]);

  const prelude = Buffer.alloc(12);
  CRX3_MAGIC.copy(prelude, 0);
  prelude.writeUInt32LE(CRX3_VERSION, 4);
  prelude.writeUInt32LE(crxHeader.length, 8);

  const crxBuffer = Buffer.concat([prelude, crxHeader, zipBuffer]);
  const sha256 = crypto.createHash('sha256').update(crxBuffer).digest('hex');

  return { crxBuffer, appId, publicKeyBase64, sha256 };
}

/**
 * Parses and cryptographically verifies a CRX3 buffer.
 */
export function verifyCrx3(crxBuffer) {
  if (!Buffer.isBuffer(crxBuffer) || crxBuffer.length < 16) {
    return { valid: false, reason: 'Buffer too short' };
  }
  if (!crxBuffer.subarray(0, 4).equals(CRX3_MAGIC)) {
    return { valid: false, reason: 'Invalid CRX3 magic' };
  }
  const version = crxBuffer.readUInt32LE(4);
  if (version !== CRX3_VERSION) {
    return { valid: false, reason: `Unsupported CRX version ${version}` };
  }
  const headerLen = crxBuffer.readUInt32LE(8);
  if (12 + headerLen > crxBuffer.length) {
    return { valid: false, reason: 'Truncated CRX3 header' };
  }

  const headerBuf = crxBuffer.subarray(12, 12 + headerLen);
  const zipBuffer = crxBuffer.subarray(12 + headerLen);

  let headerFields;
  try {
    headerFields = parseProtoFields(headerBuf);
  } catch (err) {
    return { valid: false, reason: err.message };
  }

  const signedHeaderField = headerFields.find((f) => f.fieldNumber === 10000 && f.wireType === 2);
  const rsaProofFields = headerFields.filter((f) => f.fieldNumber === 2 && f.wireType === 2);
  if (!signedHeaderField || rsaProofFields.length === 0) {
    return { valid: false, reason: 'Missing signed_header_data or sha256_with_rsa proof' };
  }

  const signedHeaderData = signedHeaderField.value;
  let signedDataFields;
  try {
    signedDataFields = parseProtoFields(signedHeaderData);
  } catch (err) {
    return { valid: false, reason: err.message };
  }
  const crxIdField = signedDataFields.find((f) => f.fieldNumber === 1 && f.wireType === 2);
  if (!crxIdField || crxIdField.value.length !== 16) {
    return { valid: false, reason: 'Missing or invalid crx_id' };
  }
  const crxIdBytes = crxIdField.value;

  const signedHeaderLen = Buffer.alloc(4);
  signedHeaderLen.writeUInt32LE(signedHeaderData.length, 0);

  let matchedKeyDer = null;
  for (const proofField of rsaProofFields) {
    let proofFields;
    try {
      proofFields = parseProtoFields(proofField.value);
    } catch {
      continue;
    }
    const pubField = proofFields.find((f) => f.fieldNumber === 1 && f.wireType === 2);
    const sigField = proofFields.find((f) => f.fieldNumber === 2 && f.wireType === 2);
    if (!pubField || !sigField) continue;

    const derivedId = crypto.createHash('sha256').update(pubField.value).digest().subarray(0, 16);
    if (!derivedId.equals(crxIdBytes)) continue;

    try {
      const pubKey = crypto.createPublicKey({ key: pubField.value, format: 'der', type: 'spki' });
      const verifier = crypto.createVerify('RSA-SHA256');
      verifier.update(CRX3_SIGNED_DATA_PREFIX);
      verifier.update(signedHeaderLen);
      verifier.update(signedHeaderData);
      verifier.update(zipBuffer);
      if (verifier.verify(pubKey, sigField.value)) {
        matchedKeyDer = pubField.value;
        break;
      }
    } catch {
      // Try next proof
    }
  }

  if (!matchedKeyDer) {
    return { valid: false, reason: 'Signature verification failed' };
  }

  return {
    valid: true,
    appId: crxIdBytesToAppId(crxIdBytes),
    publicKeyBase64: matchedKeyDer.toString('base64'),
    zipBuffer,
  };
}

/**
 * Loads a CRX3 RSA private key PEM from options, environment, or `<rootDir>/.crx-key.pem`.
 * Returns null if no signing key is configured.
 */
export function loadCrxPrivateKey(rootDir, opts = {}) {
  const inline = opts.privateKeyPem || process.env.YTHO_CRX_PRIVATE_KEY || process.env.CRX_PRIVATE_KEY || '';
  if (inline.trim()) {
    return inline.includes('\\n') && !inline.includes('\n') ? inline.replace(/\\n/g, '\n') : inline;
  }
  const keyPath = opts.keyPath || process.env.YTHO_CRX_KEY_PATH || path.join(rootDir, '.crx-key.pem');
  if (keyPath && fs.existsSync(keyPath)) {
    const raw = fs.readFileSync(keyPath, 'utf8').trim();
    if (raw) return raw;
  }
  return null;
}
