# SpendSheet - Release build for Google Play
#
# Builds the app bundle (.aab) that you upload to Play Console, signed with
# your own release key.
#
# The first time, it creates that key for you: a keystore in
# %USERPROFILE%\spendsheet-keys (outside the project) and the file
# android\key.properties, which points to it and holds its password.
# The password is made up at random and is never shown. Neither file is
# ever added to Git.
#
# Run from the project folder:
#   powershell -ExecutionPolicy Bypass -File scripts\build_release.ps1

$ErrorActionPreference = "Stop"
$ProjectPath = Split-Path -Parent $PSScriptRoot
Set-Location $ProjectPath

function Step($text) { Write-Host ""; Write-Host $text -ForegroundColor Yellow }
function Fail($text) { Write-Host $text -ForegroundColor Red; exit 1 }

# Runs a program such as keytool or flutter. Many of them write progress to
# stderr, which Windows PowerShell 5.1 turns into errors that would stop
# this script. Here only the exit code ($LASTEXITCODE) counts.
function Invoke-Tool([scriptblock]$Block) {
    $previous = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try { & $Block } finally { $ErrorActionPreference = $previous }
}

Write-Host "========================================" -ForegroundColor Cyan
Write-Host "SpendSheet - Release build" -ForegroundColor Cyan
Write-Host "========================================" -ForegroundColor Cyan

# --- Tools ------------------------------------------------------------------

$flutter = (Get-Command flutter -ErrorAction SilentlyContinue).Source
if (-not $flutter) {
    $flutter = Join-Path $env:LOCALAPPDATA "flutter\bin\flutter.bat"
    if (-not (Test-Path $flutter)) { Fail "Flutter not found. Run scripts\setup_flutter.ps1 first." }
}

# keytool comes with Java. Android Studio carries its own copy.
$keytool = (Get-Command keytool -ErrorAction SilentlyContinue).Source
if (-not $keytool) {
    $candidates = @(
        "$env:ProgramFiles\Android\Android Studio\jbr\bin\keytool.exe",
        "$env:ProgramFiles\Android\Android Studio\jre\bin\keytool.exe",
        "$env:LOCALAPPDATA\Programs\Android Studio\jbr\bin\keytool.exe"
    )
    if ($env:JAVA_HOME) { $candidates = @("$env:JAVA_HOME\bin\keytool.exe") + $candidates }
    $keytool = $candidates | Where-Object { Test-Path $_ } | Select-Object -First 1
}
if (-not $keytool) { Fail "keytool not found. Install Android Studio, or a Java JDK, and run this again." }

# --- Release key ------------------------------------------------------------

$keyProps = Join-Path $ProjectPath "android\key.properties"
$keyDir = Join-Path $env:USERPROFILE "spendsheet-keys"
$keystore = Join-Path $keyDir "spendsheet-release.jks"
$alias = "spendsheet"

function Read-KeyProperties {
    $props = @{}
    foreach ($line in Get-Content $keyProps) {
        if ($line -match '^\s*([^#=]+?)\s*=\s*(.*?)\s*$') { $props[$Matches[1]] = $Matches[2] }
    }
    return $props
}

if (Test-Path $keyProps) {
    Step "Release key: using the one in android\key.properties"
    $props = Read-KeyProperties
    if (-not (Test-Path $props["storeFile"])) {
        Fail "android\key.properties points to $($props['storeFile']), which does not exist."
    }
} elseif (Test-Path $keystore) {
    Fail ("A key already exists at $keystore, but android\key.properties is missing. " +
          "Restore key.properties from your backup rather than making a new key.")
} else {
    Step "Release key: creating a new one"
    New-Item -ItemType Directory -Force -Path $keyDir | Out-Null

    # 32 random letters and digits. The keystore format Java uses needs the
    # store and key passwords to be the same.
    $chars = [char[]]"ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789"
    $bytes = New-Object byte[] 32
    [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    $password = -join ($bytes | ForEach-Object { $chars[$_ % $chars.Length] })

    Invoke-Tool {
        & $keytool -genkeypair -keystore $keystore -alias $alias `
            -keyalg RSA -keysize 2048 -validity 10000 `
            -storepass $password -keypass $password `
            -dname "CN=SpendSheet" 2>&1 | Out-Null
    }
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path $keystore)) { Fail "keytool could not create the key." }

    $storePath = $keystore -replace '\\', '/'
    @(
        "storeFile=$storePath",
        "storePassword=$password",
        "keyAlias=$alias",
        "keyPassword=$password"
    ) | Set-Content -Path $keyProps -Encoding ASCII
    $password = $null

    Write-Host "Created $keystore" -ForegroundColor Green
    Write-Host "Created android\key.properties (it holds the password)" -ForegroundColor Green
    Write-Host ""
    Write-Host "BACK UP BOTH FILES NOW, somewhere other than this PC (a USB stick or" -ForegroundColor Magenta
    Write-Host "your password manager). Every future update must be signed with this" -ForegroundColor Magenta
    Write-Host "key. If both are lost, Google can reset it, but that takes days." -ForegroundColor Magenta
    $props = Read-KeyProperties
}

# --- Build ------------------------------------------------------------------

Step "Step 1: Getting dependencies"
Invoke-Tool { & $flutter pub get }
if ($LASTEXITCODE -ne 0) { Fail "flutter pub get failed." }

Step "Step 2: Generating code"
Invoke-Tool { & $flutter pub run build_runner build --delete-conflicting-outputs }
if ($LASTEXITCODE -ne 0) { Fail "Code generation failed." }

Step "Step 3: Running the tests"
Invoke-Tool { & $flutter test }
if ($LASTEXITCODE -ne 0) { Fail "Some tests failed. Not building a release." }

Step "Step 4: Building the app bundle"
Invoke-Tool { & $flutter build appbundle --release }
if ($LASTEXITCODE -ne 0) { Fail "The build failed." }

$aab = Join-Path $ProjectPath "build\app\outputs\bundle\release\app-release.aab"
if (-not (Test-Path $aab)) { Fail "The build finished but $aab is missing." }

# --- Report -----------------------------------------------------------------

Step "Upload key fingerprint"
$list = Invoke-Tool {
    & $keytool -list -v -keystore $props["storeFile"] -alias $props["keyAlias"] -storepass $props["storePassword"] 2>&1
} | ForEach-Object { "$_" }
$sha1 = ($list | Select-String -Pattern 'SHA1:\s*([0-9A-F:]+)').Matches | Select-Object -First 1
if ($sha1) { Write-Host "SHA-1: $($sha1.Groups[1].Value)" }
Write-Host "(Only for builds you install yourself. Copies installed from Google Play" -ForegroundColor Gray
Write-Host " use Google's app signing key: take that SHA-1 from Play Console > App integrity.)" -ForegroundColor Gray

$version = (Select-String -Path (Join-Path $ProjectPath "pubspec.yaml") -Pattern '^version:\s*(.+)$').Matches[0].Groups[1].Value
$size = [math]::Round((Get-Item $aab).Length / 1MB, 1)

Write-Host ""
Write-Host "========================================" -ForegroundColor Cyan
Write-Host "Done: version $version, $size MB" -ForegroundColor Green
Write-Host "Upload this file to Play Console:" -ForegroundColor Green
Write-Host "  $aab"
Write-Host "========================================" -ForegroundColor Cyan
