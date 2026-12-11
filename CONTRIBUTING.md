# Contributing to BreathBud

Thanks for building BreathBud together. This guide gets every teammate running cleanly across **Windows, macOS, and Linux** while keeping our real-time audio invariants and CI green.

---

## 1. Branch & Pull Request Workflow

1. Create a feature or fix branch off `main`:
   ```bash
   git checkout main
   git pull origin main
   git checkout -b feat/your-topic   # or fix/your-issue
   ```
2. Keep commits focused on one subsystem at a time (`core`, `web`, `android`, `worker`, `hear`).
3. Run the relevant checks (and `./breathbud.ps1 test` on Windows before opening a PR).
4. Open a PR against `main` using the PR template. GitHub Actions (`BreathBud CI`) runs all 6 jobs (`rust`, `web`, `worker`, `python`, `android`, `privacy-audit`) automatically.

---

## 2. Architecture Invariants (Do Not Break)

- **Single DSP Source of Truth:** All signal processing and 6-state sentinel transitions live in [`crates/breathbud-core`](crates/breathbud-core). Never duplicate DSP algorithms in TypeScript or Kotlin.
- **Zero Audio-Thread Heap Allocations / Locks / JNI:**
  - `BreathBudEngine::process_frame`, `bb_ffi_process_frame`, and `bb_process_frame` must remain zero-allocation after initialization (guarded by `zero_alloc` integration tests).
  - `android/app/src/main/cpp/oboe_engine.cpp::onAudioReady` and `web/src/audio/breathbud-worklet.js::process` must never allocate, take mutexes, log, or call JNI.
- **Zero-Disk Audio Privacy:** Never write raw audio samples to files, `localStorage`, `IndexedDB`, `SharedPreferences`, Room, or logs. CI enforces this via `evaluate_suite.py` (`privacy-audit`).

---

## 3. Local Environment Setup

### Prerequisites (All Platforms)
- **Rust stable** + targets:
  ```bash
  rustup target add wasm32-unknown-unknown aarch64-linux-android armv7-linux-androideabi x86_64-linux-android
  cargo install cargo-ndk --locked
  ```
- **Node.js 22+** (`web/` and `cloudflare-worker/`)
- **Python 3.12+** with `numpy`, `pytest`, `fastapi`, `httpx`
- **JDK 17** + **Android SDK** (`platforms;android-36`, `build-tools;35.0.0`, `cmake;3.22.1`, `ndk;27.2.12479018`)

### Windows Notes
On Windows, if MSVC `link.exe` is unavailable, use the GNU toolchain:
```powershell
rustup toolchain install stable-x86_64-pc-windows-gnu
cargo +stable-x86_64-pc-windows-gnu test --workspace --release
```
Root helper script ([`breathbud.ps1`](breathbud.ps1)):
```powershell
.\breathbud.ps1 test     # Run all 5 test suites (Rust, Web, Worker, Python, Android unit)
.\breathbud.ps1 web      # Build WASM + Vite PWA and serve preview at http://127.0.0.1:4173
.\breathbud.ps1 install  # Build/install arm64 APK via adb and launch MainActivity
.\breathbud.ps1 sweep    # Run laptop loopback acoustic sweep benchmark
```

### macOS / Linux Commands
```bash
# Rust
cargo test --workspace --release

# Web PWA
cargo build -p breathbud-wasm --target wasm32-unknown-unknown --release
mkdir -p web/public/wasm && cp target/wasm32-unknown-unknown/release/breathbud_wasm.wasm web/public/wasm/
cd web && npm ci && npm run typecheck && npm test && BREATHBUD_SKIP_WASM=1 npm run build

# Cloudflare Worker
cd cloudflare-worker && npm ci && npm run typecheck && npm test

# Python
pytest bench/test_dsp.py hear-service/test_service.py

# Android (Linux/macOS)
./android/scripts/build_rust_android.sh
cd android && ./gradlew :app:lintDebug :app:testDebugUnitTest :app:compileDebugAndroidTestKotlin :app:assembleDebug
```

---

## 4. Cutting a Release (`vX.Y.Z`)

1. Ensure versions match across `VERSION`, `crates/*/Cargo.toml`, `web/package.json` + `package-lock.json`, `cloudflare-worker/package.json` + `package-lock.json`, `android/app/build.gradle.kts`, and `hear-service/app.py`.
2. Update `CHANGELOG.md`.
3. Merge to `main` and confirm `BreathBud CI` passes cleanly.
4. Push an annotated tag:
   ```bash
   git tag -a v1.0.0 -m "BreathBud v1.0.0"
   git push origin v1.0.0
   ```
   GitHub Actions (`BreathBud Release`) builds and publishes the PWA archive, FFI header, scorecard, per-ABI + universal APKs, and `SHA256SUMS.txt` automatically.
