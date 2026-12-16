const { app, BrowserWindow, Menu } = require("electron");

function createAppMenu({ t, projectRoot, closeProject, requestQuit }) {
  const isMac = process.platform === "darwin";
  const appName = app.name;
  const menu = Menu.buildFromTemplate([
    ...(isMac
      ? [
          {
            label: appName,
            submenu: [
              { role: "about", label: t("About {name}", { name: appName }) },
              { type: "separator" },
              { role: "hide", label: t("Hide {name}", { name: appName }) },
              { role: "hideOthers", label: t("Hide Others") },
              { role: "unhide", label: t("Show All") },
              { type: "separator" },
              { id: "yaam-quit", label: t("Quit {name}", { name: appName }), accelerator: "Command+Q",
                click: () => { requestQuit(); } },
            ],
          },
        ]
      : []),
    {
      id: "File", label: t("File"),
      submenu: [
        {
          label: t("Save Project"),
          accelerator: "CmdOrCtrl+S",
          enabled: Boolean(projectRoot),
          click: async (_item, win) => {
            const target =
              win ||
              BrowserWindow.getFocusedWindow() ||
              BrowserWindow.getAllWindows()[0];
            if (!projectRoot || !target || target.isDestroyed()) return;
            await target.webContents.executeJavaScript(
              "window.saveWorkflowFromShortcut ? window.saveWorkflowFromShortcut() : false"
            );
          },
        },
        {
          label: t("Close project"),
          enabled: Boolean(projectRoot),
          click: () => {
            closeProject();
          },
        },
        ...(!isMac
          ? [
              { type: "separator" },
              {
                id: "yaam-quit",
                label: t("Quit"),
                accelerator: "Ctrl+Q",
                click: () => {
                  requestQuit();
                },
              },
            ]
          : []),
      ],
    },
    {
      id: "Edit", label: t("Edit"),
      submenu: [
        { role: "undo", label: t("Undo") },
        { role: "redo", label: t("Redo") },
        { type: "separator" },
        { role: "cut", label: t("Cut") },
        { role: "copy", label: t("Copy") },
        { role: "paste", label: t("Paste") },
        ...(isMac
          ? [{ role: "pasteAndMatchStyle", label: t("Paste and Match Style") }]
          : []),
        { role: "delete", label: t("Delete") },
        { role: "selectAll", label: t("Select All") },
        ...(isMac
          ? [
              { type: "separator" },
              {
                label: t("Speech"),
                submenu: [
                  { role: "startSpeaking", label: t("Start Speaking") },
                  { role: "stopSpeaking", label: t("Stop Speaking") },
                ],
              },
            ]
          : []),
      ],
    },
    {
      id: "View", label: t("View"),
      submenu: [
        { role: "reload", label: t("Reload") },
        { role: "forceReload", label: t("Force Reload") },
        { role: "toggleDevTools", label: t("Toggle Developer Tools") },
        { type: "separator" },
        { role: "resetZoom", label: t("Actual Size") },
        { role: "zoomIn", label: t("Zoom in") },
        { role: "zoomOut", label: t("Zoom out") },
        { type: "separator" },
        { role: "togglefullscreen", label: t("Toggle Full Screen") },
      ],
    },
    {
      id: "Window", label: t("Window"),
      submenu: [
        { role: "minimize", label: t("Minimize") },
        { role: "zoom", label: t("Zoom") },
        ...(isMac
          ? [
              { type: "separator" },
              { role: "front", label: t("Bring All to Front") },
            ]
          : [{ role: "close", label: t("Close") }]),
      ],
    },
  ]);
  Menu.setApplicationMenu(menu);
}

function popupWindowMenu(win, id, x, y) {
  const item = Menu.getApplicationMenu()?.items.find(item => item.id === id);
  if (!item?.submenu || !Number.isFinite(x) || !Number.isFinite(y)) return;
  const zoom = win.webContents.getZoomFactor();
  return new Promise(resolve => item.submenu.popup({
    window: win, x: Math.round(x * zoom), y: Math.round(y * zoom), callback: resolve,
  }));
}

module.exports = { createAppMenu, popupWindowMenu };
