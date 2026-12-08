#!/usr/bin/env node
/**
 * Build & sign experimental Android system-wide audio APK:
 *   release/ClearSpeech-Local-0.2.1-android.apk
 * Uses Android SDK 34 + Build-Tools 35.0.0 + Java 17 + ORT Android 1.22.0.
 */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const VERSION = pkg.version;

const JAVAC = '/usr/lib/jvm/java-17-openjdk/bin/javac';
const KEYTOOL = '/usr/lib/jvm/java-17-openjdk/bin/keytool';
const SDK_ROOT = '/home/medbr/Android/Sdk';
const BT = path.join(SDK_ROOT, 'build-tools/35.0.0');
const ANDROID_JAR = path.join(SDK_ROOT, 'platforms/android-34/android.jar');
const AAPT2 = path.join(BT, 'aapt2');
const D8 = path.join(BT, 'd8');
const ZIPALIGN = path.join(BT, 'zipalign');
const APKSIGNER = path.join(BT, 'apksigner');

const ORT_DIR = path.join(ROOT, '.native-cache/ort-android-1.22.0');
const ORT_JAR = path.join(ORT_DIR, 'classes.jar');

for (const req of [JAVAC, ANDROID_JAR, AAPT2, D8, ZIPALIGN, APKSIGNER, ORT_JAR]) {
  if (!fs.existsSync(req)) {
    throw new Error(`Missing Android build dependency: ${req}`);
  }
}

const appDir = path.join(ROOT, 'android-app');
const buildDir = path.join(appDir, 'build');
fs.rmSync(buildDir, { recursive: true, force: true });
fs.mkdirSync(path.join(buildDir, 'compiled_res'), { recursive: true });
fs.mkdirSync(path.join(buildDir, 'gen'), { recursive: true });
fs.mkdirSync(path.join(buildDir, 'classes'), { recursive: true });
fs.mkdirSync(path.join(buildDir, 'dex'), { recursive: true });

// Ensure launcher icon exists in res/drawable
const drawableDir = path.join(appDir, 'res/drawable');
fs.mkdirSync(drawableDir, { recursive: true });
fs.copyFileSync(path.join(ROOT, 'public/icons/icon128.png'), path.join(drawableDir, 'ic_launcher.png'));

// 1. Compile resources with aapt2
execFileSync(AAPT2, ['compile', '--dir', path.join(appDir, 'res'), '-o', path.join(buildDir, 'res.zip')], {
  stdio: 'inherit',
});

const linkedApk = path.join(buildDir, 'linked.apk');
execFileSync(
  AAPT2,
  [
    'link',
    '-o',
    linkedApk,
    '-I',
    ANDROID_JAR,
    '--manifest',
    path.join(appDir, 'AndroidManifest.xml'),
    '--java',
    path.join(buildDir, 'gen'),
    '--min-sdk-version',
    '29',
    '--target-sdk-version',
    '34',
    path.join(buildDir, 'res.zip'),
  ],
  { stdio: 'inherit' }
);

// 2. Compile Java sources (Java 17 -> bytecode 11 for d8)
const javaFiles = [
  path.join(buildDir, 'gen/io/github/medmaker17/clearspeech/R.java'),
  path.join(appDir, 'src/io/github/medmaker17/clearspeech/OnnxSpeechEngine.java'),
  path.join(appDir, 'src/io/github/medmaker17/clearspeech/CaptureService.java'),
  path.join(appDir, 'src/io/github/medmaker17/clearspeech/MainActivity.java'),
];
execFileSync(
  JAVAC,
  [
    '--release',
    '11',
    '-cp',
    `${ANDROID_JAR}:${ORT_JAR}`,
    '-d',
    path.join(buildDir, 'classes'),
    ...javaFiles,
  ],
  { stdio: 'inherit' }
);

// 3. Convert classes + ORT Android classes.jar to DEX via d8
const classFiles = [];
const walk = (d) => {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p);
    else if (e.name.endsWith('.class')) classFiles.push(p);
  }
};
walk(path.join(buildDir, 'classes'));

execFileSync(
  D8,
  [
    '--min-api',
    '29',
    '--lib',
    ANDROID_JAR,
    '--output',
    path.join(buildDir, 'dex'),
    ...classFiles,
    ORT_JAR,
  ],
  { stdio: 'inherit' }
);

// 4. Assemble APK (classes.dex + assets/{models,licenses} + lib/{arm64-v8a,armeabi-v7a})
const stageDir = path.join(buildDir, 'apk_stage');
fs.mkdirSync(path.join(stageDir, 'assets/models'), { recursive: true });
fs.mkdirSync(path.join(stageDir, 'assets/licenses'), { recursive: true });
fs.mkdirSync(path.join(stageDir, 'lib/arm64-v8a'), { recursive: true });
fs.mkdirSync(path.join(stageDir, 'lib/armeabi-v7a'), { recursive: true });

