function registerWorkflowProjectIpc({ ipcMain, BrowserWindow, dialog, clipboard, t, engineService, getProjectRoot }) {
  async function keepDraft(win, workflow, message) {
    const { response } = await dialog.showMessageBox(win, {
      type: "warning", title: t("Could not save the project."), message,
      buttons: [t("Continue editing"), t("Copy draft as JSON")],
      defaultId: 0, cancelId: 0,
    });
    if (response === 1) clipboard.writeText(JSON.stringify({ workflow }, null, 2));
  }

  ipcMain.handle("project:get", async (event) => {
    const root = getProjectRoot();
    if (!root) return null;
    const loaded = await engineService.call("project.load", { root });
    if (loaded.ok) return { root, workflow: loaded.data.workflow, revision: loaded.revision };
    await dialog.showMessageBox(BrowserWindow.fromWebContents(event.sender), {
      type: "error",
      title: t("Open Project"),
      message: t("The workflow section is invalid."),
      detail: loaded.errors.map((item) => t(item.key, item.vars)).join("\n"),
    });
    return null;
  });

  ipcMain.handle("project:save", async (event, payload, snapshot) => {
    const root = getProjectRoot();
    if (!root || (snapshot && snapshot.root !== root)) return { ok: false };
    const win = BrowserWindow.fromWebContents(event.sender);
    const workflow = {
      agents: Array.isArray(payload) ? payload : Array.isArray(payload?.agents) ? payload.agents : [],
      edges: Array.isArray(payload?.edges) ? payload.edges : [],
      startPoint: payload?.startPoint ?? null,
      stopPoint: payload?.stopPoint ?? null,
    };
    try {
      if (snapshot && typeof snapshot.expectedRevision !== "string") {
        await keepDraft(win, workflow, t("The engine did not return a workflow revision. Copy your draft before reopening the project with an updated engine."));
        return { ok: false };
      }
      const saved = await engineService.call("project.save", { root, workflow, expectedRevision: snapshot?.expectedRevision });
      if (saved.ok) return saved;
      if (saved.conflict) {
        await keepDraft(win, workflow, t("The workflow has changed on disk. Your edits are still open. You can copy your draft as JSON before reopening the project."));
        return saved;
      }
      const first = saved.errors?.[0];
      await dialog.showMessageBox(win, {
        type: "error", title: t("Could not save the project."),
        message: t(first?.key || "Could not save the project.", first?.vars || {}),
      });
    } catch (error) {
      await dialog.showMessageBox(win, {
        type: "error", title: t("Could not save the project."),
        message: t("Could not save the project."), detail: t(error.message),
      });
    }
    return { ok: false };
  });
}

module.exports = { registerWorkflowProjectIpc };
