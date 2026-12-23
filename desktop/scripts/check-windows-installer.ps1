# Installs, starts, updates and removes the app the way a user's computer does.
#   scripts/check-windows-installer.ps1 <setup.exe>
# Only for a machine that is thrown away afterwards: it uses the real places of the app.
param([Parameter(Mandatory)] [string] $Installer)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$LinkScheme = "backyard-ci"
$Service = "dev.backyard-ci.desktop"
$ProcessName = "backyard-ci"
# Nothing listens there, so the check reaches no real server.
$NoWorker = "http://127.0.0.1:9"
$PatienceInSeconds = 90
$X64 = 0x8664
# The bundler writes the format into the program.
$FormatMark = "__TAURI_BUNDLE_TYPE_VAR_NSS"

$Folder = Join-Path $env:LOCALAPPDATA "Backyard"
$App = Join-Path $Folder "$ProcessName.exe"
$LinkCommand = "HKCU:\Software\Classes\$LinkScheme\shell\open\command"

function Fail([string] $Problem) {
    Write-Output "::error::$Problem"
    exit 1
}

function Wait-For([string] $What, [scriptblock] $IsThere) {
    $end = (Get-Date).AddSeconds($PatienceInSeconds)
    while (-not (& $IsThere)) {
        if ((Get-Date) -gt $end) { Fail "No $What after $PatienceInSeconds seconds." }
        Start-Sleep -Seconds 1
    }
}

function Get-App { Get-Process -Name $ProcessName -ErrorAction SilentlyContinue }

function Invoke-Installer([string[]] $Options) {
    $run = Start-Process -FilePath $Installer -ArgumentList $Options -PassThru
    if (-not $run.WaitForExit($PatienceInSeconds * 1000)) { Fail "The installer doesn't end." }
    if ($run.ExitCode -ne 0) { Fail "The installer ended with $($run.ExitCode)." }
}

function Assert-Program {
    if (-not (Test-Path $App)) { Fail "The installer didn't put the app at $App." }
    $bytes = [IO.File]::ReadAllBytes($App)
    # The start of a Windows program says where its header is.
    $header = [BitConverter]::ToInt32($bytes, 0x3C)
    if ([BitConverter]::ToUInt16($bytes, $header + 4) -ne $X64) { Fail "The app is not built for x64." }
    if (-not [Text.Encoding]::Latin1.GetString($bytes).Contains($FormatMark)) {
        Fail "The app doesn't know that it was installed with this installer."
    }
}

function Assert-LinkScheme {
    if (-not (Test-Path $LinkCommand)) { Fail "The installer doesn't register ${LinkScheme}:// links." }
    $command = (Get-Item $LinkCommand).GetValue("")
    if (-not $command.Contains($App)) { Fail "${LinkScheme}:// links open $command." }
}

function Assert-Starts {
    Start-Process -FilePath $App
    Wait-For "window" { Get-App | Where-Object MainWindowTitle -EQ "Backyard" }
    Wait-For "device key in the Credential Manager" { (cmdkey /list | Out-String).Contains($Service) }
    Wait-For "page in the window" { Get-Process -Name msedgewebview2 -ErrorAction SilentlyContinue }
}

function Assert-OpensLinks {
    $before = (Get-App).Id
    # Like the browser at the end of linking. The second start hands the link over and ends.
    Start-Process "${LinkScheme}://linked?state=check"
    Start-Sleep -Seconds 5
    Wait-For "single app again" { @(Get-App).Count -eq 1 }
    if ((Get-App).Id -ne $before) { Fail "A link doesn't reach the app that is running." }
}

# What the updater does once it has ended the app, but here the app still runs: the installer has
# to end it itself then.
function Assert-Updates {
    $before = (Get-App).Id
    Invoke-Installer "/P", "/UPDATE", "/R"
    Wait-For "app after the update" { @(Get-App).Count -eq 1 -and (Get-App).Id -ne $before }
    Assert-Program
    Assert-LinkScheme
}

function Assert-Uninstalls {
    Start-Process -FilePath (Join-Path $Folder "uninstall.exe") -ArgumentList "/S" -Wait
    Wait-For "end of the app" { @(Get-App).Count -eq 0 }
    Wait-For "clean folder" { -not (Test-Path $App) }
    Wait-For "clean registry" { -not (Test-Path $LinkCommand) }
}

if (-not $env:CI) { Fail "This changes the app and the key on your computer, so it only runs on CI." }
if (-not (Test-Path $Installer)) { Fail "There is no installer at $Installer." }
$Installer = (Resolve-Path $Installer).Path
$env:BACKYARD_CI_WORKER_URL = $NoWorker

Invoke-Installer "/S"
Assert-Program
Assert-LinkScheme
Assert-Starts
Assert-OpensLinks
Assert-Updates
Assert-Uninstalls
Write-Output "$(Split-Path $Installer -Leaf) installs, starts, updates and uninstalls."
