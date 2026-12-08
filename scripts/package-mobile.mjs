#!/usr/bin/env node
/**
 * Package mobile builds into ready-to-install Android archives:
 *   - release/clearspeech-local-mobile-chromium-v0.2.0.zip (root manifest.json)
 *   - release/clearspeech-local-mobile-chromium-v0.2.0.crx (CRX3 signed with local gitignored RSA-2048 key)
 *   - release/clearspeech-local-mobile-firefox-v0.2.0.xpi  (unsigned MV3 XPI with root manifest.json)
 *   - release/SHA256SUMS-mobile.txt
 */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const MOBILE_VERSION = pkg.version;

execFileSync('node', [path.join(ROOT, 'scripts/build-mobile.mjs')], { stdio: 'inherit' });

const releaseDir = path.join(ROOT, 'release');
fs.mkdirSync(releaseDir, { recursive: true });

function encodeVarint(value) {
  const bytes = [];
  let v = value >>> 0;
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  bytes.push(v);
  return Buffer.from(bytes);
}

function pbFieldBytes(fieldNum, buf) {
  const tag = encodeVarint((fieldNum << 3) | 2);
  const len = encodeVarint(buf.length);
  return Buffer.concat([tag, len, buf]);
}

function getOrCreateSigningKey(pemPath) {
  if (fs.existsSync(pemPath)) {
    const privPem = fs.readFileSync(pemPath, 'utf8');
    const privKey = crypto.createPrivateKey(privPem);
    const pubDer = crypto.createPublicKey(privKey).export({ type: 'spki', format: 'der' });
    return { privKey, pubDer };
  }
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicExponent: 65537,
  });
  fs.writeFileSync(pemPath, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  const pubDer = publicKey.export({ type: 'spki', format: 'der' });
  return { privKey: privateKey, pubDer };
}

/**
 * Build a spec-compliant CRX3 archive:
 *   "Cr24" (4B) | version=3 (4B LE) | header_len (4B LE) | CrxFileHeader | ZIP
 * SignedData (field 1 of SignedData): crx_id (first 16 bytes of sha256(spki))
 * Signed input: "CRX3 SignedData\x00" + uint32le(signedData.length) + signedData + zipBytes
 */
function buildCrx3(zipBytes, keyPemPath) {
  const { privKey, pubDer } = getOrCreateSigningKey(keyPemPath);
  const crxId = crypto.createHash('sha256').update(pubDer).digest().subarray(0, 16);
  const signedData = pbFieldBytes(1, crxId);

  const prefix = Buffer.from('CRX3 SignedData\x00', 'ascii');
  const signedLen = Buffer.alloc(4);
  signedLen.writeUInt32LE(signedData.length, 0);

  const signer = crypto.createSign('RSA-SHA256');
  signer.update(prefix);
  signer.update(signedLen);
  signer.update(signedData);
  signer.update(zipBytes);
  const signature = signer.sign(privKey);

  // AsymmetricKeyProof { public_key = 1, signature = 2 }
  const proof = Buffer.concat([pbFieldBytes(1, pubDer), pbFieldBytes(2, signature)]);
  // CrxFileHeader { sha256_with_rsa = 2 (repeated), signed_header_data = 10000 }
  const header = Buffer.concat([pbFieldBytes(2, proof), pbFieldBytes(10000, signedData)]);

  const preamble = Buffer.alloc(12);
  preamble.write('Cr24', 0, 4, 'ascii');
  preamble.writeUInt32LE(3, 4);
  preamble.writeUInt32LE(header.length, 8);

  return Buffer.concat([preamble, header, zipBytes]);
}

const chromDir = path.join(ROOT, 'dist-mobile-chromium');
const ffDir = path.join(ROOT, 'dist-mobile-firefox');

const chromZipName = `clearspeech-local-mobile-chromium-v${MOBILE_VERSION}.zip`;
const chromCrxName = `clearspeech-local-mobile-chromium-v${MOBILE_VERSION}.crx`;
const ffDevZipName = `clearspeech-local-mobile-firefox-v${MOBILE_VERSION}-unsigned-dev.zip`;

const chromZipPath = path.join(releaseDir, chromZipName);
const chromCrxPath = path.join(releaseDir, chromCrxName);
const ffDevZipPath = path.join(releaseDir, ffDevZipName);
const keyPemPath = path.join(releaseDir, '.mobile-crx-key.pem');

fs.rmSync(chromZipPath, { force: true });
fs.rmSync(chromCrxPath, { force: true });
fs.rmSync(ffDevZipPath, { force: true });
fs.rmSync(path.join(releaseDir, `clearspeech-local-mobile-firefox-v${MOBILE_VERSION}.xpi`), { force: true });

execFileSync('zip', ['-qr', chromZipPath, '.'], { cwd: chromDir, stdio: 'inherit' });
const zipBytes = fs.readFileSync(chromZipPath);
fs.writeFileSync(chromCrxPath, buildCrx3(zipBytes, keyPemPath));

execFileSync('zip', ['-qr', ffDevZipPath, '.'], { cwd: ffDir, stdio: 'inherit' });

const sums = [chromZipName, chromCrxName, ffDevZipName].map((name) => {
  const h = crypto.createHash('sha256').update(fs.readFileSync(path.join(releaseDir, name))).digest('hex');
  return `${h}  ${name}`;
});
fs.writeFileSync(path.join(releaseDir, 'SHA256SUMS-mobile.txt'), sums.join('\n') + '\n', 'utf8');

console.log('[MOBILE PACKAGE OK]');
for (const line of sums) {
  console.log(' ', line);
}
