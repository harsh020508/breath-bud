# Build the Stage 6 Rust FFI for Android and stage it for Gradle.
#
# Windows host, GNU rust toolchain (the MSVC linker on this machine is broken):
#   .\android\scripts\build_rust_android.ps1
#   .\android\scripts\build_rust_android.ps1 -Profile debug -Abis arm64-v8a
#
# Output:
#   android/app/src/main/jniLibs/<abi>/libbreathbud_ffi.so
#   android/app/src/main/assets/yamnet.tflite   (copied from web/public/models)
#
# The script prefers `cargo ndk` when installed; otherwise it drives cargo with the
# NDK clang wrappers directly. Nothing here writes audio, only build artifacts.

[CmdletBinding()]
param(
    [ValidateSet('release', 'debug')]
    [string]$Profile = 'release',
    [string[]]$Abis = @('arm64-v8a', 'armeabi-v7a', 'x86_64'),
    [string]$NdkVersion = '27.2.12479018',
    [string]$RustToolchain = 'stable-x86_64-pc-windows-gnu'
)

$ErrorActionPreference = 'Stop'

function Resolve-JavaHome {
    $current = [Environment]::GetEnvironmentVariable('JAVA_HOME')
    $tempDir = [System.IO.Path]::GetTempPath().TrimEnd('\')
    if ($current -and (Test-Path (Join-Path $current 'bin\java.exe'))) {
        if ($current -like "$tempDir*" -or $current -like '*\Temp\*') {
            Write-Warning "JAVA_HOME ($current) points inside %TEMP% and may be cleaned up by Windows. Install JDK 17 permanently (e.g. Eclipse Adoptium) for durable builds."
        }
        return $current
    }
    $candidates = @(
        'C:\Users\Lucky\Tools\jdk-17',
        "$env:USERPROFILE\Tools\jdk-17",
        'C:\Program Files\Eclipse Adoptium\jdk-17*',
        'C:\Program Files\Android\Android Studio\jbr',
        "$env:LOCALAPPDATA\Temp\breathbud-androidsetup\jdk-17*"
    )
    foreach ($pattern in $candidates) {
        $match = Get-Item -Path $pattern -ErrorAction SilentlyContinue | Sort-Object Name -Descending | Select-Object -First 1
        if ($match -and (Test-Path (Join-Path $match.FullName 'bin\java.exe'))) {
            $env:JAVA_HOME = $match.FullName
            Write-Host "Auto-detected JAVA_HOME: $($match.FullName)"
            if ($match.FullName -like "$tempDir*" -or $match.FullName -like '*\Temp\*') {
                Write-Warning "Auto-detected JAVA_HOME ($($match.FullName)) is inside %TEMP%."
            }
            return $match.FullName
        }
    }
    Write-Warning "JAVA_HOME not set; Gradle requires JDK 17+."
    return $null
}

$null = Resolve-JavaHome

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = (Resolve-Path (Join-Path $scriptDir '..\..')).Path
$jniRoot = Join-Path $repoRoot 'android\app\src\main\jniLibs'
$assetsDir = Join-Path $repoRoot 'android\app\src\main\assets'

function Resolve-Ndk {
    foreach ($envName in @('ANDROID_NDK_HOME', 'ANDROID_NDK_ROOT')) {
        $value = [Environment]::GetEnvironmentVariable($envName)
        if ($value -and (Test-Path $value)) { return (Resolve-Path $value).Path }
    }
    foreach ($sdkName in @('ANDROID_HOME', 'ANDROID_SDK_ROOT')) {
        $sdk = [Environment]::GetEnvironmentVariable($sdkName)
        if (-not $sdk) { continue }
        $candidate = Join-Path $sdk "ndk\$NdkVersion"
        if (Test-Path $candidate) { return (Resolve-Path $candidate).Path }
    }
    return $null
}

$ndk = Resolve-Ndk
if (-not $ndk) {
    throw "Android NDK $NdkVersion not found. Set ANDROID_NDK_HOME or install it: sdkmanager --install `"ndk;$NdkVersion`""
}
Write-Host "NDK: $ndk"

$hostTag = 'windows-x86_64'
$bin = Join-Path $ndk "toolchains\llvm\prebuilt\$hostTag\bin"
if (-not (Test-Path $bin)) {
    throw "NDK LLVM toolchain missing at $bin. Reinstall the NDK."
}

$targets = @{
    'arm64-v8a'   = @{ Triple = 'aarch64-linux-android';      Clang = 'aarch64-linux-android26-clang.cmd' }
    'armeabi-v7a' = @{ Triple = 'armv7-linux-androideabi';    Clang = 'armv7a-linux-androideabi26-clang.cmd' }
    'x86_64'      = @{ Triple = 'x86_64-linux-android';       Clang = 'x86_64-linux-android26-clang.cmd' }
}

foreach ($abi in $Abis) {
    if (-not $targets.ContainsKey($abi)) { throw "Unsupported ABI '$abi'." }
}

# The Android targets are small; make sure rustup has them.
$installed = & rustup target list --installed --toolchain $RustToolchain 2>$null
foreach ($abi in $Abis) {
    $triple = $targets[$abi].Triple
    if ($installed -notcontains $triple) {
        Write-Host "Adding rustup target $triple"
        & rustup target add $triple --toolchain $RustToolchain
        if ($LASTEXITCODE -ne 0) { throw "rustup target add $triple failed." }
    }
}

$cargoNdk = $null
try {
    $versionText = & cargo ndk --version 2>$null
    if ($LASTEXITCODE -eq 0 -and $versionText) { $cargoNdk = ($versionText | Select-Object -First 1) }
} catch {
    $cargoNdk = $null
}

Push-Location $repoRoot
try {
    if ($cargoNdk) {
        Write-Host "Using $cargoNdk"
        $ndkArgs = @(('+' + $RustToolchain), 'ndk')
        foreach ($abi in $Abis) { $ndkArgs += @('-t', $abi) }
        $ndkArgs += @('-o', $jniRoot, 'build', '-p', 'breathbud-ffi')
        if ($Profile -eq 'release') { $ndkArgs += '--release' }
        $env:ANDROID_NDK_HOME = $ndk
        & cargo @ndkArgs
        if ($LASTEXITCODE -ne 0) { throw "cargo ndk failed." }
    } else {
        Write-Host "cargo-ndk not installed; using NDK clang wrappers directly."
        foreach ($abi in $Abis) {
            $triple = $targets[$abi].Triple
            $clang = Join-Path $bin $targets[$abi].Clang
            if (-not (Test-Path $clang)) { throw "Missing NDK wrapper $clang" }
            $upper = $triple.ToUpperInvariant().Replace('-', '_')
            [Environment]::SetEnvironmentVariable("CARGO_TARGET_${upper}_LINKER", $clang, 'Process')
            [Environment]::SetEnvironmentVariable("CC_$triple", $clang, 'Process')
            [Environment]::SetEnvironmentVariable("AR_$triple", (Join-Path $bin 'llvm-ar.exe'), 'Process')
            [Environment]::SetEnvironmentVariable("RANLIB_$triple", (Join-Path $bin 'llvm-ranlib.exe'), 'Process')

            $cargoArgs = @('+' + $RustToolchain, 'build', '-p', 'breathbud-ffi', '--target', $triple)
            if ($Profile -eq 'release') { $cargoArgs += '--release' }
            Write-Host "cargo $($cargoArgs -join ' ')"
            & cargo @cargoArgs
            if ($LASTEXITCODE -ne 0) { throw "cargo build for $abi failed." }

            $outDir = Join-Path $jniRoot $abi
            New-Item -ItemType Directory -Force $outDir | Out-Null
            $profileDir = if ($Profile -eq 'release') { 'release' } else { 'debug' }
            $source = Join-Path $repoRoot "target\$triple\$profileDir\libbreathbud_ffi.so"
            if (-not (Test-Path $source)) { throw "Expected Rust output missing: $source" }
            Copy-Item $source (Join-Path $outDir 'libbreathbud_ffi.so') -Force
            Write-Host "Staged $abi -> $outDir"
        }
    }
} finally {
    Pop-Location
}

# The TFLite model is the same file the PWA ships; the assets copy keeps the APK
# self-contained with no runtime download.
$model = Join-Path $repoRoot 'web\public\models\yamnet.tflite'
if (Test-Path $model) {
    New-Item -ItemType Directory -Force $assetsDir | Out-Null
    Copy-Item $model (Join-Path $assetsDir 'yamnet.tflite') -Force
    Write-Host "Copied yamnet.tflite to $assetsDir"
} else {
    Write-Warning "web/public/models/yamnet.tflite not found; the passive YAMNet stage will report 'not loaded'."
}

Write-Host ''
Write-Host "Rust Android build complete."
Write-Host "Next: set JAVA_HOME to JDK 17 and run gradlew.bat :app:assembleDebug"
