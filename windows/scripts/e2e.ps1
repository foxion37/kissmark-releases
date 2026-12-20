# Real-app E2E run: builds the debug app, launches it with CDP on a throwaway profile, runs scripts/e2e.mjs in two
# phases (first launch, then a kill and a relaunch), relaunches once each in ja and zh-Hans for the language sweep,
# and stops the app.
#   pwsh windows/scripts/e2e.ps1 [-SkipBuild] [-SkipExternal] [-Only text] [-Port 9222] [-Artifacts dir] [-KeepRoot]
# Everything the run reads or writes lives in one new folder under the temp directory: fixture Folders, the app's
# settings and Draft recovery files (KISSMARK_TEST_PROFILE_DIR), review records, the WebView2 profile. The user's own
# Kissmark settings and documents are never touched. Needs an interactive desktop session (a logged-in PC or a
# windows-latest runner). A Kissmark that is already running must be closed first: the app is single-instance.
# Never calls bash (on Windows `bash` can be the WSL launcher).
[CmdletBinding()]
param(
    # The debug build opens CDP on 9222 (tauri.debug.conf.json additionalBrowserArgs); another port needs that file changed too.
    [int]$Port = 9222,
    [switch]$SkipBuild,
    [switch]$SkipExternal,   # leaves out the cases that open Explorer, Windows Settings or ask GitHub
    [string]$Only = "",
    [string]$Artifacts = "", # results, failure screenshots and the test settings.json are copied here
    [switch]$KeepRoot
)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
$repo = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$windows = Join-Path $repo "windows"

# The same ASCII cache folders as check.ps1, when they exist.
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

function Stop-App($Process) {
    if ($null -eq $Process) { return }
    if (-not $Process.HasExited) {
        # /T takes the WebView2 child processes with it.
        & taskkill.exe /PID $Process.Id /T /F 2>&1 | Out-Null
        $null = $Process.WaitForExit(10000)
    }
    # WebView2's browser processes can outlive the app for a moment and keep the profile locked; the next launch then
    # fails to create its webview (exit 101). Wait for every msedgewebview2 on this run's profile to go.
    if ($script:root) {
        $profileDir = Join-Path $script:root "webview"
        $deadline = (Get-Date).AddSeconds(20)
        do {
            $left = @(Get-CimInstance Win32_Process -Filter "Name = 'msedgewebview2.exe'" -ErrorAction SilentlyContinue |
                Where-Object { $_.CommandLine -and $_.CommandLine.Contains($profileDir) })
            if ($left.Count -eq 0) { break }
            if ((Get-Date) -gt $deadline.AddSeconds(-10)) { $left | ForEach-Object { & taskkill.exe /PID $_.ProcessId /F 2>&1 | Out-Null } }
            Start-Sleep -Milliseconds 300
        } while ((Get-Date) -lt $deadline)
    }
    $global:LASTEXITCODE = 0
}

function Start-App([string]$Exe, [string]$Root) {
    # Start-Process has no per-process environment in Windows PowerShell: set, start, restore.
    $vars = @{
        WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = "--remote-debugging-port=$Port"
        WEBVIEW2_USER_DATA_FOLDER             = (Join-Path $Root "webview")
        KISSMARK_TEST_PROFILE_DIR             = (Join-Path $Root "profile")
        KISSMARK_TEST_PICK_FILE               = (Join-Path $Root "pick.txt")
        KISSMARK_TEST_REVIEW_DIR              = (Join-Path $Root "review")
    }
    $saved = @{}
    foreach ($k in $vars.Keys) { $saved[$k] = [Environment]::GetEnvironmentVariable($k, "Process"); [Environment]::SetEnvironmentVariable($k, $vars[$k], "Process") }
    $log = Join-Path $Root ("app-{0}" -f (Get-Date -Format "HHmmss"))
    try { $process = Start-Process -FilePath $Exe -PassThru -RedirectStandardOutput "$log.out.txt" -RedirectStandardError "$log.err.txt" }
    finally { foreach ($k in $vars.Keys) { [Environment]::SetEnvironmentVariable($k, $saved[$k], "Process") } }

    $deadline = (Get-Date).AddSeconds(60)
    while ((Get-Date) -lt $deadline) {
        if ($process.HasExited) {
            foreach ($f in @("$log.out.txt", "$log.err.txt")) { if (Test-Path -LiteralPath $f) { Write-Host "--- $f"; Get-Content -LiteralPath $f -Tail 40 | Write-Host } }
            throw "kissmark.exe exited at once (exit $($process.ExitCode)). Is another Kissmark already running?"
        }
        try {
            $targets = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/json" -TimeoutSec 2
            if (@($targets | Where-Object { $_.type -eq "page" }).Count -gt 0) { return $process }
        } catch { }
        Start-Sleep -Milliseconds 300
    }
    # Say why before giving up: is the app alive, did WebView2 get the port, what did /json answer, what did the app print.
    Write-Host "--- diagnostics: kissmark alive=$(-not $process.HasExited)"
    try { Write-Host ("/json: " + ((Invoke-WebRequest -Uri "http://127.0.0.1:$Port/json" -TimeoutSec 2 -UseBasicParsing).Content)) } catch { Write-Host "/json: $($_.Exception.Message)" }
    Get-CimInstance Win32_Process -Filter "Name = 'msedgewebview2.exe'" -ErrorAction SilentlyContinue |
        Select-Object -First 3 | ForEach-Object { Write-Host ("webview2: " + $_.CommandLine) }
    foreach ($f in @("$log.out.txt", "$log.err.txt")) { if (Test-Path -LiteralPath $f) { Write-Host "--- $f"; Get-Content -LiteralPath $f -Tail 40 | Write-Host } }
    Stop-App $process
    throw "No CDP page on port $Port after 60 s."
}

