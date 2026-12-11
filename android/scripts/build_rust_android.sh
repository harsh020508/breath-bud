#!/usr/bin/env bash
# Build the Stage 6 Rust FFI for Android (macOS / Linux host).
#
#   ./android/scripts/build_rust_android.sh
#   PROFILE=debug ABIS="arm64-v8a" ./android/scripts/build_rust_android.sh
#
# Output:
#   android/app/src/main/jniLibs/<abi>/libbreathbud_ffi.so
#   android/app/src/main/assets/yamnet.tflite   (copied from web/public/models)
set -euo pipefail

if [[ -n "${JAVA_HOME:-}" ]]; then
  case "$JAVA_HOME" in
    /tmp/*|/var/tmp/*)
      echo "WARNING: JAVA_HOME ($JAVA_HOME) points inside a temporary directory." >&2
      ;;
  esac
elif command -v java >/dev/null 2>&1; then
  JAVA_BIN="$(command -v java)"
  if [[ -L "$JAVA_BIN" ]]; then
    JAVA_BIN="$(readlink -f "$JAVA_BIN" 2>/dev/null || echo "$JAVA_BIN")"
  fi
  export JAVA_HOME="$(dirname "$(dirname "$JAVA_BIN")")"
  echo "Auto-detected JAVA_HOME: $JAVA_HOME"
fi

PROFILE="${PROFILE:-release}"
ABIS="${ABIS:-arm64-v8a armeabi-v7a x86_64}"
NDK_VERSION="${NDK_VERSION:-27.2.12479018}"
RUST_TOOLCHAIN="${RUST_TOOLCHAIN:-stable}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
JNI_ROOT="$REPO_ROOT/android/app/src/main/jniLibs"
ASSETS_DIR="$REPO_ROOT/android/app/src/main/assets"

find_ndk() {
  if [[ -n "${ANDROID_NDK_HOME:-}" && -d "$ANDROID_NDK_HOME" ]]; then
    echo "$ANDROID_NDK_HOME"; return
  fi
  if [[ -n "${ANDROID_NDK_ROOT:-}" && -d "$ANDROID_NDK_ROOT" ]]; then
    echo "$ANDROID_NDK_ROOT"; return
  fi
  for sdk in "${ANDROID_HOME:-}" "${ANDROID_SDK_ROOT:-}"; do
    if [[ -n "$sdk" && -d "$sdk/ndk/$NDK_VERSION" ]]; then
      echo "$sdk/ndk/$NDK_VERSION"; return
    fi
  done
  return 1
}

NDK="$(find_ndk)" || {
  echo "Android NDK $NDK_VERSION not found. Set ANDROID_NDK_HOME or install it." >&2
  exit 1
}
echo "NDK: $NDK"

case "$(uname -s)" in
  Darwin) HOST_TAG=darwin-x86_64 ;;
  *)      HOST_TAG=linux-x86_64 ;;
esac
BIN="$NDK/toolchains/llvm/prebuilt/$HOST_TAG/bin"
[[ -d "$BIN" ]] || { echo "NDK LLVM toolchain missing: $BIN" >&2; exit 1; }

triple_for() {
  case "$1" in
    arm64-v8a)   echo "aarch64-linux-android" ;;
    armeabi-v7a) echo "armv7-linux-androideabi" ;;
    x86_64)      echo "x86_64-linux-android" ;;
    *) echo "unsupported ABI: $1" >&2; exit 1 ;;
  esac
}

clang_for() {
  case "$1" in
    arm64-v8a)   echo "aarch64-linux-android26-clang" ;;
    armeabi-v7a) echo "armv7a-linux-androideabi26-clang" ;;
    x86_64)      echo "x86_64-linux-android26-clang" ;;
  esac
}

INSTALLED="$(rustup target list --installed --toolchain "$RUST_TOOLCHAIN")"
for abi in $ABIS; do
  triple="$(triple_for "$abi")"
  if ! grep -qx "$triple" <<<"$INSTALLED"; then
    echo "Adding rustup target $triple"
    rustup target add "$triple" --toolchain "$RUST_TOOLCHAIN"
  fi
done

cd "$REPO_ROOT"
if cargo ndk --version >/dev/null 2>&1; then
  args=(+$RUST_TOOLCHAIN ndk)
  for abi in $ABIS; do args+=(-t "$abi"); done
  args+=(-o "$JNI_ROOT" build -p breathbud-ffi)
  [[ "$PROFILE" == "release" ]] && args+=(--release)
  ANDROID_NDK_HOME="$NDK" cargo "${args[@]}"
else
  echo "cargo-ndk not installed; using NDK clang directly."
  for abi in $ABIS; do
    triple="$(triple_for "$abi")"
    clang="$BIN/$(clang_for "$abi")"
    [[ -x "$clang" ]] || { echo "Missing NDK compiler $clang" >&2; exit 1; }
    upper="$(echo "$triple" | tr '[:lower:]-' '[:upper:]_')"
    export "CARGO_TARGET_${upper}_LINKER=$clang"
    export "CC_$triple=$clang"
    export "AR_$triple=$BIN/llvm-ar"
    export "RANLIB_$triple=$BIN/llvm-ranlib"

    if [[ "$PROFILE" == "release" ]]; then
      cargo "+$RUST_TOOLCHAIN" build -p breathbud-ffi --target "$triple" --release
    else
      cargo "+$RUST_TOOLCHAIN" build -p breathbud-ffi --target "$triple"
    fi

    out="$JNI_ROOT/$abi"
    mkdir -p "$out"
    cp "$REPO_ROOT/target/$triple/$PROFILE/libbreathbud_ffi.so" "$out/libbreathbud_ffi.so"
    echo "Staged $abi -> $out"
  done
fi

if [[ -f "$REPO_ROOT/web/public/models/yamnet.tflite" ]]; then
  mkdir -p "$ASSETS_DIR"
  cp "$REPO_ROOT/web/public/models/yamnet.tflite" "$ASSETS_DIR/yamnet.tflite"
  echo "Copied yamnet.tflite to $ASSETS_DIR"
else
  echo "warning: web/public/models/yamnet.tflite missing; YAMNet will report not loaded." >&2
fi

echo
echo "Rust Android build complete. Run: ./gradlew :app:assembleDebug"
