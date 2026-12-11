<#
.SYNOPSIS
  BreathBud 1-command local launcher.

.USAGE
  .\breathbud.ps1 web      # Build if needed and start local PWA preview (http://127.0.0.1:4173)
  .\breathbud.ps1 install  # Install & launch debug APK on connected Android phone via adb
  .\breathbud.ps1 sweep    # Run Stage 1 laptop ultrasonic hardware sweep
  .\breathbud.ps1 test     # Run full Rust + Web + Worker + Python + Android unit test suite
#>

[CmdletBinding()]
param(
    [Parameter(Position = 0, Mandatory = $true)]
    [ValidateSet('web', 'install', 'sweep', 'test')]
    [string]$Command
)

$ErrorActionPreference = 'Stop'
$RepoRoot = $PSScriptRoot

# Permanent JDK 17 + Android SDK environment
if (Test-Path 'C:\Users\Lucky\Tools\jdk-17\bin\java.exe') {
    $env:JAVA_HOME = 'C:\Users\Lucky\Tools\jdk-17'
} elseif (-not $env:JAVA_HOME -and (Test-Path "$env:USERPROFILE\Tools\jdk-17\bin\java.exe")) {
    $env:JAVA_HOME = "$env:USERPROFILE\Tools\jdk-17"
}

if (-not $env:ANDROID_HOME -and (Test-Path "$env:LOCALAPPDATA\Android\Sdk")) {
    $env:ANDROID_HOME = "$env:LOCALAPPDATA\Android\Sdk"
}
if ($env:ANDROID_HOME) {
    $env:ANDROID_SDK_ROOT = $env:ANDROID_HOME
    $platformTools = Join-Path $env:ANDROID_HOME 'platform-tools'
    if ((Test-Path $platformTools) -and ($env:PATH -notlike "*$platformTools*")) {
        $env:PATH = "$platformTools;$env:PATH"
    }
}

function Invoke-Web {
    Push-Location (Join-Path $RepoRoot 'web')
    try {
        if (-not (Test-Path 'dist\index.html')) {
            Write-Host '[breathbud] Building Web PWA...'
            & npm run build
            if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
        }
        Write-Host '[breathbud] Starting PWA preview at http://127.0.0.1:4173'
        & npm run preview
        exit $LASTEXITCODE
    } finally {
        Pop-Location
    }
}

function Invoke-Install {
    $adb = Get-Command adb -ErrorAction SilentlyContinue
    if (-not $adb) {
        throw 'adb not found. Ensure Android SDK platform-tools is installed.'
    }
    $rawDevices = & adb devices
    $connected = $rawDevices | Select-String -Pattern '\tdevice$'
    if (-not $connected) {
        Write-Warning 'No authorized Android device detected via adb devices. Plug in USB debugging and retry.'
        exit 1
    }

    $apkDir = Join-Path $RepoRoot 'android\app\build\outputs\apk\debug'
    $candidates = @(
        (Join-Path $apkDir 'app-arm64-v8a-debug.apk'),
        (Join-Path $apkDir 'app-universal-debug.apk'),
        (Join-Path $apkDir 'app-debug.apk')
    )
    $apk = $candidates | Where-Object { Test-Path $_ } | Select-Object -First 1
    if (-not $apk) {
        throw "No debug APK found in $apkDir. Run .\android\gradlew.bat :app:assembleDebug first."
    }

    Write-Host "[breathbud] Installing $apk ..."
    & adb install -r $apk
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

    Write-Host '[breathbud] Launching com.breathbud.app.debug/.MainActivity ...'
    & adb shell am start -n 'com.breathbud.app.debug/com.breathbud.app.MainActivity'
    exit $LASTEXITCODE
}

function Invoke-Sweep {
    $py = Join-Path $RepoRoot 'bench\.venv\Scripts\python.exe'
    if (-not (Test-Path $py)) {
        throw "Python venv not found at $py"
    }
    Push-Location $RepoRoot
    try {
        & $py 'bench\sonar_bench.py' '--sweep'
        exit $LASTEXITCODE
    } finally {
        Pop-Location
    }
}

function Invoke-Test {
    Push-Location $RepoRoot
    try {
        Write-Host '=== 1/5 Rust Workspace Tests ==='
        & cargo +stable-x86_64-pc-windows-gnu test --workspace --release
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

        Write-Host '=== 2/5 Web PWA Tests ==='
        Push-Location (Join-Path $RepoRoot 'web')
        try {
            & npm run typecheck
            if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
            & npm test
            if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
        } finally {
            Pop-Location
        }

        Write-Host '=== 3/5 Cloudflare Worker Tests ==='
        Push-Location (Join-Path $RepoRoot 'cloudflare-worker')
        try {
            & npm run typecheck
            if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
            & npm test
            if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
        } finally {
            Pop-Location
        }

        Write-Host '=== 4/5 Python DSP & HeAR Tests ==='
        $py = Join-Path $RepoRoot 'bench\.venv\Scripts\python.exe'
        & $py -m pytest 'bench/test_dsp.py' 'hear-service/test_service.py'
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

        Write-Host '=== 5/5 Android Unit Tests ==='
        Push-Location (Join-Path $RepoRoot 'android')
        try {
            & .\gradlew.bat :app:testDebugUnitTest
            if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
        } finally {
            Pop-Location
        }

        Write-Host '[breathbud] ALL 5 TEST SUITES PASSED.'
    } finally {
        Pop-Location
    }
}

switch ($Command) {
    'web'     { Invoke-Web }
    'install' { Invoke-Install }
    'sweep'   { Invoke-Sweep }
    'test'    { Invoke-Test }
}
