# Windows gate: the same steps as .github/workflows/windows.yml, in order, stopping at the first failure.
# Run from anywhere: pwsh windows/scripts/check.ps1
# Never calls bash (on Windows `bash` can be the WSL launcher).
[CmdletBinding()]
param()

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
$root = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
Set-Location $root

# A non-ASCII profile path breaks some tools; when the ASCII folder below exists, every cache goes there.
# CI has no such folder and keeps its defaults.
if (Test-Path "C:\km") {
    if (-not $env:CARGO_HOME) { $env:CARGO_HOME = "C:\km\cargo" }
    if (-not $env:CARGO_TARGET_DIR) { $env:CARGO_TARGET_DIR = "C:\km\target" }
    if (-not $env:npm_config_cache) { $env:npm_config_cache = "C:\km\npm-cache" }
}

function Step([string]$Name, [scriptblock]$Body) {
    Write-Host "==> $Name"
    & $Body
    if ($LASTEXITCODE -ne 0) { throw "FAILED: $Name (exit $LASTEXITCODE)" }
}

try {
    Step "npm ci _editor-build" { npm ci --prefix _editor-build }
    Step "npm test _editor-build" { npm test --prefix _editor-build }
    Step "npm run build _editor-build" { npm run build --prefix _editor-build }
    Step "stale editor bundle" { git diff --exit-code Kissmark/Resources/Editor }

    Step "version equals MARKETING_VERSION" {
        $pkg = (Get-Content -Raw -Encoding UTF8 windows/package.json | ConvertFrom-Json).version
        # Every app configuration (Debug and Release) must carry it, as scripts/verify-release.mjs requires; the 2.0
        # values belong to the test targets.
        $hits = @(Select-String -Path Kissmark.xcodeproj/project.pbxproj -SimpleMatch "MARKETING_VERSION = $pkg;").Count
        Write-Host "windows/package.json $pkg, MARKETING_VERSION matches $hits"
        if ($hits -lt 2) { Write-Host "version mismatch"; $global:LASTEXITCODE = 1 } else { $global:LASTEXITCODE = 0 }
    }

    Push-Location windows
    try {
        Step "npm ci windows" { npm ci }
        Step "npm run sync" { npm run sync }
        Step "npm run build:ui" { npm run build:ui }
    } finally { Pop-Location }

    Step "npm test windows (node --test ui/*.test.mjs)" { npm test --prefix windows }
    Step "cargo test --locked" { cargo test --locked --manifest-path windows/src-tauri/Cargo.toml }

    # The bundler never cleans bundle/nsis: an old installer or a SHA256SUMS.txt (CI cache) would be counted.
    $target = if ($env:CARGO_TARGET_DIR) { $env:CARGO_TARGET_DIR } else { Join-Path $root "windows\src-tauri\target" }
    $nsis = Join-Path $target "release\bundle\nsis"
    Remove-Item -Recurse -Force $nsis -ErrorAction Ignore
    # The bundler caches the WebView2 bootstrapper it embeds and never checks it: fetch it again, then check who signed it.
    $bootstrapper = Join-Path $target ".tauri\MicrosoftEdgeWebview2Setup.exe"
    Remove-Item -Force $bootstrapper -ErrorAction Ignore
    Push-Location windows
    try {
        Step "tauri build" { npx tauri build }
    } finally { Pop-Location }

    if (-not (Test-Path -LiteralPath $bootstrapper -PathType Leaf)) { throw "missing WebView2 bootstrapper: $bootstrapper" }
    $signature = Get-AuthenticodeSignature -LiteralPath $bootstrapper
    $signer = $signature.SignerCertificate.Subject
    Write-Host "WebView2 bootstrapper: $((Get-Item $bootstrapper).Length) bytes, signature $($signature.Status), $signer"
    if ($signature.Status -ne "Valid" -or $signer -notmatch '(^|, )O=Microsoft Corporation(,|$)') { throw "the WebView2 bootstrapper is not signed by Microsoft" }

    # Cargo tests and Tauri's release build both include the second [[bin]].
    $helper = Join-Path $target "release\kissmark-mcp.exe"
    if (-not (Test-Path -LiteralPath $helper -PathType Leaf)) { throw "missing MCP helper: $helper" }
    Write-Host "MCP helper: $helper"

    Write-Host "==> installer folder: $nsis"
    $files = @(Get-ChildItem -File $nsis)
    $files | ForEach-Object { Write-Host ("{0}  {1} bytes  sha256 {2}" -f $_.Name, $_.Length, (Get-FileHash -Algorithm SHA256 $_.FullName).Hash.ToLower()) }
    if (-not ($files | Where-Object { $_.Extension -eq ".exe" })) { throw "no .exe in $nsis" }
    $other = @($files | Where-Object { $_.Extension -ne ".exe" })
    if ($other.Count) { throw "unexpected non-exe file in ${nsis}: $($other.Name -join ', ')" }
    Write-Host "check.ps1 OK"
} catch {
    Write-Host $_
    exit 1
}
