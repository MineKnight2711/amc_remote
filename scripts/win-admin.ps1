# SwiftDesk "Che do Admin" (Windows): run SwiftDesk elevated, without a UAC prompt on every start.
#
# Windows drops all synthesized mouse/keyboard input from a normal app while a window started
# "as administrator" is in front (Legion Zone, an elevated Command Prompt, Task Manager...), so a
# non-elevated SwiftDesk host freezes there. Two scheduled tasks with "Run with highest privileges"
# start SwiftDesk elevated: one at logon, one on demand (used by `npm start` and the shortcuts).
# Creating them needs ONE UAC confirmation, done on this machine (not through SwiftDesk itself).
#
#   npm run win:admin             install (asks for admin once)
#   npm run win:admin:uninstall   back to normal mode
#   npm run win:admin:status
param(
  [ValidateSet('install', 'uninstall', 'status')]
  [string]$Action = 'install',
  # The user SwiftDesk runs for: passed through when the script re-launches itself elevated, so an
  # admin password typed for another account still creates the tasks for the logged-in user
  [string]$User = '',
  [switch]$Installed,
  [string]$ExecutablePath = ''
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch {}
$Repo = Split-Path -Parent $PSScriptRoot
$TaskFolder = if ($Installed) { 'FalconDesk' } else { 'SwiftDesk' }
$TaskPath = "\$TaskFolder\"
$Electron = if ($Installed) {
  if ($ExecutablePath) { $ExecutablePath } else { Join-Path $env:LOCALAPPDATA 'Programs\FalconDesk\FalconDesk.exe' }
} else { Join-Path $Repo 'node_modules\electron\dist\electron.exe' }
$Identity = [Security.Principal.WindowsIdentity]::GetCurrent()
if (-not $User) { $User = $Identity.Name }

function Test-Admin {
  (New-Object Security.Principal.WindowsPrincipal($Identity)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Get-SwiftDeskTasks {
  Get-ScheduledTask -TaskPath $TaskPath -ErrorAction SilentlyContinue
}

if ($Action -eq 'status') {
  $tasks = Get-SwiftDeskTasks
  if (-not $tasks) {
    Write-Host 'Chế độ Admin: CHƯA cài (SwiftDesk chạy quyền thường).'
  } else {
    Write-Host 'Chế độ Admin: ĐÃ cài.'
    $tasks | ForEach-Object { Write-Host ("  {0,-6} {1}" -f $_.TaskName, $_.State) }
  }
  exit 0
}

if (-not (Test-Admin)) {
  Write-Host '→ Cần quyền Administrator một lần: hãy bấm "Yes" trên hộp thoại UAC (trên chính máy này).'
  $argList = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$PSCommandPath`"", $Action, '-User', "`"$User`"")
  if ($Installed) { $argList += @('-Installed', '-ExecutablePath', "`"$Electron`"") }
  try {
    $p = Start-Process powershell -Verb RunAs -ArgumentList $argList -Wait -PassThru
    exit $p.ExitCode
  } catch {
    Write-Host '✖ Đã huỷ: không có quyền Administrator.'
    exit 1
  }
}

# Stops SwiftDesk instances of this checkout, so the next start runs in the new mode
function Stop-SwiftDesk {
  if ($Installed) {
    Get-CimInstance Win32_Process -Filter "Name='FalconDesk.exe'" |
      Where-Object { $_.ExecutablePath -eq $Electron } |
      ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    return
  }
  $escaped = [Regex]::Escape($Repo)
  Get-CimInstance Win32_Process -Filter "Name='electron.exe'" |
    Where-Object { $_.CommandLine -match $escaped } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}

if ($Action -eq 'uninstall') {
  Get-SwiftDeskTasks | Unregister-ScheduledTask -Confirm:$false
  # Remove the now-empty \SwiftDesk\ folder too
  try {
    $svc = New-Object -ComObject Schedule.Service
    $svc.Connect()
    $svc.GetFolder('\').DeleteFolder($TaskFolder, 0)
  } catch {}
  Write-Host '✓ Đã gỡ Chế độ Admin. Mở lại SwiftDesk (npm start) để chạy quyền thường như trước.'
  exit 0
}

if (-not (Test-Path -LiteralPath $Electron -PathType Leaf)) {
  Write-Host "✖ Không tìm thấy $Electron."
  exit 1
}
$Electron = (Resolve-Path -LiteralPath $Electron).ProviderPath
$workingDirectory = if ($Installed) { Split-Path -Parent $Electron } else { $Repo }

$principal = New-ScheduledTaskPrincipal -UserId $User -LogonType Interactive -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances Parallel -Priority 4
# Priority 4 = Normal. The default (7, Below Normal) let a running game starve capture and encoding.

# At logon: starts hidden in the tray, like the normal autostart entry it replaces
$logonArgs = if ($Installed) { '--autostart' } else { "`"$Repo`" --autostart" }
$logonAction = New-ScheduledTaskAction -Execute $Electron -Argument $logonArgs -WorkingDirectory $workingDirectory
$logonTrigger = New-ScheduledTaskTrigger -AtLogOn -User $User
Register-ScheduledTask -TaskPath $TaskPath -TaskName 'Logon' -Action $logonAction -Trigger $logonTrigger `
  -Principal $principal -Settings $settings -Description 'SwiftDesk (quyền Admin) khi đăng nhập' -Force | Out-Null

# On demand: `npm start` and the Desktop / Start Menu shortcuts run this one (window shown)
$openAction = if ($Installed) {
  New-ScheduledTaskAction -Execute $Electron -WorkingDirectory $workingDirectory
} else {
  New-ScheduledTaskAction -Execute $Electron -Argument "`"$Repo`"" -WorkingDirectory $workingDirectory
}
Register-ScheduledTask -TaskPath $TaskPath -TaskName 'Open' -Action $openAction `
  -Principal $principal -Settings $settings -Description 'Mở SwiftDesk (quyền Admin)' -Force | Out-Null

# The logon task replaces the normal autostart entry (SwiftDesk also removes it on its next start)
if ($User -eq $Identity.Name) {
  & reg delete 'HKCU\Software\Microsoft\Windows\CurrentVersion\Run' /v SwiftDeskRemote /f 2>$null | Out-Null
}

Stop-SwiftDesk
Start-Sleep -Milliseconds 800
Start-ScheduledTask -TaskPath $TaskPath -TaskName 'Open'

Write-Host '✓ Đã bật Chế độ Admin. SwiftDesk vừa được mở lại với quyền Administrator.'
Write-Host '  Từ giờ điều khiển được cả các cửa sổ chạy quyền Admin (Legion Zone, Command Prompt Admin...).'
Write-Host '  npm start / shortcut SwiftDesk sẽ tự mở bản quyền Admin, không hỏi UAC nữa.'
if ($Installed) {
  Write-Host '  Gỡ: npm run win:admin:uninstall -- -Installed'
} else {
  Write-Host '  Gỡ: npm run win:admin:uninstall'
}
exit 0
