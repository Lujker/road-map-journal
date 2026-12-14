# Run from a scheduled task in the signed-in desktop session.
param([string]$Distribution = 'Ubuntu-22.04', [switch]$CheckOnly)
$ErrorActionPreference = 'Stop'
$root = Join-Path $env:LOCALAPPDATA 'Road-map Journal'
$marker = Join-Path $root 'telegram-offline'
$running = & wsl.exe --list --running --quiet
$online = $false
if (($running -replace "`0",'') -contains $Distribution) {
    & wsl.exe --distribution $Distribution --exec sh -c 'python3 ~/projects/road-map-journal/examples/chat/health_check.py ~/.local/state/road-map-journal/personal/chat.sqlite'
    $online = $LASTEXITCODE -eq 0
}
if ($CheckOnly) {
    if ($online) { exit 0 }
    exit 1
}
if ($online) {
    if (Test-Path -LiteralPath $marker) { Remove-Item -LiteralPath $marker }
    exit 0
}
# Allow a second check after startup or resume. Alert once until recovery.
if (!(Test-Path -LiteralPath $marker)) {
    New-Item -ItemType File -Path $marker -Force | Out-Null
    exit 1
}
if ((Get-Item -LiteralPath $marker).Length -eq 0) {
    Add-Type -AssemblyName System.Windows.Forms
    $icon = New-Object System.Windows.Forms.NotifyIcon
    try {
        $icon.Icon = [System.Drawing.SystemIcons]::Warning
        $icon.Visible = $true
        $icon.ShowBalloonTip(10000, 'Road-map Journal', 'Telegram is offline. Check WSL and roadctl doctor.', [System.Windows.Forms.ToolTipIcon]::Warning)
        Start-Sleep -Seconds 10
        Set-Content -LiteralPath $marker -Value 'notified'
    } finally { $icon.Dispose() }
}
exit 1
