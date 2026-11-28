param(
  [string]$State = '',
  [string]$DshProfile = '',
  [string]$HomePath = '',
  [string]$ConfirmDigest = '',
  [switch]$Apply
)
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$node = (Get-Command node -ErrorAction Stop).Source
$restoreArgs = @((Join-Path $here 'tools\restore.mjs'))
if ($State) { $restoreArgs += @('--state', $State) }
if ($DshProfile) { $restoreArgs += @('--profile', $DshProfile) }
if ($HomePath) { $restoreArgs += @('--home', $HomePath) }
if ($Apply) { $restoreArgs += '--apply' }
if ($ConfirmDigest) { $restoreArgs += @('--confirm', $ConfirmDigest) }
Write-Host 'Preview first. Stop DSH, then use -Apply -ConfirmDigest <digest> to restore these exact bytes.'
& $node @restoreArgs
exit $LASTEXITCODE
