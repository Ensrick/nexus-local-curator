param(
    [Parameter(Mandatory)][string]$Profile,
    [Parameter(Mandatory)][string]$SignedXpi,
    [Parameter(Mandatory)][string]$ExpectedSha256,
    [Parameter(Mandatory)][string]$BackupDirectory,
    [switch]$AuthorizedRestart,
    [switch]$AlreadyClosed,
    [switch]$PreserveOpenSession,
    [switch]$AllowForcedShutdown,
    [ValidateRange(1,60)][int]$GracefulTimeoutSeconds = 45
)
$ErrorActionPreference = 'Stop'
if (-not $AuthorizedRestart) { throw 'Requires an explicit owner-authorized Firefox restart.' }
$addonId = 'nexus-local-curator@danjo.local'
$profilePath = (Resolve-Path -LiteralPath $Profile).Path
$packagePath = (Resolve-Path -LiteralPath $SignedXpi).Path
$target = Join-Path $profilePath "extensions\$addonId.xpi"
$backupPath = [IO.Path]::GetFullPath($BackupDirectory)
if (Test-Path -LiteralPath $backupPath) { throw 'Use a fresh private backup directory; never overwrite a receipt.' }
if ((Get-FileHash -LiteralPath $packagePath).Hash -ne $ExpectedSha256) { throw 'Signed package hash mismatch.' }
Add-Type -AssemblyName System.IO.Compression.FileSystem
$archive = [IO.Compression.ZipFile]::OpenRead($packagePath)
try {
    $reader = [IO.StreamReader]::new($archive.GetEntry('manifest.json').Open())
    try { $manifest = $reader.ReadToEnd() | ConvertFrom-Json } finally { $reader.Dispose() }
    if ($manifest.browser_specific_settings.gecko.id -ne $addonId) { throw 'Wrong add-on ID.' }
    if (-not ($archive.Entries | Where-Object { $_.FullName -eq 'META-INF/mozilla.rsa' })) { throw 'Mozilla signature missing.' }
} finally { $archive.Dispose() }
$before = (Get-Content -LiteralPath (Join-Path $profilePath 'extensions.json') -Raw | ConvertFrom-Json).addons | Where-Object id -eq $addonId
if ($before.path -ne $target -or -not $before.active) { throw 'Unexpected installed extension path/state.' }
if ([version]$manifest.version -le [version]$before.version) { throw 'Not a version upgrade; refusing another restart.' }
$processes = @(Get-CimInstance Win32_Process -Filter "Name = 'firefox.exe'" | Where-Object { $null -ne $_ -and $_.ProcessId })
$roots = @($processes | Where-Object { $_.CommandLine -notmatch '-contentproc' })
if ($processes.Count -eq 0) { $AlreadyClosed = $true }
if ($AlreadyClosed) {
    if ($processes.Count -ne 0) { throw 'AlreadyClosed requires zero Firefox processes; no shutdown is attempted.' }
    $firefoxExe = 'C:\Program Files\Mozilla Firefox\firefox.exe'
} else {
    if ($roots.Count -ne 1) { throw ('Expected exactly one normal Firefox parent process; observed ' + $roots.Count + ' parents among ' + $processes.Count + ' Firefox processes.') }
    $firefoxExe = $roots[0].ExecutablePath
}
if ($firefoxExe -ne 'C:\Program Files\Mozilla Firefox\firefox.exe') { throw 'Unexpected Firefox executable.' }
New-Item -ItemType Directory -Path $backupPath | Out-Null
$receipt = [ordered]@{
    startedUtc = [DateTime]::UtcNow.ToString('o'); profile = $profilePath
    oldVersion = $before.version; requestedVersion = $manifest.version
    oldSha256 = (Get-FileHash -LiteralPath $target).Hash; newSha256 = $ExpectedSha256
    oldParentPid = $(if ($AlreadyClosed) { $null } else { $roots[0].ProcessId }); restartCount = 0; forcedTermination = $false
    alreadyClosed = [bool]$AlreadyClosed
    backup = $backupPath; installedFile = $target; status = 'preflight'
}
function Save-Receipt { $receipt | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath (Join-Path $backupPath 'deployment.json') -Encoding UTF8 }
function Backup-File([string]$Relative, [string]$Prefix) {
    $source = Join-Path $profilePath $Relative
    if (Test-Path -LiteralPath $source) {
        Copy-Item -LiteralPath $source -Destination (Join-Path $backupPath ($Prefix + ($Relative -replace '[\\/]','__')))
    }
}
foreach ($item in @("extensions\$addonId.xpi",'extensions.json','addonStartup.json.lz4','prefs.js','sessionstore.jsonlz4','sessionstore-backups\recovery.jsonlz4','sessionstore-backups\recovery.baklz4','sessionstore-backups\previous.jsonlz4')) { Backup-File $item 'before__' }
if ($PreserveOpenSession -and -not (Test-Path -LiteralPath (Join-Path $backupPath 'before__sessionstore-backups__recovery.jsonlz4'))) { throw 'No current session snapshot; refusing session-preserving restart.' }
Save-Receipt
if (-not $AlreadyClosed) {
    Write-Output 'Backup complete. Requesting graceful Firefox shutdown (no /F).'
    & taskkill.exe /PID $roots[0].ProcessId | Out-Null
} else { Write-Output 'Backup complete. Firefox was already closed; no shutdown performed.' }
$deadline = [DateTime]::UtcNow.AddSeconds($GracefulTimeoutSeconds)
while (Get-Process firefox -ErrorAction SilentlyContinue) {
    if ([DateTime]::UtcNow -gt $deadline) {
        if (-not $AllowForcedShutdown) { $receipt.status = 'shutdown-refused-no-files-changed'; Save-Receipt; throw 'Firefox did not close gracefully. No forced kill, package replacement or restart performed.' }
        if (-not (Test-Path -LiteralPath (Join-Path $backupPath 'before__sessionstore-backups__recovery.jsonlz4'))) { throw 'No session recovery backup; refusing forced shutdown.' }
        # Explicit authorized-restart fallback only. No browser UI automation,
        # debugger, memory injection or browser-security preference changes.
        $remaining = @(Get-CimInstance Win32_Process -Filter "Name = 'firefox.exe'")
        if (@($remaining | Where-Object { $_.ExecutablePath -ne $firefoxExe -or ($_.ProcessId -ne $roots[0].ProcessId -and $_.ParentProcessId -ne $roots[0].ProcessId) }).Count) { throw 'Unexpected process outside the original Firefox family.' }
        $receipt.forcedTermination = $true; Save-Receipt
        $remaining | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
        $deadline = [DateTime]::UtcNow.AddSeconds(10)
        while (Get-Process firefox -ErrorAction SilentlyContinue) {
            if ([DateTime]::UtcNow -gt $deadline) { throw 'Firefox still running; refusing package replacement.' }
            Start-Sleep -Milliseconds 250
        }
        break
    }
    Start-Sleep -Milliseconds 500
}
$receipt.status = 'closed'; Save-Receipt
foreach ($item in @('extensions.json','addonStartup.json.lz4','prefs.js','sessionstore.jsonlz4','sessionstore-backups\recovery.jsonlz4','sessionstore-backups\previous.jsonlz4')) { Backup-File $item 'closed__' }
if ($PreserveOpenSession) {
    # Restore the exact owner's pre-close snapshot, not generated URLs. Closing
    # windows individually can otherwise drop all but the last window. Both
    # pre-close and final session files remain backed up before this copy.
    $sessionSnapshot = Join-Path $backupPath 'before__sessionstore-backups__recovery.jsonlz4'
    $sessionTarget = Join-Path $profilePath 'sessionstore.jsonlz4'
    Copy-Item -LiteralPath $sessionSnapshot -Destination $sessionTarget -Force
    if ((Get-FileHash -LiteralPath $sessionTarget).Hash -ne (Get-FileHash -LiteralPath $sessionSnapshot).Hash) { throw 'Restored session snapshot hash mismatch.' }
    $receipt.sessionSnapshotRestored = $true; Save-Receipt
}
# Only the verified signed package is replaced. No IDB, extension manifest cache,
# prefs, security settings or other add-ons are edited. Optional exact-session
# restoration above is independently backed up and explicitly recorded.
$temporary = $target + '.signed-update.tmp'
if (Test-Path -LiteralPath $temporary) { throw 'Unexpected existing staging file.' }
Copy-Item -LiteralPath $packagePath -Destination $temporary
if ((Get-FileHash -LiteralPath $temporary).Hash -ne $ExpectedSha256) { throw 'Staged package hash mismatch.' }
[IO.File]::Replace($temporary, $target, (Join-Path $backupPath 'replaced-original.xpi'))
$receipt.status = 'signed-package-replaced'; Save-Receipt
# Existing startup.page=3 restores the owner's session. Explicit profile prevents
# accidental creation/use of another profile. This is the one authorized start.
$started = Start-Process -FilePath $firefoxExe -ArgumentList @('-profile', ('"' + $profilePath + '"'), '-restore-last-session') -PassThru
$receipt.restartCount = 1; $receipt.newParentPid = $started.Id
$receipt.status = 'started-verification-required'; $receipt.finishedUtc = [DateTime]::UtcNow.ToString('o'); Save-Receipt
Write-Output ('Firefox restarted once. Deployment receipt: ' + (Join-Path $backupPath 'deployment.json'))
Write-Output 'REQUIRED: run curation-sync.py; file replacement alone is not live proof.'