$app = $null
$root = $null
$failed = $false
try {
    if (Get-Process -Name kissmark -ErrorAction SilentlyContinue) {
        throw "A Kissmark process is already running. Close it first: the app is single-instance and the run must own port $Port."
    }

    if (-not $SkipBuild) {
        Step "npm ci _editor-build (esbuild for build:ui)" { npm ci --prefix (Join-Path $repo "_editor-build") }
        Push-Location $windows
        try {
            Step "npm ci windows" { npm ci }
            Step "npm run sync" { npm run sync }
            Step "npm run build:ui" { npm run build:ui }
            Step "tauri build --debug (keeps window.__kmShell)" { npx tauri build --debug --no-bundle --config src-tauri/tauri.debug.conf.json }
        } finally { Pop-Location }
    }
    $target = if ($env:CARGO_TARGET_DIR) { $env:CARGO_TARGET_DIR } else { Join-Path $windows "src-tauri\target" }
    $exe = Join-Path $target "debug\kissmark.exe"
    if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) { throw "missing debug app: $exe (run without -SkipBuild)" }

    # RUNNER_TEMP on CI; a long (not 8.3) path either way, since the app shows canonical paths.
    $base = if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { (Get-Item -LiteralPath ([IO.Path]::GetTempPath())).FullName }
    $root = Join-Path $base ("kissmark-e2e-" + [Guid]::NewGuid().ToString("N").Substring(0, 12))
    New-Item -ItemType Directory -Force -Path $root | Out-Null
    Set-Content -LiteralPath (Join-Path $root ".kissmark-e2e") -Value "Kissmark E2E root: safe to delete" -Encoding ASCII
    Write-Host "==> E2E root: $root"

    $common = @("--root", $root, "--port", "$Port")
    if ($SkipExternal) { $common += "--skip-external" }
    if ($Only) { $common += @("--only", $Only) }
    $script = Join-Path $windows "scripts\e2e.mjs"

    Write-Host "==> launch 1"
    $app = Start-App $exe $root
    & node $script @common --phase first --app-pid $app.Id
    if ($LASTEXITCODE -ne 0) { $failed = $true }
    # A kill, not a close: the Draft the first phase left open must come back as a recovery offer.
    Stop-App $app
    $app = $null

    if (-not $failed -or $Only) {
        Write-Host "==> launch 2"
        $app = Start-App $exe $root
        & node $script @common --phase relaunch --app-pid $app.Id
        if ($LASTEXITCODE -ne 0) { $failed = $true }
    } else {
        Write-Host "==> launch 2 skipped: the first phase failed, so the state it prepares is not there"
    }

    # One launch per added language pack: set the override in the stopped app's settings.json, relaunch, sweep.
    if (-not $failed -or $Only) {
        $settingsFile = Join-Path $root "profile\config\settings.json"
        foreach ($lang in @("ja", "zh-Hans")) {
            Stop-App $app
            $app = $null
            if (-not (Test-Path -LiteralPath $settingsFile)) { Write-Host "missing $settingsFile"; $failed = $true; break }
            $prefs = Get-Content -Raw -Encoding UTF8 -LiteralPath $settingsFile | ConvertFrom-Json
            $prefs | Add-Member -NotePropertyName language -NotePropertyValue $lang -Force
            [System.IO.File]::WriteAllText($settingsFile, ($prefs | ConvertTo-Json -Depth 32), (New-Object System.Text.UTF8Encoding($false)))
            Write-Host "==> launch in $lang"
            $app = Start-App $exe $root
            & node $script @common --phase language --app-pid $app.Id
            if ($LASTEXITCODE -ne 0) { $failed = $true }
            if (Test-Path -LiteralPath (Join-Path $root "results-language.json")) {
                Move-Item -Force -LiteralPath (Join-Path $root "results-language.json") -Destination (Join-Path $root "results-language-$lang.json")
            }
        }
    }
} catch {
    Write-Host $_
    $failed = $true
} finally {
    Stop-App $app
    if ($root -and $Artifacts -and (Test-Path -LiteralPath $root)) {
        New-Item -ItemType Directory -Force -Path $Artifacts | Out-Null
        foreach ($item in @("results-first.json", "results-relaunch.json", "results-language-ja.json", "results-language-zh-Hans.json", "state.json", "shots", "profile\config\settings.json")) {
            $from = Join-Path $root $item
            if (Test-Path -LiteralPath $from) { Copy-Item -LiteralPath $from -Destination $Artifacts -Recurse -Force }
        }
        Get-ChildItem -LiteralPath $root -Filter "app-*.txt" -File -ErrorAction SilentlyContinue | Copy-Item -Destination $Artifacts -Force
    }
    if ($root -and (Test-Path -LiteralPath $root)) {
        if ($failed -or $KeepRoot) { Write-Host "E2E root kept: $root" }
        else { Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue }
    }
}

if ($failed) { Write-Host "e2e.ps1 FAILED"; exit 1 }
Write-Host "e2e.ps1 OK"
exit 0
