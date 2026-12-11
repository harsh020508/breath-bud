// Build step: copy the AudioWorklet module and compile + copy the WASM binary.
// The worklet is a plain ES module in src/audio/ so Vitest can import and test it;
// the browser needs it served as a static file, so it is copied to public/.
import { copyFileSync, mkdirSync, statSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { makeIcons } from './make-icons.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const webDir = join(here, '..');
const repoDir = join(webDir, '..');

const skipWasm = process.argv.includes('--no-wasm') || process.env.BREATHBUD_SKIP_WASM === '1';

function log(msg) {
  console.log(`[prepare] ${msg}`);
}

// 1. worklet
mkdirSync(join(webDir, 'public', 'worklet'), { recursive: true });
copyFileSync(
  join(webDir, 'src', 'audio', 'breathbud-worklet.js'),
  join(webDir, 'public', 'worklet', 'breathbud-worklet.js'),
);
log('worklet copied to public/worklet/breathbud-worklet.js');

// 2. icons
makeIcons(join(webDir, 'public', 'icons'));
log('icons written to public/icons');

// 3. wasm
const wasmDir = join(webDir, 'public', 'wasm');
const wasmOut = join(wasmDir, 'breathbud_wasm.wasm');
const builtWasm = join(repoDir, 'target', 'wasm32-unknown-unknown', 'release', 'breathbud_wasm.wasm');

if (skipWasm) {
  if (!existsSync(wasmOut)) {
    console.error('[prepare] BREATHBUD_SKIP_WASM=1 but public/wasm/breathbud_wasm.wasm is missing');
    process.exit(1);
  }
  log('wasm build skipped, using the existing public/wasm/breathbud_wasm.wasm');
} else {
  const toolchain =
    process.env.BREATHBUD_TOOLCHAIN ?? (process.platform === 'win32' ? 'stable-x86_64-pc-windows-gnu' : '');
  const args = [
    ...(toolchain ? [`+${toolchain}`] : []),
    'build',
    '-p',
    'breathbud-wasm',
    '--target',
    'wasm32-unknown-unknown',
    '--release',
  ];
  log(`cargo ${args.join(' ')}`);
  const res = spawnSync('cargo', args, { cwd: repoDir, stdio: 'inherit', shell: false });
  if (res.error) {
    console.error(`[prepare] cargo not found: ${res.error.message}`);
    process.exit(1);
  }
  if (res.status !== 0) {
    console.error(`[prepare] cargo build failed with exit ${res.status}`);
    process.exit(res.status ?? 1);
  }
  if (!existsSync(builtWasm)) {
    console.error(`[prepare] wasm output missing: ${builtWasm}`);
    process.exit(1);
  }
  mkdirSync(wasmDir, { recursive: true });
  copyFileSync(builtWasm, wasmOut);
}

const kb = (statSync(wasmOut).size / 1024).toFixed(1);
log(`public/wasm/breathbud_wasm.wasm = ${kb} KB`);

// 4. MediaPipe audio runtime for the YAMNet worker. The model itself lives in
// public/models/ and is committed; only the WASM loader is copied from npm.
const mediapipeSrc = join(webDir, 'node_modules', '@mediapipe', 'tasks-audio', 'wasm');
const mediapipeOut = join(webDir, 'public', 'mediapipe');
mkdirSync(mediapipeOut, { recursive: true });
for (const name of ['audio_wasm_internal.js', 'audio_wasm_internal.wasm']) {
  const from = join(mediapipeSrc, name);
  if (!existsSync(from)) {
    console.error(`[prepare] MediaPipe asset missing: ${from}`);
    process.exit(1);
  }
  copyFileSync(from, join(mediapipeOut, name));
}
log('MediaPipe audio runtime copied to public/mediapipe/');

const model = join(webDir, 'public', 'models', 'yamnet.tflite');
if (!existsSync(model)) {
  console.error('[prepare] public/models/yamnet.tflite is missing');
  process.exit(1);
}
log(`public/models/yamnet.tflite = ${(statSync(model).size / 1024).toFixed(1)} KB`);
