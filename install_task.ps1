<#
.SYNOPSIS
Keeps Odisea running in server mode (a Task Scheduler task, "Odisea server", that runs as you).

.DESCRIPTION
By default the server starts when you sign in to Windows. With -AtStartup it starts with the
computer, before anyone signs in; creating that task needs an administrator PowerShell. The
server still runs as your account, and Windows does not store your password.
It only listens on this computer. The script prints the command that makes it reachable from
your other devices through Tailscale; it does not change Tailscale or any other task itself.

.EXAMPLE
.\install_task.ps1 -Root "D:\Dropbox\My_Trips" -AtStartup
Creates or updates the task and starts it now.

.EXAMPLE
.\install_task.ps1 -Uninstall
Stops the server and removes the task. Your trips stay where they are.

.PARAMETER Root
The folder that holds (or will hold) the "trips" folder.
#>
param(
  [string] $Root,
  [int] $Port = 8440,
  [int] $HttpsPort = 8443,
  [switch] $AtStartup,
  [switch] $Uninstall
)
$ErrorActionPreference = 'Stop'
$taskName = 'Odisea server'

if ($Uninstall) {
  if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) {
    Stop-ScheduledTask -TaskName $taskName
    Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
    Write-Output "Removed the task '$taskName'."
  }
  Write-Output "If you published it with Tailscale, undo that with:  tailscale serve --https=$HttpsPort off"
  exit 0
}

if (-not $Root) { throw 'Give the trips folder: -Root "D:\Dropbox\My_Trips"' }
if (-not (Test-Path -LiteralPath $Root -PathType Container)) { throw "Folder not found: $Root. Create it first, or check the spelling." }
$Root = (Resolve-Path -LiteralPath $Root).ProviderPath.TrimEnd('\')
if ((Split-Path $Root -Leaf) -eq 'trips') { throw "Give the folder that contains 'trips', not 'trips' itself: $(Split-Path $Root)" }

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
  [Security.Principal.WindowsBuiltInRole]::Administrator)
if ($AtStartup -and -not $isAdmin) {
  throw 'Starting before sign-in needs an administrator PowerShell: right-click PowerShell, "Run as administrator", and run this command again.'
}

# The real python, not the "python" alias of the Store or the install manager, which may not work before sign-in.
$python = (& python -c 'import sys; print(sys.executable)').Trim()
$pythonw = Join-Path (Split-Path $python) 'pythonw.exe'
if (-not (Test-Path -LiteralPath $pythonw)) { throw "pythonw.exe not found next to $python" }

# This computer's Tailscale name, fixed in the task, so the server accepts it even before Tailscale has connected.
$tsName = $null
$tsExe = Join-Path $env:ProgramFiles 'Tailscale\tailscale.exe'
if (Test-Path $tsExe) {
  try { $tsName = ((& $tsExe status --json | ConvertFrom-Json).Self.DNSName).TrimEnd('.') } catch { }
}

$log = Join-Path $PSScriptRoot 'server.log'
$arguments = "`"$(Join-Path $PSScriptRoot 'serve.py')`" $Port --root `"$Root`" --log `"$log`""
if ($tsName) { $arguments += " --allow-host $tsName" }
$action = New-ScheduledTaskAction -Execute $pythonw -Argument $arguments -WorkingDirectory $PSScriptRoot
$user = "$env:USERDOMAIN\$env:USERNAME"
if ($AtStartup) {
  $trigger = New-ScheduledTaskTrigger -AtStartup
  $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType S4U -RunLevel Limited
} else {
  $trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
  $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
}
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) `
  -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)

# Updating the task: stop the server it runs now, so the new settings take effect.
if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) {
  Stop-ScheduledTask -TaskName $taskName
  Start-Sleep -Seconds 1
}
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings `
  -Description "Odisea server for $Root on port $Port" -Force | Out-Null
Write-Output "The task '$taskName' starts the server for $Root $(if ($AtStartup) { 'when the computer starts' } else { 'at every sign-in' })."

if (Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue) {
  Write-Warning "Port $Port is in use, so the server was not started now. Close Odisea's window (Odisea.bat), then run:"
  Write-Output "  Start-ScheduledTask -TaskName '$taskName'"
} else {
  Start-ScheduledTask -TaskName $taskName
  $info = $null
  for ($i = 0; $i -lt 20 -and -not $info; $i++) {
    Start-Sleep -Milliseconds 500
    try { $info = Invoke-RestMethod "http://localhost:$Port/api/info" -Headers @{ 'X-Odisea' = '1' } -TimeoutSec 3 } catch { }
  }
  if ($info) { Write-Output "It is running: http://localhost:$Port (folder: $($info.folder))" }
  else { Write-Warning "The server did not answer. See $log" }
}

if ($tsName) {
  Write-Output ''
  Write-Output 'To reach it from your other Tailscale devices, run this once (it adds a port and leaves other addresses alone):'
  Write-Output "  tailscale serve --bg --https=$HttpsPort http://127.0.0.1:$Port"
  Write-Output "Then open https://${tsName}:$HttpsPort"
}
