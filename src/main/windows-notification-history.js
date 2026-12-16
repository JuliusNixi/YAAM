// Electron closes the handles of this session. WinRT history also contains
// toasts from previous sessions, including legacy toasts without a group.
const { execFile } = require("node:child_process");

function clearWindowsChatNotifications(scope, run = execFile) {
  // Only base64 data enters PowerShell source; titles, paths and identifiers
  // are never interpreted as commands. No shell and no profile are used.
  const data = Buffer.from(JSON.stringify(scope), "utf8").toString("base64");
  const script = `
$ErrorActionPreference = 'Stop'
$scope = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${data}')) | ConvertFrom-Json
$null = [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
$history = [Windows.UI.Notifications.ToastNotificationManager]::History
foreach ($toast in @($history.GetHistory([string]$scope.appId))) {
  $launch = $toast.Content.DocumentElement.GetAttribute('launch')
  $fields = @{}
  foreach ($pair in ($launch -split '&')) {
    $parts = $pair -split '=', 2
    if ($parts.Length -eq 2) { $fields[$parts[0]] = $parts[1] }
  }
  $legacy = $fields['yaam'] -ceq '1' -and $fields['chat'] -ceq $scope.conversationId -and [string]$fields['project'] -ceq $scope.project
  if ($toast.Group -ceq $scope.groupId -or $legacy) {
    $history.Remove($toast.Tag, $toast.Group, [string]$scope.appId)
  }
}
`;
  return new Promise(resolve => {
    run("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
      { windowsHide: true, timeout: 5000 }, error => resolve(error ? { ok: false, reason: "history-unavailable" } : { ok: true }));
  });
}

module.exports = { clearWindowsChatNotifications };
