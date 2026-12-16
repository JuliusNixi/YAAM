(() => {
  const form = document.getElementById("typing-hints-form");
  if (!form) return;
  const field = name => document.getElementById(`typing-hints-${name}`);
  const icons = window.YAAMProviders.icons;
  const labels = window.YAAMProviders.labels;
  const empty = () => ({ enabled: false, provider: "", model: "", effort: "", timeoutMinutes: 120 });
  let saved = { ...empty(), ...window.YAAM?.getSettingsSync?.()?.typingHints };
  let draft = { ...saved };
  let catalog = { models: [], efforts: [] };
  let loading = false;
  let ready = false;
  let busy = false;
  let token = 0;
  let errorKey = "";
  let statusKey = "";
  const connected = () => Object.keys(icons).filter(id => window.YAAM?.getSettingsSync?.()?.connectors?.[id] === "connected");
  const selectedModel = () => catalog.models.find(item => item.id === draft.model);
  const efforts = () => {
    const values = Array.isArray(selectedModel()?.efforts) ? selectedModel().efforts : catalog.efforts || [];
    return values.length ? values : ["default"];
  };
  const effortLabel = () => draft.effort === "default" ? t("Provider default") : draft.effort;
  const validTimeout = () => Number.isFinite(draft.timeoutMinutes) && draft.timeoutMinutes > 0;
  const valid = () => validTimeout() && (!draft.enabled || (connected().includes(draft.provider) && ready && !loading && Boolean(selectedModel()) && efforts().includes(draft.effort)));
  const changed = () => Object.keys(empty()).some(key => saved[key] !== draft[key]);

  function providerIcon(id) {
    const icon = document.createElement(icons[id] ? "img" : "span");
    if (icons[id]) {
      icon.src = `../assets/icons/${icons[id]}`;
      icon.alt = "";
      icon.draggable = false;
      icon.className = `provider-icon chat-provider-logo${window.YAAMProviders.get(id)?.monochrome ? " provider-icon-mono" : ""}`;
    } else icon.className = "chat-provider-icon";
    return icon;
  }

  function renderState() {
    field("enabled").checked = draft.enabled;
    field("enabled").disabled = busy;
    field("options").classList.toggle("hidden", !draft.enabled);
    field("provider-button").disabled = busy;
    field("timeout").disabled = busy || !draft.enabled;
    if (document.activeElement !== field("timeout") || !draft.enabled)
      field("timeout").value = Number.isFinite(draft.timeoutMinutes) ? String(draft.timeoutMinutes) : "";
    field("timeout").setCustomValidity(validTimeout() ? "" : t("Enter a timeout greater than zero minutes."));
    const summary = [labels[draft.provider] ? t(labels[draft.provider]) : "", selectedModel()?.label || draft.model, effortLabel()].filter(Boolean).join(" · ");
    field("selection").textContent = summary || t("Choose a connected provider, model and effort for typing hints.");
    field("provider-symbol").replaceChildren(providerIcon(draft.provider));
    field("provider-button").querySelector(".connector-light").dataset.status = connected().includes(draft.provider) ? "connected" : "unknown";
    const caption = `${t("Model settings")}${summary ? `: ${summary}` : ""}`;
    field("provider-button").removeAttribute("data-i18n-aria");
    field("provider-button").setAttribute("aria-label", caption);
    field("provider-button").title = caption;
    field("apply").disabled = busy || !changed() || !valid();
    field("status").textContent = statusKey ? t(statusKey) : "";
    field("catalog-error").classList.toggle("hidden", !errorKey);
    field("catalog-error").textContent = errorKey ? t(errorKey) : "";
    form.setAttribute("aria-busy", String(busy));
  }

  function renderProviderList() {
    const providers = connected();
    field("provider-list").replaceChildren();
    field("provider-empty").classList.toggle("hidden", providers.length > 0);
    for (const id of providers) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = `chat-provider-option${id === draft.provider ? " is-current" : ""}`;
      button.dataset.provider = id;
      button.setAttribute("aria-pressed", String(id === draft.provider));
      const label = document.createElement("span");
      label.textContent = t(labels[id]);
      const light = document.createElement("span");
      light.className = "connector-light";
      light.dataset.status = "connected";
      light.setAttribute("aria-hidden", "true");
      button.append(providerIcon(id), label, light);
      button.addEventListener("click", async () => {
        if (id === draft.provider && (ready || loading)) return;
        draft.provider = id;
        draft.model = "";
        draft.effort = "";
        statusKey = "";
        renderProviderList();
        await loadCatalog();
        field("provider-list").querySelector(`[data-provider="${id}"]`)?.focus({ preventScroll: true });
      });
      field("provider-list").append(button);
    }
  }

  function renderModels() {
    field("llm-options").classList.toggle("hidden", !draft.provider);
    const select = field("model");
    select.replaceChildren();
    const placeholder = new Option(t(loading ? "Loading models..." : "Model"), "");
    select.append(placeholder);
    for (const model of catalog.models) select.append(new Option(model.label || model.id, model.id));
    select.value = draft.model;
    select.disabled = busy || loading || !ready;
    select.setAttribute("aria-busy", String(loading));
    select.title = selectedModel()?.label || draft.model || t("Model");
    renderEffort();
  }

  function renderEffort() {
    const choices = efforts();
    field("model").title = selectedModel()?.label || draft.model || t("Model");
    field("effort").max = String(choices.length - 1);
    field("effort").value = String(Math.max(0, choices.indexOf(draft.effort)));
    field("effort").disabled = busy || loading || !selectedModel() || choices.length === 1;
    field("effort").setAttribute("aria-valuetext", effortLabel());
    field("effort-value").textContent = effortLabel();
    renderState();
    positionMenu();
  }

  function chooseModelDefaults() {
    if (!selectedModel()) draft.model = catalog.defaultModel || catalog.models[0]?.id || "";
    const choices = efforts();
    if (!choices.includes(draft.effort)) {
      const preferred = selectedModel()?.defaultEffort;
      draft.effort = choices.includes(preferred) ? preferred : choices[Math.min(1, choices.length - 1)] || "";
    }
  }

  async function loadCatalog() {
    if (!connected().includes(draft.provider)) return;
    const request = ++token;
    loading = true;
    ready = false;
    errorKey = "";
    catalog = { models: [], efforts: [] };
    renderModels();
    let result;
    try { result = await window.YAAM?.listProviderModels?.(draft.provider); }
    catch { result = null; }
    if (request !== token) return;
    loading = false;
    ready = Boolean(result?.ok && result.models?.length);
    if (ready) {
      catalog = result;
      chooseModelDefaults();
    } else errorKey = "Could not load models.";
    renderModels();
  }

  function positionMenu() {
    const menu = field("provider-menu");
    if (menu.classList.contains("hidden")) return;
    const button = field("provider-button").getBoundingClientRect();
    const box = menu.getBoundingClientRect();
    menu.style.left = `${Math.max(8, Math.min(button.right - box.width, innerWidth - box.width - 8))}px`;
    menu.style.top = `${Math.max(8, Math.min(button.bottom + 8, innerHeight - box.height - 8))}px`;
  }

  function closeMenu(focus = false) {
    const menu = field("provider-menu");
    if (menu.matches(":popover-open")) menu.hidePopover();
    menu.classList.add("hidden");
    field("provider-button").setAttribute("aria-expanded", "false");
    if (focus) field("provider-button").focus({ preventScroll: true });
  }

  function openMenu() {
    renderProviderList();
    const menu = field("provider-menu");
    menu.classList.remove("hidden");
    if (!menu.matches(":popover-open")) menu.showPopover();
    field("provider-button").setAttribute("aria-expanded", "true");
    positionMenu();
    menu.focus({ preventScroll: true });
    if (draft.provider && !ready && !loading) void loadCatalog();
  }

  field("provider-button").addEventListener("click", () => field("provider-menu").classList.contains("hidden") ? openMenu() : closeMenu());
  field("provider-close").addEventListener("click", () => closeMenu(true));
  document.addEventListener("pointerdown", event => {
    if (!field("provider-menu").contains(event.target) && !field("provider-button").contains(event.target)) closeMenu();
  });
  document.addEventListener("keydown", event => {
    if (event.key === "Escape" && !field("provider-menu").classList.contains("hidden")) { event.preventDefault(); closeMenu(true); }
  });
  window.addEventListener("resize", positionMenu);
  document.addEventListener("scroll", positionMenu, { capture: true, passive: true });
  field("enabled").addEventListener("change", () => {
    draft.enabled = field("enabled").checked;
    statusKey = "";
    if (!draft.enabled) {
      // Disabling must still work if the now-hidden field was mid-edit.
      if (!validTimeout()) draft.timeoutMinutes = saved.timeoutMinutes;
      closeMenu();
    }
    renderState();
    if (draft.enabled && draft.provider && !ready && !loading) void loadCatalog();
  });
  field("model").addEventListener("change", () => {
    draft.model = field("model").value;
    draft.effort = "";
    if (selectedModel()) chooseModelDefaults();
    statusKey = "";
    renderEffort();
  });
  field("effort").addEventListener("input", () => {
    draft.effort = efforts()[Number(field("effort").value)] || "";
    statusKey = "";
    renderEffort();
  });
  field("timeout").addEventListener("input", () => {
    draft.timeoutMinutes = field("timeout").valueAsNumber;
    statusKey = "";
    renderState();
  });

  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (busy || !valid() || !changed()) return;
    busy = true;
    statusKey = "";
    closeMenu();
    renderModels();
    try {
      const result = await window.YAAM?.setTypingHints?.({ ...draft });
      if (!result?.ok) statusKey = result?.errorKey || "Could not save typing hints settings.";
      else {
        saved = { ...(result.config || draft) };
        draft = { ...saved };
        statusKey = "Settings saved.";
        window.dispatchEvent(new CustomEvent("YAAM:typing-hints-settings-changed", { detail: { ...saved } }));
      }
    } catch { statusKey = "Could not save typing hints settings."; }
    finally { busy = false; renderModels(); }
  });

  window.addEventListener("YAAM:language-changed", () => { renderProviderList(); renderModels(); });
  window.addEventListener("YAAM:connectors-changed", () => {
    if (draft.provider && !connected().includes(draft.provider)) {
      ++token;
      loading = false;
      ready = false;
      catalog = { models: [], efforts: [] };
    }
    renderProviderList();
    renderModels();
  });
  window.addEventListener("YAAM:settings-section-changed", event => {
    if (event.detail?.id !== "writing-assistance") { closeMenu(); return; }
    renderProviderList();
    if (draft.enabled && draft.provider && !ready && !loading) void loadCatalog();
  });
  renderProviderList();
  renderModels();
})();
