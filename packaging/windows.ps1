param(
  [Parameter(Mandatory)][string]$Stage,
  [Parameter(Mandatory)][string]$Artifacts,
  [Parameter(Mandatory)][string]$Version
)
$ErrorActionPreference = 'Stop'
$tools = Split-Path -Parent $Stage
$editor = Join-Path $tools 'rcedit.exe'
$icon = Join-Path $PSScriptRoot '..\src\assets\app-icon\yaam-dark.ico'
Invoke-WebRequest -UseBasicParsing -Uri 'https://github.com/electron/rcedit/releases/download/v2.0.0/rcedit-x64.exe' -OutFile $editor
if ((Get-FileHash -Algorithm SHA256 $editor).Hash -ne '3e7801db1a5edbec91b49a24a094aad776cb4515488ea5a4ca2289c400eade2a') {
  throw 'Incorrect rcedit SHA-256.'
}
& $editor (Join-Path $Stage 'YAAM.exe') --set-icon $icon --set-version-string ProductName YAAM --set-version-string FileDescription YAAM --set-version-string CompanyName JuliusNixi --set-version-string OriginalFilename YAAM.exe --set-file-version $Version --set-product-version $Version
if ($LASTEXITCODE -ne 0) { throw 'Could not set the executable metadata.' }

function Get-VerifiedMicrosoftInstaller([string]$Url, [string]$Name) {
  $file = Join-Path $tools $Name
  Invoke-WebRequest -UseBasicParsing -Uri $Url -OutFile $file
  $signature = Get-AuthenticodeSignature -FilePath $file
  if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch '(^|, )O=Microsoft Corporation(,|$)') {
    throw "Invalid Microsoft signature for $Name."
  }
  Write-Output "$Name $((Get-FileHash -Algorithm SHA256 $file).Hash)"
}
Get-VerifiedMicrosoftInstaller 'https://aka.ms/vs/17/release/vc_redist.x64.exe' 'vc_redist.x64.exe'
Get-VerifiedMicrosoftInstaller 'https://go.microsoft.com/fwlink/?linkid=2124701' 'MicrosoftEdgeWebView2RuntimeInstallerX64.exe'

$compiler = (Get-Command 'ISCC.exe' -ErrorAction SilentlyContinue).Source
if (!$compiler) {
  $compiler = Join-Path ([Environment]::GetFolderPath('ProgramFilesX86')) 'Inno Setup 6\ISCC.exe'
}
if (!(Test-Path -LiteralPath $compiler)) { throw 'Install Inno Setup 6.3 or later.' }
& $compiler "/DProductVersion=$Version" "/DProductDir=$Stage" "/DDepsDir=$tools" "/DIconFile=$icon" "/O$Artifacts" (Join-Path $PSScriptRoot 'windows.iss')
if ($LASTEXITCODE -ne 0) { throw 'Could not build the installer.' }
