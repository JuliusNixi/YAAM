[Setup]
AppId=com.YAAM.app
AppName=YAAM
AppVersion={#ProductVersion}
AppPublisher=JuliusNixi
AppPublisherURL=https://github.com/JuliusNixi/YAAM
AppSupportURL=https://github.com/JuliusNixi/YAAM/issues
AppUpdatesURL=https://github.com/JuliusNixi/YAAM/releases
VersionInfoVersion={#ProductVersion}
SetupIconFile={#IconFile}
UninstallDisplayIcon={app}\YAAM.exe
DefaultDirName={autopf}\YAAM
DisableProgramGroupPage=yes
PrivilegesRequired=admin
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0.22000
OutputBaseFilename=YAAM-{#ProductVersion}-Windows-x64-Setup
WizardStyle=modern
Compression=lzma2/fast
SolidCompression=yes
CloseApplications=yes
RestartApplications=no
LicenseFile=..\LICENSE

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"
Name: "italian"; MessagesFile: "compiler:Languages\Italian.isl"

[Files]
Source: "{#DepsDir}\vc_redist.x64.exe"; Flags: dontcopy nocompression
Source: "{#DepsDir}\MicrosoftEdgeWebView2RuntimeInstallerX64.exe"; Flags: dontcopy nocompression
Source: "{#ProductDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autoprograms}\YAAM"; Filename: "{app}\YAAM.exe"; AppUserModelID: "com.YAAM.app"

[Run]
Filename: "{app}\YAAM.exe"; Description: "{cm:LaunchProgram,YAAM}"; Flags: nowait postinstall skipifsilent runasoriginaluser

[Code]
function HasWebView2: Boolean;
var
  Value: String;
  Key: String;
begin
  Key := 'SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}';
  Result := RegQueryStringValue(HKLM32, Key, 'pv', Value) and (Value <> '') and (Value <> '0.0.0.0');
  if not Result then
    Result := RegQueryStringValue(HKCU, Key, 'pv', Value) and (Value <> '') and (Value <> '0.0.0.0');
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  Code: Integer;
begin
  Result := '';
  ExtractTemporaryFile('vc_redist.x64.exe');
  if not Exec(ExpandConstant('{tmp}\vc_redist.x64.exe'), '/install /quiet /norestart', '', SW_HIDE, ewWaitUntilTerminated, Code)
      or ((Code <> 0) and (Code <> 1638) and (Code <> 3010)) then begin
    Result := Format('Microsoft Visual C++ x64 (%d)', [Code]);
    Exit;
  end;
  if Code = 3010 then NeedsRestart := True;
  if not HasWebView2 then begin
    ExtractTemporaryFile('MicrosoftEdgeWebView2RuntimeInstallerX64.exe');
    if not Exec(ExpandConstant('{tmp}\MicrosoftEdgeWebView2RuntimeInstallerX64.exe'), '/silent /install', '', SW_HIDE, ewWaitUntilTerminated, Code)
        or not HasWebView2 then
      Result := Format('Microsoft Edge WebView2 (%d)', [Code]);
  end;
end;
