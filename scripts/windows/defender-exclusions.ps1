<#
.SYNOPSIS
  Add (or remove) the Microsoft Defender exclusions rapitas recommends.

.DESCRIPTION
  Excludes only folders that rapitas owns and that hold data, never executables:
  no process exclusions (bun.exe, node.exe, git.exe) and no extension exclusions.
  Run it yourself from an elevated PowerShell; rapitas never runs it.

  Why: Get-MpPerformanceReport (2026-12-07) showed Defender rescanning the
  journals of the SQLite databases tests create ~25,000 times in three minutes.
  The test preload (rapitas-backend/tests/setup/test-tmpdir-core.ts) now puts
  them all under ~/.rapitas/tmp, so this one folder covers them.

.PARAMETER Remove
  Remove the exclusions this script adds.

.PARAMETER List
  Only print what would be added and what is excluded now; change nothing.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\windows\defender-exclusions.ps1 -List
  powershell -ExecutionPolicy Bypass -File scripts\windows\defender-exclusions.ps1
  powershell -ExecutionPolicy Bypass -File scripts\windows\defender-exclusions.ps1 -Remove
#>
param(
  [switch]$Remove,
  [switch]$List
)

$ErrorActionPreference = 'Stop'

# NOTE: Keep in step with resolveTestTmpRoot in test-tmpdir-core.ts.
$paths = @(
  (Join-Path $HOME '.rapitas\tmp')
)

Write-Host 'rapitas Defender exclusions:'
foreach ($p in $paths) { Write-Host "  $p" }

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
  [Security.Principal.WindowsBuiltInRole]::Administrator)

if ($List) {
  if ($isAdmin) {
    $current = @((Get-MpPreference).ExclusionPath)
    foreach ($p in $paths) {
      $state = if ($current -contains $p) { 'excluded' } else { 'not excluded' }
      Write-Host "  $p : $state"
    }
  } else {
    Write-Host '(Reading the current exclusions needs an elevated PowerShell.)'
  }
  exit 0
}

if (-not $isAdmin) {
  Write-Error 'Run this from an elevated PowerShell (Run as administrator). Nothing was changed.'
  exit 1
}

foreach ($p in $paths) {
  if ($Remove) {
    Remove-MpPreference -ExclusionPath $p
    Write-Host "Removed: $p"
  } else {
    # Create it first so the exclusion names an existing folder.
    New-Item -ItemType Directory -Force -Path $p | Out-Null
    Add-MpPreference -ExclusionPath $p
    Write-Host "Added: $p"
  }
}
