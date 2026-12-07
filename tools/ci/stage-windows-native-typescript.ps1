param(
  [Parameter(Mandatory)] [string]$Source,
  [Parameter(Mandatory)] [ValidateSet('prepared', 'built-release', 'extracted-release')] [string]$Name,
  [string]$Root
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
  throw 'Windows native TypeScript staging requires a disposable GitHub runner.'
}

if (!$Root) {
  # Use the account directory from the Windows token and the runtime's protected directory setup.
  $Root = & bun --eval 'import {join} from "node:path";
  import {runtimeClosePrivateWriterDirectory, runtimeProvisionPrivateWriterDirectory, runtimeReadStableOsUserIdentity} from "@threadnote/platform/system";
  const home = runtimeReadStableOsUserIdentity().accountHome;
  const directory = runtimeProvisionPrivateWriterDirectory(join(home, `tn-ci-${crypto.randomUUID()}`));
  try { console.log(directory.path); } finally { runtimeClosePrivateWriterDirectory(directory); }'
  if ($LASTEXITCODE -ne 0 -or !$Root) { throw 'Cannot create the protected Windows smoke directory.' }
}

$sourceDirectory = (Get-Item -LiteralPath $Source).FullName
$destination = Join-Path $Root $Name
if (Test-Path -LiteralPath $destination) { throw 'The Windows smoke destination must be new.' }

$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$acl = [System.Security.AccessControl.DirectorySecurity]::new()
$acl.SetSecurityDescriptorSddlForm("O:${user}D:P(A;OICI;FA;;;${user})")
[System.IO.FileSystemAclExtensions]::CreateDirectory($acl, $destination) | Out-Null

# Copy bytes and attributes. Let all descendants inherit the private destination ACL.
& robocopy.exe $sourceDirectory $destination /E /COPY:DAT /DCOPY:DAT /XJ /R:0 /W:0 /NFL /NDL /NJH /NJS /NP
if ($LASTEXITCODE -gt 7) { throw 'Cannot copy the Windows smoke payload.' }
$asset = if ($Name -eq 'prepared') { $destination } else { Join-Path $destination 'runtime\typescript' }

# The elevated runner token can assign Administrators as the default owner for new files.
& icacls.exe $asset /setowner "*$user" /T /L /Q
if ($LASTEXITCODE -ne 0) { throw 'Cannot set ownership of the staged Windows TypeScript asset.' }

& bun --eval 'import {verifyNativeTypeScriptAsset} from "@threadnote/graph/typescript_runtime";
await verifyNativeTypeScriptAsset(Bun.argv[1]);' $asset
if ($LASTEXITCODE -ne 0) { throw 'The runtime refused the staged Windows TypeScript asset.' }

"root=$Root", "destination=$destination" | Add-Content -LiteralPath $env:GITHUB_OUTPUT -Encoding utf8
