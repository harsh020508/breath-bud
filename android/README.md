# Breath Bud — Stage 6 Android shell

Native Android app (`com.breathbud.app`) around the shared DSP core. The Kotlin
layer only orchestrates audio, cloud and escalation; every decision still comes
from `crates/breathbud-core` through `crates/breathbud-ffi` (ABI v5). The locked
Stage 5 wire contracts are reused unchanged.

- Design system: [`.stitch/DESIGN.md`](../.stitch/DESIGN.md) (Compose tokens in §10)
- FFI header: [`crates/breathbud-ffi/include/breathbud_ffi.h`](../crates/breathbud-ffi/include/breathbud_ffi.h)
- Privacy: 48 kHz sonar and 16 kHz passive buffers live in RAM only. Nothing in
  this module writes audio to a file, Room, MediaStore, prefs or Logcat. The only
  file writes are the morning PDF (cache + FileProvider) and a waveform PNG for
  caregiver push, both generated from numbers.

## One-time toolchain

Already installed on this host: JDK 17.0.21.1+2, Android SDK platform 36,
build-tools 35.0.0/36.1.0, NDK `27.2.12479018`, CMake `3.22.1`, Gradle 8.11.1,
`cargo-ndk 4.1.2` and the three Android rustup targets on
`stable-x86_64-pc-windows-gnu`.

On a clean machine:

```powershell
sdkmanager "platform-tools" "platforms;android-36" "build-tools;36.1.0" `
  "ndk;27.2.12479018" "cmake;3.22.1"
sdkmanager --licenses
rustup target add aarch64-linux-android armv7-linux-androideabi x86_64-linux-android `
  --toolchain stable-x86_64-pc-windows-gnu
cargo +stable-x86_64-pc-windows-gnu install cargo-ndk --locked
```

Environment used by every command below:

```powershell
$env:JAVA_HOME   = "<jdk17>"                 # must be 17+, not 21
$env:ANDROID_HOME = "$env:LOCALAPPDATA\Android\Sdk"
$env:ANDROID_SDK_ROOT = $env:ANDROID_HOME
```

## Build

```powershell
# 1. Rust core -> jniLibs/{arm64-v8a,armeabi-v7a,x86_64}/libbreathbud_ffi.so
#    plus assets/yamnet.tflite copied from web/public/models
powershell -ExecutionPolicy Bypass -File .\scripts\build_rust_android.ps1
# macOS/Linux: ./scripts/build_rust_android.sh

# 2. Kotlin + JNI + APK
.\gradlew.bat :app:testDebugUnitTest :app:assembleDebug
# APK: app/build/outputs/apk/debug/app-debug.apk
```

The MSVC linker is broken on this host, so the Rust build must use the GNU
toolchain (`-RustToolchain stable-x86_64-pc-windows-gnu`, the script default).
`gradlew.bat` needs a network path to `services.gradle.org` the first time; on an
offline host use the local Gradle 8.11.1 install directly:

```powershell
& "<gradle-8.11.1>\bin\gradle.bat" :app:testDebugUnitTest :app:assembleDebug
```

## Install and run

```powershell
adb install -r app\build\outputs\apk\debug\app-debug.apk
adb shell am start -n com.breathbud.app.debug/com.breathbud.app.MainActivity
```

Grant microphone + notifications, then permit the battery-optimisation exemption
(the app links straight to that settings page). `SEND_SMS` is optional and only
requested when a caregiver phone exists; `android.hardware.telephony` is
`required="false"`, so tablets without SMS still install.

## Cloud endpoints (optional, compile-time)

Blank values keep the app fully local, exactly like Stage 5. Override in
`~/.gradle/gradle.properties` or pass `-P`:

```properties
breathbud.supabaseUrl=https://<project>.supabase.co
breathbud.supabaseAnonKey=<anon key>
breathbud.workerUrl=https://<worker>.<subdomain>.workers.dev
breathbud.ntfyServer=https://ntfy.sh
```

These become `BuildConfig` fields (`SUPABASE_URL`, `SUPABASE_ANON_KEY`,
`WORKER_URL`, `NTFY_SERVER`).

## Tests

`.\gradlew.bat :app:testDebugUnitTest` runs 43 JVM tests: OEM-silence ladder,
sonar band planner, O2/CPAP/wheeze/OSA pre-filters, IMU RMS filter, escalation
cascade + ntfy single-line folding, and Stage 5 JSON wire compatibility.

## Stitch MCP

The design skills are installed under `.agents/skills/` and the design system is
authored locally, so no MCP/OAuth is required to build. To let an agent read
Stitch projects later, add this to `C:\Users\Lucky\.config\opencode\opencode.json`
and set `STITCH_API_KEY`:

```json
"mcp": {
  "stitch": {
    "type": "remote",
    "url": "https://stitch.googleapis.com/mcp",
    "enabled": true,
    "oauth": false,
    "headers": { "X-Goog-Api-Key": "{env:STITCH_API_KEY}" }
  }
}
```