execFileSync('unzip', ['-q', linkedApk, '-d', stageDir], { stdio: 'inherit' });
fs.copyFileSync(path.join(buildDir, 'dex/classes.dex'), path.join(stageDir, 'classes.dex'));
for (const m of ['fastenhancer_t.onnx', 'fastenhancer_s.onnx', 'gtcrn_simple.onnx']) {
  fs.copyFileSync(path.join(ROOT, 'models/permissive', m), path.join(stageDir, 'assets/models', m));
}
const ortThirdParty = path.join(ROOT, '.native-cache/ort-1.22.0/notices/ThirdPartyNotices.txt');
if (!fs.existsSync(ortThirdParty)) {
  throw new Error(`Missing ORT notices: ${ortThirdParty}. Run: python3 scripts/fetch_native_deps.py`);
}
fs.copyFileSync(path.join(ROOT, 'LICENSE'), path.join(stageDir, 'assets/LICENSE'));
fs.copyFileSync(path.join(ROOT, 'THIRD_PARTY_NOTICES.md'), path.join(stageDir, 'assets/THIRD_PARTY_NOTICES.md'));
fs.copyFileSync(path.join(ROOT, 'licenses/MIT-FastEnhancer.txt'), path.join(stageDir, 'assets/licenses/MIT-FastEnhancer.txt'));
fs.copyFileSync(path.join(ROOT, 'licenses/MIT-GTCRN.txt'), path.join(stageDir, 'assets/licenses/MIT-GTCRN.txt'));
fs.copyFileSync(path.join(ROOT, 'licenses/MIT-onnxruntime.txt'), path.join(stageDir, 'assets/licenses/MIT-onnxruntime.txt'));
fs.copyFileSync(ortThirdParty, path.join(stageDir, 'assets/licenses/ORT-ThirdPartyNotices.txt'));
fs.copyFileSync(
  path.join(ORT_DIR, 'jni/arm64-v8a/libonnxruntime.so'),
  path.join(stageDir, 'lib/arm64-v8a/libonnxruntime.so')
);
fs.copyFileSync(
  path.join(ORT_DIR, 'jni/armeabi-v7a/libonnxruntime.so'),
  path.join(stageDir, 'lib/armeabi-v7a/libonnxruntime.so')
);

const unsignedApk = path.join(buildDir, 'unsigned.apk');
const alignedApk = path.join(buildDir, 'aligned.apk');
execFileSync('zip', ['-qr', unsignedApk, '.'], { cwd: stageDir, stdio: 'inherit' });
execFileSync(ZIPALIGN, ['-f', '-p', '4', unsignedApk, alignedApk], { stdio: 'inherit' });

// 5. Sign APK with local gitignored keystore
const releaseDir = path.join(ROOT, 'release');
fs.mkdirSync(releaseDir, { recursive: true });
const keystore = path.join(releaseDir, '.android-release.keystore');
if (!fs.existsSync(keystore)) {
  execFileSync(
    KEYTOOL,
    [
      '-genkeypair',
      '-v',
      '-keystore',
      keystore,
      '-alias',
      'clearspeech',
      '-keyalg',
      'RSA',
      '-keysize',
      '2048',
      '-validity',
      '10000',
      '-storepass',
      'clearspeech123',
      '-keypass',
      'clearspeech123',
      '-dname',
      'CN=ClearSpeech Local,O=OpenSource,C=US',
    ],
    { stdio: 'inherit' }
  );
}

const outApk = path.join(releaseDir, `ClearSpeech-Local-${VERSION}-android.apk`);
fs.rmSync(outApk, { force: true });
execFileSync(
  APKSIGNER,
  [
    'sign',
    '--ks',
    keystore,
    '--ks-key-alias',
    'clearspeech',
    '--ks-pass',
    'pass:clearspeech123',
    '--key-pass',
    'pass:clearspeech123',
    '--out',
    outApk,
    alignedApk,
  ],
  { stdio: 'inherit' }
);

execFileSync(APKSIGNER, ['verify', '--verbose', outApk], { stdio: 'inherit' });
const apkContents = execFileSync('unzip', ['-Z1', outApk], { encoding: 'utf8' });
for (const requiredNotice of [
  'assets/LICENSE',
  'assets/THIRD_PARTY_NOTICES.md',
  'assets/licenses/MIT-FastEnhancer.txt',
  'assets/licenses/MIT-GTCRN.txt',
  'assets/licenses/MIT-onnxruntime.txt',
  'assets/licenses/ORT-ThirdPartyNotices.txt',
]) {
  if (!apkContents.includes(requiredNotice)) {
    throw new Error(`APK missing required license/notice entry: ${requiredNotice}`);
  }
}
const sha = crypto.createHash('sha256').update(fs.readFileSync(outApk)).digest('hex');
console.log(`[ANDROID APK OK] ${outApk} (${(fs.statSync(outApk).size / 1048576).toFixed(2)} MB) | sha256=${sha}`);
