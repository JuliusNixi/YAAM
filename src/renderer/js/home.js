async function openProjectScreen(action) {
  const root = await action();
  if (root) {
    location.href = "project.html";
  }
}

function renderRecentProjects(items) {
  const wrap = document.getElementById("recent-projects");
  const list = document.getElementById("recent-projects-list");
  if (!wrap || !list) return;
  const recent = Array.isArray(items) ? items : [];
  list.innerHTML = "";
  if (recent.length === 0) {
    wrap.classList.add("hidden");
    wrap.classList.remove("flex");
    return;
  }
  wrap.classList.remove("hidden");
  wrap.classList.add("flex");
  for (const project of recent) {
    const row = document.createElement("div");
    row.className = "flex w-full min-w-0 items-start gap-2";

    const button = document.createElement("button");
    button.type = "button";
    button.className = "hover-relief flex min-w-0 flex-1 flex-col items-start text-left";
    button.dataset.path = project.path;
    button.title = project.path;

    const name = document.createElement("span");
    name.className = "font-medium";
    name.textContent = project.name;

    const folder = document.createElement("span");
    folder.className = "w-full break-all text-xs text-base-content/60";
    folder.textContent = project.path;

    button.append(name, folder);
    button.addEventListener("click", async () => {
      const result = await window.YAAM?.openRecentProject?.(project.path);
      if (result?.ok && result.root) {
        location.href = "project.html";
        return;
      }
      if (result?.removed) {
        renderRecentProjects(result.recentProjects);
      }
    });

    const remove = document.createElement("button");
    remove.type = "button";
    remove.className =
      "tooltip tooltip-left hover-relief mt-0.5 inline-flex shrink-0 items-center justify-center text-base-content";
    const removeLabel = t("Remove from recent projects");
    remove.setAttribute("aria-label", removeLabel);
    remove.setAttribute("data-i18n-aria", "Remove from recent projects");
    remove.setAttribute("data-i18n-tip", "Remove from recent projects");
    remove.setAttribute("data-tip", removeLabel);
    const icon = document.createElement("span");
    icon.className = "home-icon-close";
    icon.setAttribute("aria-hidden", "true");
    remove.append(icon);
    remove.addEventListener("click", async (event) => {
      event.preventDefault();
      event.stopPropagation();
      const result = await window.YAAM?.removeRecentProject?.(project.path);
      renderRecentProjects(result?.recentProjects);
    });

    row.append(button, remove);
    list.append(row);
  }
}

document.getElementById("new-project")?.addEventListener("click", () => {
  openProjectScreen(() => window.YAAM?.createProject?.());
});
document.getElementById("open-project")?.addEventListener("click", () => {
  openProjectScreen(() => window.YAAM?.openProject?.());
});
document.getElementById("exit-app")?.addEventListener("click", () => {
  window.YAAM?.exit?.();
});

renderRecentProjects(window.YAAM?.getSettingsSync?.()?.recentProjects);
