const GRID = 24;
const MIN_ZOOM = 0.25;
const MAX_ZOOM = 4;
const SNAP_PX = 8;
const NAME_PATTERN = /^[A-Za-z0-9]{1,50}$/;
const DEFAULT_AGENT_ROLE = "Unassigned";
const KB_DOC_TYPES = [
  "Incidents",
  "UI Design Principles",
  "Infrastructure Topology",
  "Architecture Design Principles",
];
const DEFAULT_KB_DOC_TYPE = KB_DOC_TYPES[0];
const AGENT_ROLES = [
  "Unassigned",
  "Elucidate",
  "Document",
  "Implement or fix",
  "Review",
  "Deploy",
  "Test",
  "Custom",
  "Dynamic",
];
const PIN_IN = "top";
const PIN_OUT = "bottom";
const START_NODE_NAME = "__start__";
const STOP_NODE_NAME = "__stop__";
const AGENT_PINS = [PIN_IN, PIN_OUT];
const OUT_PIN = /^out([1-9]\d{0,2})$/;
const IN_PIN = /^in([1-9]\d{0,2})$/;
const MIN_PARALLEL_WAYS = 2;
const MAX_PARALLEL_WAYS = 32;
const PIN_NORMAL = {
  top: { x: 0, y: -1 },
  bottom: { x: 0, y: 1 },
  true: { x: 1, y: 0.45 },
  false: { x: -1, y: 0.45 },
};

const SIDEBAR_COLLAPSED_PX = 60;
const SIDEBAR_MIN_PX = 60;
const SETTINGS_MIN_PX = 200;
const SIDEBAR_MAX_PX = 480;
const CANVAS_MIN_PX = 280;

function visiblePanelWidth(el) {
  if (!el || el.classList.contains("hidden")) return 0;
  return el.getBoundingClientRect().width;
}

function leftSidebarFitWidth() {
  if (!sidebar) return 200;
  const menu = sidebar.querySelector(".menu");
  const link = sidebar.querySelector(".menu a");
  const icon = sidebar.querySelector(".workflow-icon, .usage-icon, .kb-icon");
  const menuPad = menu
    ? (parseFloat(getComputedStyle(menu).paddingLeft) || 0) +
      (parseFloat(getComputedStyle(menu).paddingRight) || 0)
    : 0;
  const linkStyle = link ? getComputedStyle(link) : null;
  const linkPad = linkStyle
    ? (parseFloat(linkStyle.paddingLeft) || 0) + (parseFloat(linkStyle.paddingRight) || 0)
    : 0;
  const gap = linkStyle
    ? parseFloat(linkStyle.columnGap || linkStyle.gap) || 12
    : 12;
  const iconW = icon ? icon.getBoundingClientRect().width : 20;
  let maxLabel = 0;
  for (const label of sidebar.querySelectorAll(".sidebar-label")) {
    const cs = getComputedStyle(label);
    const probe = document.createElement("span");
    probe.textContent = label.textContent || "";
    probe.style.cssText = [
      "position:absolute",
      "left:-9999px",
      "top:0",
      "white-space:nowrap",
      `font:${cs.font}`,
      `letter-spacing:${cs.letterSpacing}`,
    ].join(";");
    document.body.append(probe);
    maxLabel = Math.max(maxLabel, probe.getBoundingClientRect().width);
    probe.remove();
  }
  return Math.ceil(menuPad + linkPad + iconW + gap + maxLabel + 8);
}

function applySidebarWidth(panel, widthVar, px, minWidth) {
  const target =
    widthVar === "--settings-sidebar-width" ? document.documentElement : panel;
  // Keep the user's chosen proportion responsive as the window changes size.
  // CSS also bounds it on smaller screens, without a resize observer or polling.
  const percent = (px / Math.max(1, document.documentElement.clientWidth)) * 100;
  target.style.setProperty(widthVar, `clamp(${minWidth}px, ${percent}vw, max(${SIDEBAR_MAX_PX}px, 24vw))`);
}

function clampPanelWidth(panel, next, minWidth) {
  const others = [
    sidebar,
    agentSettings,
    shellSettings,
    textSettings,
    writeSettings,
    printSettings,
    computeSettings,
    openSettings,
    parallelSettings,
    document.getElementById("chat-history"),
    document.getElementById("code-explorer"),
  ].reduce((sum, el) => {
    if (!el || el === panel) return sum;
    return sum + visiblePanelWidth(el);
  }, 12);
  const max = Math.min(
    Math.max(SIDEBAR_MAX_PX, document.documentElement.clientWidth * 0.24),
    Math.max(minWidth, document.documentElement.clientWidth - others - CANVAS_MIN_PX)
  );
  return Math.min(max, Math.max(minWidth, next));
}

function bindDividerResize(divider, panel, { side, minWidth, collapsedWidth, widthVar, onToggle }) {
  if (!divider || !panel) return;
  let dragging = false;
  let moved = false;
  let startX = 0;
  let startW = 0;
  let fitWidth = 0;

  divider.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    dragging = true;
    moved = false;
    startX = event.clientX;
    startW = panel.getBoundingClientRect().width;
    fitWidth = collapsedWidth ? leftSidebarFitWidth() : 0;
    panel.classList.add("is-resizing");
    divider.classList.add("is-dragging");
    divider.setPointerCapture(event.pointerId);
    event.preventDefault();
  });

  divider.addEventListener("pointermove", (event) => {
    if (!dragging) return;
    const dx = event.clientX - startX;
    if (Math.abs(dx) > 2) moved = true;
    if (!moved) return;
    const delta = side === "left" ? dx : -dx;
    const next = clampPanelWidth(panel, startW + delta, minWidth);
    if (collapsedWidth) {
      const collapseBelow = Math.max(collapsedWidth + 8, fitWidth);
      if (next < collapseBelow) {
        panel.classList.add("is-collapsed");
      } else {
        panel.classList.remove("is-collapsed");
        applySidebarWidth(panel, widthVar, next, minWidth);
      }
    } else {
      applySidebarWidth(panel, widthVar, next, minWidth);
    }
  });

  function stopDrag(event) {
    if (!dragging) return;
    dragging = false;
    panel.classList.remove("is-resizing");
    divider.classList.remove("is-dragging");
    if (divider.hasPointerCapture(event.pointerId)) {
      divider.releasePointerCapture(event.pointerId);
    }
  }

  divider.addEventListener("pointerup", stopDrag);
  divider.addEventListener("pointercancel", stopDrag);
  divider.addEventListener("dblclick", (event) => {
    event.preventDefault();
    if (moved) return;
    if (collapsedWidth) {
      if (panel.classList.contains("is-collapsed")) {
        panel.classList.remove("is-collapsed");
      } else {
        panel.classList.add("is-collapsed");
      }
      return;
    }
    onToggle?.();
  });
}

const sidebar = document.getElementById("project-sidebar");
const divider = document.getElementById("sidebar-divider");
bindDividerResize(divider, sidebar, {
  side: "left",
  minWidth: SIDEBAR_MIN_PX,
  collapsedWidth: SIDEBAR_COLLAPSED_PX,
  widthVar: "--project-sidebar-width",
});

const canvas = document.getElementById("workflow-canvas");
const world = document.getElementById("workflow-world");
const menu = document.getElementById("workflow-menu");
const agentMenu = document.getElementById("agent-menu");
const dialog = document.getElementById("agent-name-dialog");
const nameInput = document.getElementById("agent-name-input");
const nameError = document.getElementById("agent-name-error");
const agentCreateProvider = document.getElementById("agent-create-provider");
const agentCreateModel = document.getElementById("agent-create-model");
const agentCreateEffort = document.getElementById("agent-create-effort");
const agentCreateStatus = document.getElementById("agent-create-status");
const agentCreateRetry = document.getElementById("agent-create-retry");
const agentCreateConfirm = document.getElementById("agent-name-confirm");
const gridBtn = document.getElementById("canvas-grid");
const runBtn = document.getElementById("canvas-run");
const runsBtn = document.getElementById("canvas-runs");
const selectBtn = document.getElementById("canvas-select");
const zoomInBtn = document.getElementById("canvas-zoom-in");
const zoomOutBtn = document.getElementById("canvas-zoom-out");
const homeBtn = document.getElementById("canvas-home");
const agentSettings = document.getElementById("agent-settings");
const agentSettingsDivider = document.getElementById("agent-settings-divider");
const agentSettingsName = document.getElementById("agent-settings-name");
const agentSettingsError = document.getElementById("agent-settings-error");
const agentSettingsSave = document.getElementById("agent-settings-save");
const agentSettingsOpen = document.getElementById("agent-settings-open");
const agentTestExecution = document.getElementById("agent-test-execution");
const shellSettings = document.getElementById("shell-settings");
const shellSettingsDivider = document.getElementById("shell-settings-divider");
const shellSettingsSave = document.getElementById("shell-settings-save");
const shellCommand = document.getElementById("shell-command");
const shellKind = document.getElementById("shell-kind");
const shellTimeout = document.getElementById("shell-timeout");
const shellSettingsError = document.getElementById("shell-settings-error");
const textSettings = document.getElementById("text-settings");
const textSettingsDivider = document.getElementById("text-settings-divider");
const textSettingsSave = document.getElementById("text-settings-save");
const textField = document.getElementById("text-settings-text");
const writeSettings = document.getElementById("write-settings");
const writeSettingsDivider = document.getElementById("write-settings-divider");
const writeSettingsSave = document.getElementById("write-settings-save");
const writePathField = document.getElementById("write-settings-path");
const writeSourceSelect = document.getElementById("write-settings-source");
const writeSettingsError = document.getElementById("write-settings-error");
const printSettings = document.getElementById("print-settings");
const printSettingsDivider = document.getElementById("print-settings-divider");
const printSettingsSave = document.getElementById("print-settings-save");
const printSourceSelect = document.getElementById("print-settings-source");
const printAsyncSelect = document.getElementById("print-settings-async");
const printSettingsError = document.getElementById("print-settings-error");
const printCreateDialog = document.getElementById("print-create-dialog");
const printCreateSource = document.getElementById("print-create-source");
const printCreateAsync = document.getElementById("print-create-async");
const printCreateConfirm = document.getElementById("print-create-confirm");
const printCreateError = document.getElementById("print-create-error");
const agentRolePicker = document.getElementById("agent-role-picker");
const agentRoleButton = document.getElementById("agent-role-button");
const agentRoleMenu = document.getElementById("agent-role-menu");
const agentRoleLight = document.getElementById("agent-role-light");
const agentRoleLabel = document.getElementById("agent-role-label");
const agentRoleCustom = document.getElementById("agent-role-custom");
const agentRoleDynamic = document.getElementById("agent-role-dynamic");
const agentRoleValue = document.getElementById("agent-role-value");
const agentRoleColor = document.getElementById("agent-role-color");
const agentRoleTextSource = document.getElementById("agent-role-text-source");
const agentRoleColorSource = document.getElementById("agent-role-color-source");
const agentRoleError = document.getElementById("agent-role-error");
const agentProvider = document.getElementById("agent-provider");
const agentProviderHint = document.getElementById("agent-provider-hint");
const agentLlmOptions = document.getElementById("agent-llm-options");
const agentLlmDynamic = document.getElementById("agent-llm-dynamic");
const agentProviderSource = document.getElementById("agent-provider-source");
const agentModelSource = document.getElementById("agent-model-source");
const agentEffortSource = document.getElementById("agent-effort-source");
const agentLlmDynamicError = document.getElementById("agent-llm-dynamic-error");
const agentModel = document.getElementById("agent-model");
const agentModelStatus = document.getElementById("agent-model-status");
const agentEffortWrap = document.getElementById("agent-effort-wrap");
const agentEffort = document.getElementById("agent-effort");
const agentEffortValue = document.getElementById("agent-effort-value");
const agentPreamble = document.getElementById("agent-preamble");
const agentIncludeName = document.getElementById("agent-include-name");
const agentIncludeRole = document.getElementById("agent-include-role");
const agentTimeout = document.getElementById("agent-timeout");
const alignGuides = document.getElementById("align-guides");
const edgeLayer = document.getElementById("workflow-edges");
const edgeMenu = document.getElementById("edge-menu");
const deleteEdgeBtn = document.getElementById("delete-edge");
const selectionMarquee = document.getElementById("selection-marquee");
const selectionMenu = document.getElementById("selection-menu");
const deleteSelectionBtn = document.getElementById("delete-selection");
const copyAgentBtn = document.getElementById("copy-llm-agent");
const copySelectionBtn = document.getElementById("copy-selection");
const pasteAgentsBtn = document.getElementById("paste-agents");
const addShellBtn = document.getElementById("add-shell");
const addTextBtn = document.getElementById("add-text");
const addWriteBtn = document.getElementById("add-write");
const addPrintBtn = document.getElementById("add-print");
const addOpenBtn = document.getElementById("add-open");
const addEvaluateBtn = document.getElementById("add-evaluate");
const addNumberBtn = document.getElementById("add-number");
const addBooleanBtn = document.getElementById("add-boolean");
const addColorBtn = document.getElementById("add-color");
const addComputeBtn = document.getElementById("add-compute");
const addParallelBtn = document.getElementById("add-parallel");
const addIfBtn = document.getElementById("add-if");
const ifSettings = document.getElementById("if-settings");
const ifSettingsDivider = document.getElementById("if-settings-divider");
const ifSettingsSave = document.getElementById("if-settings-save");
const ifSourceField = document.getElementById("if-settings-source");
const ifSettingsError = document.getElementById("if-settings-error");
const openSettings = document.getElementById("open-settings");
const openSettingsDivider = document.getElementById("open-settings-divider");
const openSettingsSave = document.getElementById("open-settings-save");
const openPathField = document.getElementById("open-settings-path");
const openSettingsError = document.getElementById("open-settings-error");
const evaluateSettings = document.getElementById("evaluate-settings");
const evaluateSettingsDivider = document.getElementById("evaluate-settings-divider");
const evaluateSettingsSave = document.getElementById("evaluate-settings-save");
const evaluateTypeField = document.getElementById("evaluate-settings-type");
const evaluateLeftField = document.getElementById("evaluate-settings-left");
const evaluateOperatorField = document.getElementById("evaluate-settings-operator");
const evaluateRightField = document.getElementById("evaluate-settings-right");
const evaluateSettingsError = document.getElementById("evaluate-settings-error");
const numberSettings = document.getElementById("number-settings");
const numberSettingsDivider = document.getElementById("number-settings-divider");
const numberSettingsSave = document.getElementById("number-settings-save");
const numberValueField = document.getElementById("number-settings-value");
const numberSettingsError = document.getElementById("number-settings-error");
const booleanSettings = document.getElementById("boolean-settings");
const colorSettings = document.getElementById("color-settings");
const booleanSettingsDivider = document.getElementById("boolean-settings-divider");
const colorSettingsDivider = document.getElementById("color-settings-divider");
const booleanSettingsSave = document.getElementById("boolean-settings-save");
const colorSettingsSave = document.getElementById("color-settings-save");
const booleanValueField = document.getElementById("boolean-settings-value");
const colorValueField = document.getElementById("color-settings-value");
const colorPicker = document.getElementById("color-settings-picker");
const colorPickerWrap = colorPicker?.closest(".color-settings-picker-wrap");
const colorPickerSwatch = colorPickerWrap?.querySelector(".color-settings-picker-swatch");
const textSettingsError = document.getElementById("text-settings-error");
const booleanSettingsError = document.getElementById("boolean-settings-error");
const colorSettingsError = document.getElementById("color-settings-error");
const computeSettings = document.getElementById("compute-settings");
const computeSettingsDivider = document.getElementById("compute-settings-divider");
const computeSettingsSave = document.getElementById("compute-settings-save");
const computeSettingsError = document.getElementById("compute-settings-error");
const computeFields = Object.fromEntries(["left", "operator", "right"].map(key => [key, document.getElementById(`compute-settings-${key}`)]));
const computeCreateDialog = document.getElementById("compute-create-dialog");
const computeCreateConnection = document.getElementById("compute-create-connection");
const computeCreateConfirm = document.getElementById("compute-create-confirm");
const computeCreateError = document.getElementById("compute-create-error");
const computeCreateFields = Object.fromEntries(["left", "operator", "right"].map(key => [key, document.getElementById(`compute-create-${key}`)]));
const kbEditor = document.getElementById("kb-editor");
const kbEditorDivider = document.getElementById("kb-editor-divider");
const kbEditorText = document.getElementById("kb-editor-text");
const kbEditorTitle = document.getElementById("kb-editor-title");
const kbEditorSave = document.getElementById("kb-editor-save");
const kbEditorSaved = document.getElementById("kb-editor-saved");
const kbEditorPreview = document.getElementById("kb-editor-preview");
const kbEditorActions = document.getElementById("kb-editor-actions");
const kbEditorModePreview = document.getElementById("kb-editor-mode-preview");
const kbEditorModeEdit = document.getElementById("kb-editor-mode-edit");
const addMergeBtn = document.getElementById("add-merge");
const addStartBtn = document.getElementById("add-start-point");
const addStopBtn = document.getElementById("add-stop-point");
const parallelSettings = document.getElementById("parallel-settings");
const parallelSettingsDivider = document.getElementById("parallel-settings-divider");
const parallelSettingsSave = document.getElementById("parallel-settings-save");
const parallelWaysField = document.getElementById("parallel-settings-ways");
const parallelSettingsError = document.getElementById("parallel-settings-error");
const waysDialog = document.getElementById("parallel-ways-dialog");
const waysInput = document.getElementById("parallel-ways-input");
const waysError = document.getElementById("parallel-ways-error");
const executionDialog = document.getElementById("execution-dialog");
const executionStatus = document.getElementById("execution-status");
const executionOutput = document.getElementById("execution-output");
const executionClose = document.getElementById("execution-close");
const runDialog = document.getElementById("run-dialog");
const runIdInput = document.getElementById("run-id-input");
const runIdError = document.getElementById("run-id-error");
const runColorInput = document.getElementById("run-color-input");
const runStartInput = document.getElementById("run-start-input");
const runStartClear = document.getElementById("run-start-clear");
const runStartError = document.getElementById("run-start-error");
const runDialogCancel = document.getElementById("run-dialog-cancel");
const runDialogConfirm = document.getElementById("run-dialog-confirm");
const runsDialog = document.getElementById("runs-dialog");
const runsList = document.getElementById("runs-list");
const runsEmpty = document.getElementById("runs-empty");
const runsDialogClose = document.getElementById("runs-dialog-close");
const runsDialogClear = document.getElementById("runs-dialog-clear");
const runErrorDialog = document.getElementById("run-error-dialog");
const runErrorContent = document.getElementById("run-error-content");
const runErrorId = document.getElementById("run-error-id");
const runErrorClose = document.getElementById("run-error-close");

if (
  canvas &&
  world &&
  menu &&
  agentMenu &&
  dialog &&
  nameInput &&
  nameError &&
  gridBtn &&
  runBtn &&
  runsBtn &&
  selectBtn &&
  zoomInBtn &&
  zoomOutBtn &&
  homeBtn &&
  agentSettings &&
  agentSettingsDivider &&
  agentSettingsName &&
  agentSettingsError &&
  agentSettingsSave &&
  agentSettingsOpen &&
  agentTestExecution &&
  shellSettings &&
  shellSettingsDivider &&
  shellSettingsSave &&
  shellCommand &&
  shellKind &&
  shellTimeout &&
  shellSettingsError &&
  textSettings &&
  textSettingsDivider &&
  textSettingsSave &&
  textField &&
  textSettingsError &&
  writeSettings &&
  writeSettingsDivider &&
  writeSettingsSave &&
  writePathField &&
  writeSourceSelect &&
  printSettings &&
  printSettingsDivider &&
  printSettingsSave &&
  printSourceSelect &&
  printAsyncSelect &&
  addOpenBtn &&
  addEvaluateBtn &&
  addNumberBtn &&
  addBooleanBtn &&
  addColorBtn &&
  addComputeBtn &&
  computeSettings &&
  computeSettingsDivider &&
  computeSettingsSave &&
  computeCreateDialog &&
  openSettings &&
  openSettingsDivider &&
  openSettingsSave &&
  openPathField &&
  openSettingsError &&
  evaluateSettings &&
  evaluateSettingsDivider &&
  evaluateSettingsSave &&
  evaluateTypeField &&
  evaluateLeftField &&
  evaluateOperatorField &&
  evaluateRightField &&
  evaluateSettingsError &&
  numberSettings &&
  numberSettingsDivider &&
  numberSettingsSave &&
  numberValueField &&
  numberSettingsError &&
  booleanSettings &&
  colorSettings &&
  booleanSettingsDivider &&
  colorSettingsDivider &&
  booleanSettingsSave &&
  colorSettingsSave &&
  booleanValueField &&
  colorValueField &&
  colorPicker &&
  colorPickerWrap &&
  colorPickerSwatch &&
  booleanSettingsError &&
  colorSettingsError &&
  agentRolePicker &&
  agentRoleButton &&
  agentRoleMenu &&
  agentRoleLight &&
  agentRoleLabel &&
  agentProvider &&
  agentProviderHint &&
  agentLlmOptions &&
  agentLlmDynamic &&
  agentProviderSource &&
  agentModelSource &&
  agentEffortSource &&
  agentLlmDynamicError &&
  agentModel &&
  agentModelStatus &&
  agentEffortWrap &&
  agentEffort &&
  agentEffortValue &&
  agentPreamble &&
  agentIncludeName &&
  agentIncludeRole &&
  agentTimeout &&
  alignGuides &&
  edgeLayer &&
  edgeMenu &&
  deleteEdgeBtn &&
  selectionMarquee &&
  selectionMenu &&
  deleteSelectionBtn &&
  copyAgentBtn &&
  copySelectionBtn &&
  pasteAgentsBtn &&
  addShellBtn &&
  addTextBtn &&
  addWriteBtn &&
  addPrintBtn &&
  addParallelBtn &&
  addIfBtn &&
  addMergeBtn &&
  ifSettings &&
  ifSettingsDivider &&
  ifSettingsSave &&
  ifSourceField &&
  ifSettingsError &&
  addStartBtn &&
  addStopBtn &&
  parallelSettings &&
  parallelSettingsDivider &&
  parallelSettingsSave &&
  parallelWaysField &&
  parallelSettingsError &&
  waysDialog &&
  waysInput &&
  waysError &&
  executionDialog &&
  executionStatus &&
  executionOutput &&
  executionClose &&
  runDialog &&
  runIdInput &&
  runIdError &&
  runColorInput &&
  runStartInput &&
  runStartClear &&
  runStartError &&
  runDialogCancel &&
  runDialogConfirm &&
  runsDialog &&
  runsList &&
  runsEmpty &&
  runsDialogClose &&
  runsDialogClear &&
  runErrorDialog &&
  runErrorContent &&
  runErrorId &&
  runErrorClose
) {
  let kbEditorPath = "";
  let kbEditorMode = "preview";
  let kbEditorRequest = 0;
  let kbEditorOriginal = "";
  let kbEditorSaveRequest = 0;
  let kbFileOperations = Promise.resolve();
  let kbEditorWriting = false;
  let kbEditorMutations = 0;
  let runPollTimer = null;
  let panX = 0;
  let panY = 0;
  let zoom = 1;
  let panning = false;
  let movingNode = null;
  let movingGroup = [];
  let nodeMoved = false;
  let nodeBoxCache = null;
  let dragRenderFrame = 0;
  let pendingDragRender = null;
  let lastX = 0;
  let lastY = 0;
  let dragStartX = 0;
  let dragStartY = 0;
  let dragPointerX = 0;
  let dragPointerY = 0;
  let dragPointerId = null;
  let spawnX = 0;
  let spawnY = 0;
  let dirty = false;
  let graphVersion = 0;
  let workflowSnapshot = null;
  let workflowSaves = Promise.resolve();
  let projectName = "YAAM";
  let settingsNode = null;
  let shellSettingsNode = null;
  let shellSettingsRequest = 0;
  let textSettingsNode = null;
  let writeSettingsNode = null;
  let writeSettingsRequest = 0;
  let writePathRequest = 0;
  let openPathRequest = 0;
  let writeSettingsLoading = null;
  const writePending = new Set();
  const writeNodeRequests = new WeakMap();
  const writeNodeTasks = new WeakMap();
  let referenceTopologyKey = "";
  let referenceRefreshQueued = false;
  let printSettingsNode = null;
  let printSettingsRequest = 0;
  let printSettingsLoading = null;
  let printCreateRequest = 0;
  let printCreatePoint = null;
  let printCreateName = "";
  const printPending = new Set();
  const printPastes = new Set();
  const printNodeRequests = new WeakMap();
  const printNodeTasks = new WeakMap();
  let openSettingsNode = null;
  let evaluateSettingsNode = null;
  let evaluateSettingsRequest = 0;
  let numberSettingsNode = null;
  let booleanSettingsNode = null;
  const templatePending = new Set();
  const templateNodeRequests = new WeakMap();
  const templateNodeTasks = new WeakMap();
  let colorSettingsNode = null;
  let computeSettingsNode = null;
  let computeSettingsRequest = 0;
  let computeSettingsLoading = null;
  let computeCreateRequest = 0;
  let computeCreatePoint = null;
  let computeCreateName = "";
  const computePending = new Set();
  const computeNodeRequests = new WeakMap();
  const computeNodeTasks = new WeakMap();
  let parallelSettingsNode = null;
  let ifSettingsNode = null;
  let ifSettingsRequest = 0;
  let pendingWaysKind = "parallel";
  let pendingRole = DEFAULT_AGENT_ROLE;
  let roleSettingsRequest = 0;
  let roleSettingsLoading = null;
  let preambleManagedPrefix = "";
  const rolePending = new Set();
  const roleNodeRequests = new WeakMap();
  const roleNodeTasks = new WeakMap();
  let pendingProvider = "";
  let pendingProviderValue = "";
  let pendingModel = "";
  let pendingEffort = "";
  let pendingIncludeName = "false";
  let pendingIncludeRole = "false";
  let pendingTimeout = "0";
  let pendingKb = [];
  let providerCatalog = { models: [], efforts: [] };
  let catalogToken = 0;
  let agentCreateSession = 0;
  let agentCreateCatalogRequest = 0;
  let agentCreateFormVersion = 0;
  let agentCreateValidating = false;
  let agentCreateLoading = false;
  let agentCreatePosition = null;
  let agentCreateCatalog = { models: [], efforts: [] };
  const workflowView = document.getElementById("workflow-view");
  let edges = [];
  let edgesNeedRender = false;
  let selectedEdges = new Set();
  let wiring = null;
  let contextEdge = null;
  let selectMode = false;
  let selecting = false;
  let selectStartX = 0;
  let selectStartY = 0;
  let clipboard = null;
  let copyRequest = 0;
  let copyPending = null;

  function moduleTypeOf(nodeOrType) {
    const type =
      typeof nodeOrType === "string" ? nodeOrType : nodeOrType?.dataset?.type;
    if (
      type === "shell" ||
      type === "text" ||
      type === "write" ||
      type === "print" ||
      type === "open" ||
      type === "evaluate" ||
      type === "number" ||
      type === "boolean" ||
      type === "color" ||
      type === "compute" ||
      type === "parallel" ||
      type === "merge" ||
      type === "if" ||
      type === "start" ||
      type === "stop"
    ) {
      return type;
    }
    return "llm";
  }

  function applyView() {
    const size = GRID * zoom;
    canvas.style.backgroundSize = `${size}px ${size}px`;
    canvas.style.backgroundPosition = `${panX}px ${panY}px`;
    world.style.transform = `translate(${panX}px, ${panY}px) scale(${zoom})`;
  }

  function clampZoom(value) {
    return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, value));
  }

  function canvasCenter() {
    const rect = canvas.getBoundingClientRect();
    return { x: rect.width / 2, y: rect.height / 2 };
  }

  function zoomAt(point, factor) {
    const nextZoom = clampZoom(zoom * factor);
    const ratio = nextZoom / zoom;
    panX = point.x - (point.x - panX) * ratio;
    panY = point.y - (point.y - panY) * ratio;
    zoom = nextZoom;
    applyView();
  }

  function resetView() {
    panX = 0;
    panY = 0;
    zoom = 1;
    applyView();
  }

  function canvasPoint(event) {
    const rect = canvas.getBoundingClientRect();
    return {
      x: event.clientX - rect.left,
      y: event.clientY - rect.top,
    };
  }

  function toWorld(event) {
    const point = canvasPoint(event);
    return {
      x: (point.x - panX) / zoom,
      y: (point.y - panY) / zoom,
    };
  }

  const addMenuWrap = document.getElementById("add-menu-wrap");
  const addMenuOpen = document.getElementById("add-menu-open");
  const addSubmenu = document.getElementById("add-submenu");
  const flowControlWrap = document.getElementById("flow-control-menu-wrap");
  const flowControlButton = document.getElementById("flow-control-menu-button");
  const flowControlSubmenu = document.getElementById("flow-control-submenu");
  const dataMenuWrap = document.getElementById("data-menu-wrap");
  const dataMenuButton = document.getElementById("data-menu-button");
  const dataSubmenu = document.getElementById("data-submenu");
  const filesMenuWrap = document.getElementById("files-menu-wrap");
  const filesMenuButton = document.getElementById("files-menu-button");
  const filesSubmenu = document.getElementById("files-submenu");
  const actionsMenuWrap = document.getElementById("actions-menu-wrap");
  const actionsMenuButton = document.getElementById("actions-menu-button");
  const actionsSubmenu = document.getElementById("actions-submenu");

  function closeActionsSubmenu() {
    actionsSubmenu?.classList.add("hidden");
    actionsMenuButton?.setAttribute("aria-expanded", "false");
  }

  function closeDataSubmenu() {
    dataSubmenu?.classList.add("hidden");
    dataMenuButton?.setAttribute("aria-expanded", "false");
  }

  function closeFilesSubmenu() {
    filesSubmenu?.classList.add("hidden");
    filesMenuButton?.setAttribute("aria-expanded", "false");
  }

  function closeFlowControlSubmenu() {
    flowControlSubmenu?.classList.add("hidden");
    flowControlButton?.setAttribute("aria-expanded", "false");
  }

  function closeAddSubmenu() {
    closeFlowControlSubmenu();
    closeDataSubmenu();
    closeFilesSubmenu();
    closeActionsSubmenu();
    addSubmenu?.classList.add("hidden");
    addSubmenu?.classList.remove("is-left");
    addMenuOpen?.setAttribute("aria-expanded", "false");
  }

  function openWorkflowSubmenu(submenu, wrap, button) {
    if (!submenu || !wrap) return;
    submenu.classList.remove("hidden");
    // Continue in the parent's direction, then flip if that side has no room.
    submenu.classList.toggle("is-left", Boolean(wrap.closest(".workflow-submenu")?.classList.contains("is-left")));
    submenu.style.top = "-0.35rem";
    submenu.style.left = "";
    submenu.style.right = "";
    button?.setAttribute("aria-expanded", "true");
    const pad = 8;
    const rect = submenu.getBoundingClientRect();
    if (rect.right > window.innerWidth - pad || rect.left < pad) {
      submenu.classList.toggle("is-left");
    }
    const placed = submenu.getBoundingClientRect();
    const anchor = wrap.getBoundingClientRect();
    const top = Math.max(pad, Math.min(placed.top, window.innerHeight - pad - placed.height));
    submenu.style.top = `${top - anchor.top}px`;
    // On narrow windows neither side may fit a third level in full.
    if (placed.left < pad || placed.right > window.innerWidth - pad) {
      const left = Math.max(pad, Math.min(placed.left, window.innerWidth - pad - placed.width));
      submenu.style.left = `${left - anchor.left}px`;
      submenu.style.right = "auto";
    }
  }

  function openAddSubmenu() {
    openWorkflowSubmenu(addSubmenu, addMenuWrap, addMenuOpen);
  }

  function openFlowControlSubmenu() {
    closeDataSubmenu();
    closeFilesSubmenu();
    closeActionsSubmenu();
    openWorkflowSubmenu(flowControlSubmenu, flowControlWrap, flowControlButton);
  }

  function openDataSubmenu() {
    closeFlowControlSubmenu();
    closeFilesSubmenu();
    closeActionsSubmenu();
    openWorkflowSubmenu(dataSubmenu, dataMenuWrap, dataMenuButton);
  }

  function openFilesSubmenu() {
    closeDataSubmenu();
    closeFlowControlSubmenu();
    closeActionsSubmenu();
    openWorkflowSubmenu(filesSubmenu, filesMenuWrap, filesMenuButton);
  }

  function openActionsSubmenu() {
    closeDataSubmenu();
    closeFilesSubmenu();
    closeFlowControlSubmenu();
    openWorkflowSubmenu(actionsSubmenu, actionsMenuWrap, actionsMenuButton);
  }

  function hideMenus() {
    menu.classList.add("hidden");
    agentMenu.classList.add("hidden");
    edgeMenu.classList.add("hidden");
    selectionMenu.classList.add("hidden");
    document.getElementById("kb-folder-menu")?.classList.add("hidden");
    closeAddSubmenu();
    closeRoleMenu();
  }

  function normalizeRole(role) {
    return AGENT_ROLES.includes(role) ? role : DEFAULT_AGENT_ROLE;
  }

  function variableRole(role) { return role === "Custom" || role === "Dynamic"; }

  function variableProvider(provider) { return provider === "Dynamic"; }

  function includeFlagValue(value) {
    if (value === true || value === "true") return "true";
    if (value === false || value === "false" || value == null || value === "") return "false";
    return String(value).trim() || "false";
  }

  function includeFlagOn(value) {
    return includeFlagValue(value) === "true";
  }

  function timeoutFlagValue(value) {
    if (value == null || value === "") return "0";
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value === 0 ? "0" : String(Math.floor(value));
    const text = String(value).trim();
    return text || "0";
  }

  function savedRoleConfig(node) {
    const role = normalizeRole(node.dataset.role);
    return { role, ...(variableRole(role) ? { roleValue: node.dataset.roleValue || "", roleColor: node.dataset.roleColor || "" } : {}) };
  }

  function roleColorAllowed(value) {
    return typeof value === "string" && /^(?:#[\da-f]{3,8}|rgb\([\d\s,]+\))$/i.test(value.trim()) && CSS.supports("color", value);
  }

  function refreshAgentNameLabel(node) {
    const label = node.querySelector(".agent-name");
    if (label) {
      label.textContent = node.dataset.name || "";
      label.title = node.dataset.name || "";
    }
  }

  function applyAgentRoleAppearance(node, resolved = null) {
    if (moduleTypeOf(node) !== "llm") return;
    const role = normalizeRole(node.dataset.role);
    let color = null;
    if (role === "Custom") color = node.dataset.roleColor;
    if (role === "Dynamic") color = resolved?.roleColor || "#fca5a5";
    node.classList.toggle("has-variable-role", variableRole(role));
    if (color && roleColorAllowed(color)) node.style.setProperty("--agent-role-color", color);
    else node.style.removeProperty("--agent-role-color");
    refreshAgentNameLabel(node);
  }

  function setAgentRole(node, role, config = {}) {
    node.dataset.role = normalizeRole(role);
    if (variableRole(node.dataset.role)) {
      node.dataset.roleValue = typeof config.roleValue === "string" ? config.roleValue : "";
      node.dataset.roleColor = typeof config.roleColor === "string" ? config.roleColor : "";
    } else { delete node.dataset.roleValue; delete node.dataset.roleColor; }
    applyAgentRoleAppearance(node);
  }

  function closeRoleMenu() {
    agentRoleMenu.classList.add("hidden");
    agentRoleButton.setAttribute("aria-expanded", "false");
  }

  function setRolePicker(role) {
    pendingRole = normalizeRole(role);
    agentRoleLight.dataset.role = pendingRole;
    agentRoleLabel.dataset.i18n = pendingRole;
    agentRoleLabel.textContent = t(pendingRole);
    agentRoleCustom.classList.toggle("hidden", pendingRole !== "Custom");
    agentRoleDynamic.classList.toggle("hidden", pendingRole !== "Dynamic");
    agentRoleLight.style.background = pendingRole === "Custom" ? agentRoleColor.value : "";
    for (const option of agentRoleMenu.querySelectorAll(".agent-role-option")) {
      option.classList.toggle("is-current", option.dataset.role === pendingRole);
    }
  }

  function fillRoleMenu() {
    agentRoleMenu.innerHTML = "";
    for (const role of AGENT_ROLES) {
      const option = document.createElement("button");
      option.type = "button";
      option.className = "agent-role-option";
      option.dataset.role = role;
      option.setAttribute("role", "option");

      const light = document.createElement("span");
      light.className = "role-light";
      light.dataset.role = role;

      const label = document.createElement("span");
      label.textContent = t(role);

      option.append(light, label);
      option.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        const body = preambleEditorBody();
        setRolePicker(role);
        closeRoleMenu();
        renderPreambleBody(body);
        setNameError("", agentRoleError);
        if (role === "Dynamic") void loadRoleOptions();
      });
      agentRoleMenu.append(option);
    }
  }

  function connectedProviders() {
    const connectors = window.YAAM?.getSettingsSync?.()?.connectors || {};
    return window.YAAMProviders.ids.filter(
      (provider) => connectors[provider] === "connected"
    );
  }

  function providerLabel(provider) {
    return t(window.YAAMProviders.labels[provider] || provider);
  }

  function setModelStatus(message, isError = false) {
    if (!message) {
      agentModelStatus.classList.add("hidden");
      agentModelStatus.textContent = "";
      return;
    }
    agentModelStatus.textContent = message;
    agentModelStatus.classList.toggle("text-error", isError);
    agentModelStatus.classList.toggle("text-base-content/60", !isError);
    agentModelStatus.classList.remove("hidden");
  }

  function currentEfforts() {
    const selected = providerCatalog.models.find((item) => item.id === pendingModel);
    if (Array.isArray(selected?.efforts)) return selected.efforts;
    return providerCatalog.efforts || [];
  }

  function fillEffortSlider() {
    const efforts = currentEfforts();
    if (!pendingProvider || efforts.length === 0) {
      agentEffortWrap.classList.add("hidden");
      pendingEffort = "";
      return;
    }
    agentEffortWrap.classList.remove("hidden");
    agentEffort.max = String(efforts.length - 1);
    let index = efforts.indexOf(pendingEffort);
    if (index < 0) {
      const selected = providerCatalog.models.find((item) => item.id === pendingModel);
      const fallback = selected?.defaultEffort || efforts[Math.min(1, efforts.length - 1)] || efforts[0];
      index = Math.max(0, efforts.indexOf(fallback));
      pendingEffort = efforts[index];
    }
    agentEffort.value = String(index);
    agentEffortValue.textContent = efforts[index] === "default" ? t("Provider default") : efforts[index];
  }

  function fillModelSelect() {
    agentModel.replaceChildren();
    const placeholder = document.createElement("option");
    placeholder.value = "";
    placeholder.textContent = t("Model");
    agentModel.append(placeholder);
    for (const item of providerCatalog.models) {
      const option = document.createElement("option");
      option.value = item.id;
      option.textContent = item.label || item.id;
      agentModel.append(option);
    }
    if (
      pendingModel &&
      providerCatalog.models.some((item) => item.id === pendingModel)
    ) {
      agentModel.value = pendingModel;
    } else {
      pendingModel = providerCatalog.defaultModel || providerCatalog.models[0]?.id || "";
      agentModel.value = pendingModel;
    }
    fillEffortSlider();
  }

  function fillProviderSelect() {
    const connected = connectedProviders();
    agentProvider.replaceChildren();
    const placeholder = document.createElement("option");
    placeholder.value = "";
    placeholder.textContent = t("Select a provider");
    agentProvider.append(placeholder);
    for (const provider of connected) {
      const option = document.createElement("option");
      option.value = provider;
      option.textContent = providerLabel(provider);
      agentProvider.append(option);
    }
    const dynamic = document.createElement("option");
    dynamic.value = "Dynamic";
    dynamic.textContent = providerLabel("Dynamic");
    agentProvider.append(dynamic);
    if (pendingProvider === "Dynamic" || connected.includes(pendingProvider)) {
      agentProvider.value = pendingProvider;
    } else {
      pendingProvider = "";
      agentProvider.value = "";
    }
    agentProvider.disabled = false;
    if (connected.length === 0 && pendingProvider !== "Dynamic") {
      agentProviderHint.textContent = t("No connected providers.");
      agentProviderHint.classList.remove("hidden");
    } else {
      agentProviderHint.classList.add("hidden");
    }
  }

  async function loadProviderCatalog(provider) {
    const wantedModel = pendingModel;
    const wantedEffort = pendingEffort;
    const token = ++catalogToken;
    providerCatalog = { models: [], efforts: [], defaultModel: "" };
    setModelStatus(t("Loading models..."), false);
    agentModel.disabled = true;
    const result = await window.YAAM?.listProviderModels?.(provider);
    if (token !== catalogToken) return;
    agentModel.disabled = false;
    pendingModel = wantedModel;
    pendingEffort = wantedEffort;
    if (!result?.ok) {
      const message = result?.errorKey
        ? t(result.errorKey, result.vars || {})
        : t("Could not load models.");
      setModelStatus(message, true);
      providerCatalog = { models: [], efforts: [], defaultModel: "" };
      fillModelSelect();
      return;
    }
    setModelStatus("");
    providerCatalog = {
      models: result.models || [],
      efforts: result.efforts || [],
      defaultModel: result.defaultModel || "",
    };
    fillModelSelect();
  }

  function syncLlmOptions() {
    const dynamic = variableProvider(pendingProvider);
    agentLlmDynamic.classList.toggle("hidden", !dynamic);
    if (dynamic) {
      agentLlmOptions.classList.add("hidden");
      agentEffortWrap.classList.add("hidden");
      setModelStatus("");
      setNameError("", agentLlmDynamicError);
      return;
    }
    agentLlmDynamic.classList.add("hidden");
    setNameError("", agentLlmDynamicError);
    if (!pendingProvider) {
      agentLlmOptions.classList.add("hidden");
      agentEffortWrap.classList.add("hidden");
      setModelStatus("");
      return;
    }
    agentLlmOptions.classList.remove("hidden");
    loadProviderCatalog(pendingProvider);
  }

  function placeMenu(el, event) {
    el.classList.remove("hidden");
    const pad = 8;
    const width = el.offsetWidth;
    const height = el.offsetHeight;
    let left = event.clientX;
    let top = event.clientY;
    if (left + width > window.innerWidth - pad) {
      left = window.innerWidth - width - pad;
    }
    if (top + height > window.innerHeight - pad) {
      top = window.innerHeight - height - pad;
    }
    el.style.left = `${Math.max(pad, left)}px`;
    el.style.top = `${Math.max(pad, top)}px`;
  }

  function hasStartPoint() {
    return Boolean(world.querySelector(".workflow-start"));
  }

  function hasStopPoint() {
    return Boolean(world.querySelector(".workflow-stop"));
  }

  function updateEndpointMenuItems() {
    addStartBtn.disabled = hasStartPoint();
    addStopBtn.disabled = hasStopPoint();
  }

  function isPasteableClipboard(data) {
    if (!data || typeof data !== "object") return false;
    if (
      data.start &&
      Number.isFinite(data.start.x) &&
      Number.isFinite(data.start.y)
    ) {
      return true;
    }
    if (
      data.stop &&
      Number.isFinite(data.stop.x) &&
      Number.isFinite(data.stop.y)
    ) {
      return true;
    }
    if (
      Array.isArray(data.agents) &&
      data.agents.some(
        (agent) =>
          agent &&
          typeof agent.name === "string" &&
          Number.isFinite(agent.x) &&
          Number.isFinite(agent.y)
      )
    ) {
      return true;
    }
    return Array.isArray(data.edges) && data.edges.length > 0;
  }

  function showCanvasMenu(event) {
    const worldPoint = toWorld(event);
    spawnX = worldPoint.x;
    spawnY = worldPoint.y;
    hideMenus();
    updateEndpointMenuItems();
    pasteAgentsBtn.disabled = !copyPending && !isPasteableClipboard(clipboard);
    placeMenu(menu, event);
  }

  function showAgentMenu(event) {
    hideMenus();
    const node = selectedAgent();
    const isEndpoint =
      node?.dataset.type === "start" || node?.dataset.type === "stop";
    const isText = node?.dataset.type === "text";
    const isNumber = node?.dataset.type === "number";
    const isParallel = node?.dataset.type === "parallel";
    const isMerge = node?.dataset.type === "merge";
    agentSettingsOpen.classList.remove("hidden");
    agentTestExecution.classList.remove("hidden");
    agentSettingsOpen.disabled = isEndpoint;
    agentTestExecution.disabled = isEndpoint || isText || isNumber || node?.dataset.type === "boolean" || node?.dataset.type === "color" || node?.dataset.type === "compute" || isParallel || isMerge || node?.dataset.type === "if" || node?.dataset.type === "print";
    placeMenu(agentMenu, event);
  }

  function clearSelection() {
    world.querySelectorAll(".workflow-node.is-selected").forEach((node) => {
      node.classList.remove("is-selected");
    });
    if (selectedEdges.size) {
      selectedEdges.clear();
      paintSelectedEdges();
    }
  }

  function selectedAgents() {
    return [...world.querySelectorAll(".workflow-node.is-selected")];
  }

  function selectedAgent() {
    const selected = selectedAgents();
    return selected.length === 1 ? selected[0] : null;
  }

  function selectAgent(node) {
    clearSelection();
    node.classList.add("is-selected");
    return followSettingsSelection();
  }

  function anySettingsOpen() {
    return (
      !agentSettings.classList.contains("hidden") ||
      !shellSettings.classList.contains("hidden") ||
      !textSettings.classList.contains("hidden") ||
      !writeSettings.classList.contains("hidden") ||
      !printSettings.classList.contains("hidden") ||
      !computeSettings.classList.contains("hidden") ||
      !openSettings.classList.contains("hidden") ||
      !evaluateSettings.classList.contains("hidden") ||
      !numberSettings.classList.contains("hidden") ||
      !booleanSettings.classList.contains("hidden") ||
      !colorSettings.classList.contains("hidden") ||
      !parallelSettings.classList.contains("hidden") ||
      !ifSettings.classList.contains("hidden")
    );
  }

  function closeAllModuleSettings() {
    closeAgentSettings();
    closeShellSettings();
    closeTextSettings();
    closeWriteSettings();
    closePrintSettings();
    closeComputeSettings();
    closeOpenSettings();
    closeEvaluateSettings();
    closeNumberSettings();
    closeBooleanSettings();
    closeColorSettings();
    closeParallelSettings();
    closeIfSettings();
  }

  function showingSettingsFor(node) {
    if (!node) return false;
    const type = node.dataset.type;
    if (type === "shell") {
      return shellSettingsNode === node && !shellSettings.classList.contains("hidden");
    }
    if (type === "text") {
      return textSettingsNode === node && !textSettings.classList.contains("hidden");
    }
    if (type === "write") {
      return writeSettingsNode === node && !writeSettings.classList.contains("hidden");
    }
    if (type === "compute") {
      return computeSettingsNode === node && !computeSettings.classList.contains("hidden");
    }
    if (type === "print") {
      return printSettingsNode === node && !printSettings.classList.contains("hidden");
    }
    if (type === "open") {
      return openSettingsNode === node && !openSettings.classList.contains("hidden");
    }
    if (type === "evaluate") {
      return (
        evaluateSettingsNode === node &&
        !evaluateSettings.classList.contains("hidden")
      );
    }
    if (type === "number") {
      return numberSettingsNode === node && !numberSettings.classList.contains("hidden");
    }
    if (type === "boolean") {
      return booleanSettingsNode === node && !booleanSettings.classList.contains("hidden");
    }
    if (type === "color") {
      return colorSettingsNode === node && !colorSettings.classList.contains("hidden");
    }
    if (type === "parallel" || type === "merge") {
      return (
        parallelSettingsNode === node &&
        !parallelSettings.classList.contains("hidden")
      );
    }
    if (type === "if") {
      return ifSettingsNode === node && !ifSettings.classList.contains("hidden");
    }
    if (type === "start" || type === "stop") return false;
    return settingsNode === node && !agentSettings.classList.contains("hidden");
  }

  function saveVisibleSettings() {
    const pending = [];
    const push = (value) => {
      if (value && typeof value.then === "function") pending.push(value);
    };
    if (settingsNode && !agentSettings.classList.contains("hidden")) {
      push(saveAgentSettings());
    }
    if (shellSettingsNode && !shellSettings.classList.contains("hidden")) {
      push(saveShellSettings());
    }
    if (textSettingsNode && !textSettings.classList.contains("hidden")) {
      push(saveTextSettings());
    }
    if (writeSettingsNode && !writeSettings.classList.contains("hidden")) {
      push(saveWriteSettings());
    }
    if (printSettingsNode && !printSettings.classList.contains("hidden")) {
      push(savePrintSettings());
    }
    if (computeSettingsNode && !computeSettings.classList.contains("hidden")) {
      push(saveComputeSettings());
    }
    if (openSettingsNode && !openSettings.classList.contains("hidden")) {
      push(saveOpenSettings());
    }
    if (evaluateSettingsNode && !evaluateSettings.classList.contains("hidden")) {
      push(saveEvaluateSettings());
    }
    if (numberSettingsNode && !numberSettings.classList.contains("hidden")) {
      push(saveNumberSettings());
    }
    if (booleanSettingsNode && !booleanSettings.classList.contains("hidden")) {
      push(saveBooleanSettings());
    }
    if (colorSettingsNode && !colorSettings.classList.contains("hidden")) {
      push(saveColorSettings());
    }
    if (parallelSettingsNode && !parallelSettings.classList.contains("hidden")) {
      saveParallelSettings();
    }
    if (ifSettingsNode && !ifSettings.classList.contains("hidden")) {
      push(saveIfSettings());
    }
    return pending.length ? Promise.all(pending) : Promise.resolve([]);
  }

  function canvasSettingsNode(event) {
    if (event.button !== 0) return null;
    const hit =
      document.elementFromPoint(event.clientX, event.clientY) || event.target;
    if (!(hit instanceof Element)) return null;
    if (hit.closest(".workflow-pin")) return null;
    const node = hit.closest(".workflow-node");
    if (!node || node.dataset.type === "start" || node.dataset.type === "stop") {
      return null;
    }
    return node;
  }

  function openSettingsFromCanvas(node) {
    hideMenus();
    selectAgent(node);
    if (!showingSettingsFor(node)) openSettingsFor(node);
  }

  function openSettingsFor(node) {
    if (!node) return;
    const type = node.dataset.type;
    if (type === "start" || type === "stop") return;
    if (type === "shell") {
      openShellSettings(node);
      return;
    }
    if (type === "text") {
      openTextSettings(node);
      return;
    }
    if (type === "write") {
      return openWriteSettings(node);
    }
    if (type === "print") {
      return openPrintSettings(node);
    }
    if (type === "compute") return openComputeSettings(node);
    if (type === "open") {
      openOpenSettings(node);
      return;
    }
    if (type === "evaluate") {
      openEvaluateSettings(node);
      return;
    }
    if (type === "number") {
      openNumberSettings(node);
      return;
    }
    if (type === "boolean") {
      openBooleanSettings(node);
      return;
    }
    if (type === "color") {
      openColorSettings(node);
      return;
    }
    if (type === "parallel" || type === "merge") {
      openParallelSettings(node);
      return;
    }
    if (type === "if") {
      openIfSettings(node);
      return;
    }
    return openAgentSettings(node);
  }

  function followSettingsSelection() {
    if (!anySettingsOpen()) return Promise.resolve();
    const nodes = selectedAgents();
    if (nodes.length !== 1) {
      closeAllModuleSettings();
      return Promise.resolve();
    }
    const node = nodes[0];
    if (node.dataset.type === "start" || node.dataset.type === "stop") {
      closeAllModuleSettings();
      return Promise.resolve();
    }
    if (showingSettingsFor(node)) return Promise.resolve();
    const pending = saveVisibleSettings();
    openSettingsFor(node);
    return pending;
  }

  function gridMode() {
    if (canvas.classList.contains("is-grid")) return "grid";
    if (canvas.classList.contains("is-plain")) return "plain";
    return "dots";
  }

  function setGridMode(mode) {
    canvas.classList.toggle("is-plain", mode === "plain");
    canvas.classList.toggle("is-grid", mode === "grid");
    gridBtn.classList.toggle("is-active", mode !== "dots");
    gridBtn.setAttribute("aria-pressed", mode === "dots" ? "false" : "true");
    const key =
      mode === "dots"
        ? "Hide background dots"
        : mode === "plain"
          ? "Show background grid"
          : "Show background dots";
    const label = t(key);
    gridBtn.setAttribute("aria-label", label);
    gridBtn.setAttribute("data-i18n-aria", key);
    gridBtn.setAttribute("data-i18n-tip", key);
    gridBtn.setAttribute("data-tip", label);
  }

  function setSelectMode(on) {
    selectMode = on;
    selectBtn.classList.toggle("is-active", on);
    selectBtn.setAttribute("aria-pressed", on ? "true" : "false");
    canvas.classList.toggle("is-select-mode", on);
    const key = on ? "Disable selection mode" : "Enable selection mode";
    const label = t(key);
    selectBtn.setAttribute("aria-label", label);
    selectBtn.setAttribute("data-i18n-aria", key);
    selectBtn.setAttribute("data-i18n-tip", key);
    selectBtn.setAttribute("data-tip", label);
    if (!on) hideSelectionMarquee();
  }

  function hideSelectionMarquee() {
    selectionMarquee.classList.add("hidden");
    selectionMarquee.style.width = "0px";
    selectionMarquee.style.height = "0px";
  }

  function updateSelectionMarquee(x1, y1, x2, y2) {
    const left = Math.min(x1, x2);
    const top = Math.min(y1, y2);
    const width = Math.abs(x2 - x1);
    const height = Math.abs(y2 - y1);
    selectionMarquee.style.left = `${left}px`;
    selectionMarquee.style.top = `${top}px`;
    selectionMarquee.style.width = `${width}px`;
    selectionMarquee.style.height = `${height}px`;
    selectionMarquee.classList.remove("hidden");
  }

  function marqueeWorldBox(x1, y1, x2, y2) {
    const left = Math.min(x1, x2);
    const top = Math.min(y1, y2);
    return {
      x: (left - panX) / zoom,
      y: (top - panY) / zoom,
      w: Math.abs(x2 - x1) / zoom,
      h: Math.abs(y2 - y1) / zoom,
    };
  }

  function rectsIntersect(a, b) {
    return (
      a.x < b.x + b.w &&
      a.x + a.w > b.x &&
      a.y < b.y + b.h &&
      a.y + a.h > b.y
    );
  }

  function pointInRect(p, r) {
    return p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h;
  }

  function segmentsIntersect(a, b, c, d) {
    const d1x = b.x - a.x;
    const d1y = b.y - a.y;
    const d2x = d.x - c.x;
    const d2y = d.y - c.y;
    const den = d1x * d2y - d1y * d2x;
    if (den === 0) return false;
    const t = ((c.x - a.x) * d2y - (c.y - a.y) * d2x) / den;
    const u = ((c.x - a.x) * d1y - (c.y - a.y) * d1x) / den;
    return t >= 0 && t <= 1 && u >= 0 && u <= 1;
  }

  function segmentIntersectsRect(a, b, r) {
    if (pointInRect(a, r) || pointInRect(b, r)) return true;
    const tl = { x: r.x, y: r.y };
    const tr = { x: r.x + r.w, y: r.y };
    const br = { x: r.x + r.w, y: r.y + r.h };
    const bl = { x: r.x, y: r.y + r.h };
    return (
      segmentsIntersect(a, b, tl, tr) ||
      segmentsIntersect(a, b, tr, br) ||
      segmentsIntersect(a, b, br, bl) ||
      segmentsIntersect(a, b, bl, tl)
    );
  }

  function cubicIntersectsRect(c, r) {
    const xs = [c.p0.x, c.p1.x, c.p2.x, c.p3.x];
    const ys = [c.p0.y, c.p1.y, c.p2.y, c.p3.y];
    const minX = Math.min(...xs);
    const minY = Math.min(...ys);
    const bbox = {
      x: minX,
      y: minY,
      w: Math.max(...xs) - minX,
      h: Math.max(...ys) - minY,
    };
    if (!rectsIntersect(bbox, r)) return false;
    let prev = cubicPoint(c, 0);
    if (pointInRect(prev, r)) return true;
    for (let i = 1; i <= 32; i++) {
      const next = cubicPoint(c, i / 32);
      if (segmentIntersectsRect(prev, next, r)) return true;
      prev = next;
    }
    return false;
  }

  function selectInMarquee(x1, y1, x2, y2) {
    const area = marqueeWorldBox(x1, y1, x2, y2);
    for (const node of world.querySelectorAll(".workflow-node")) {
      node.classList.toggle("is-selected", rectsIntersect(area, nodeBox(node)));
    }
    selectedEdges.clear();
    const nodesByName = new Map();
    for (const node of world.querySelectorAll(".workflow-node")) {
      if (node.dataset.name) nodesByName.set(node.dataset.name, node);
    }
    for (const edge of edges) {
      const fromNode = nodesByName.get(edge.fromName);
      const toNode = nodesByName.get(edge.toName);
      if (!fromNode || !toNode) continue;
      if (
        cubicIntersectsRect(
          edgeCubic(fromNode, edge.fromPin, toNode, edge.toPin, null,
            toNode.dataset.type === "stop" ? incomingStopSlot(edge) : null),
          area
        )
      ) {
        selectedEdges.add(edge);
      }
    }
    paintSelectedEdges();
  }

  function removeAgentNodes(nodes) {
    const names = new Set(nodes.map((node) => node.dataset.name));
    edges = edges.filter(
      (edge) => !names.has(edge.fromName) && !names.has(edge.toName)
    );
    selectedEdges = new Set(
      [...selectedEdges].filter((edge) => edges.includes(edge))
    );
    for (const node of nodes) {
      if (settingsNode === node) closeAgentSettings();
      if (shellSettingsNode === node) closeShellSettings();
      if (textSettingsNode === node) closeTextSettings();
      if (writeSettingsNode === node) closeWriteSettings();
      if (printSettingsNode === node) closePrintSettings();
      if (computeSettingsNode === node) closeComputeSettings();
      if (openSettingsNode === node) closeOpenSettings();
      if (evaluateSettingsNode === node) closeEvaluateSettings();
      if (numberSettingsNode === node) closeNumberSettings();
      if (booleanSettingsNode === node) closeBooleanSettings();
      if (colorSettingsNode === node) closeColorSettings();
      if (parallelSettingsNode === node) closeParallelSettings();
      if (ifSettingsNode === node) closeIfSettings();
      node.remove();
    }
    renderEdges();
    updateEndpointMenuItems();
    setDirty(true);
  }

  function showSelectionMenu(event) {
    hideMenus();
    placeMenu(selectionMenu, event);
  }

  function deleteConfirmMessage(nodes, edgeList = []) {
    if (nodes.length === 0) {
      if (edgeList.length === 1) return "Delete this connection?";
      if (edgeList.length > 1) return "Delete these connections?";
    }
    if (nodes.length > 0 && edgeList.length > 0) {
      return "Delete the selected items?";
    }
    if (nodes.length === 1) {
      const type = nodes[0].dataset.type;
      if (type === "shell") return "Delete this shell module?";
      if (type === "text") return "Delete this text module?";
      if (type === "write") return "Delete this write file module?";
      if (type === "print") return "Delete this print module?";
      if (type === "compute") return "Delete this compute expression module?";
      if (type === "open") return "Delete this open file module?";
      if (type === "evaluate") return "Delete this evaluate expression module?";
      if (type === "number") return "Delete this number module?";
      if (type === "boolean") return "Delete this boolean module?";
      if (type === "color") return "Delete this color module?";
      if (type === "parallel") return "Delete this parallel module?";
      if (type === "merge") return "Delete this merge module?";
      if (type === "if") return "Delete this if module?";
      if (type === "start") return "Delete this start point?";
      if (type === "stop") return "Delete this stop point?";
      return "Delete this agent?";
    }
    const types = new Set(nodes.map((node) => node.dataset.type || "llm"));
    if (types.size === 1 && types.has("shell")) {
      return "Delete these shell modules?";
    }
    if (types.size === 1 && types.has("text")) {
      return "Delete these text modules?";
    }
    if (types.size === 1 && types.has("write")) {
      return "Delete these write file modules?";
    }
    if (types.size === 1 && types.has("compute")) return "Delete these compute expression modules?";
    if (types.size === 1 && types.has("print")) {
      return "Delete these print modules?";
    }
    if (types.size === 1 && types.has("open")) {
      return "Delete these open file modules?";
    }
    if (types.size === 1 && types.has("evaluate")) {
      return "Delete these evaluate expression modules?";
    }
    if (types.size === 1 && types.has("number")) {
      return "Delete these number modules?";
    }
    if (types.size === 1 && types.has("boolean")) {
      return "Delete these boolean modules?";
    }
    if (types.size === 1 && types.has("color")) {
      return "Delete these color modules?";
    }
    if (types.size === 1 && types.has("parallel")) {
      return "Delete these parallel modules?";
    }
    if (types.size === 1 && types.has("merge")) {
      return "Delete these merge modules?";
    }
    if (types.size === 1 && types.has("if")) {
      return "Delete these if modules?";
    }
    if (types.size === 1 && types.has("llm")) {
      return "Delete these agents?";
    }
    return "Delete the selected items?";
  }

  function takenAgentNames() {
    return new Set(
      [...world.querySelectorAll(".workflow-node")].map((node) =>
        (node.dataset.name || "").toLowerCase()
      )
    );
  }

  function copyAgents(nodes) {
    const writeSave = nodes.includes(writeSettingsNode) && !writeSettings.classList.contains("hidden") ? saveWriteSettings() : null;
    const agentSave = nodes.includes(settingsNode) && !agentSettings.classList.contains("hidden") ? saveAgentSettings() : null;
    const shellSave = nodes.includes(shellSettingsNode) && !shellSettings.classList.contains("hidden") ? saveShellSettings() : null;
    const openSave = nodes.includes(openSettingsNode) && !openSettings.classList.contains("hidden") ? saveOpenSettings() : null;
    const evaluateSave = nodes.includes(evaluateSettingsNode) && !evaluateSettings.classList.contains("hidden") ? saveEvaluateSettings() : null;
    const ifSave = nodes.includes(ifSettingsNode) && !ifSettings.classList.contains("hidden") ? saveIfSettings() : null;
    const textSave = nodes.includes(textSettingsNode) && !textSettings.classList.contains("hidden") ? saveTextSettings() : null;
    const numberSave = nodes.includes(numberSettingsNode) && !numberSettings.classList.contains("hidden") ? saveNumberSettings() : null;
    const booleanSave = nodes.includes(booleanSettingsNode) && !booleanSettings.classList.contains("hidden") ? saveBooleanSettings() : null;
    const colorSave = nodes.includes(colorSettingsNode) && !colorSettings.classList.contains("hidden") ? saveColorSettings() : null;
    const request = ++copyRequest;
    const pending = nodes.flatMap(node => [printNodeTasks.get(node)?.promise, computeNodeTasks.get(node)?.promise, roleNodeTasks.get(node)?.promise, writeNodeTasks.get(node)?.promise, templateNodeTasks.get(node)?.promise]).filter(Boolean);
    if (agentSave) pending.push(agentSave);
    if (writeSave) pending.push(writeSave);
    if (shellSave) pending.push(shellSave);
    if (openSave) pending.push(openSave);
    if (evaluateSave) pending.push(evaluateSave);
    if (ifSave) pending.push(ifSave);
    if (textSave) pending.push(textSave);
    if (numberSave) pending.push(numberSave);
    if (booleanSave) pending.push(booleanSave);
    if (colorSave) pending.push(colorSave);
    const copy = () => copyAgentsNow(nodes.filter(node => world.contains(node)), request);
    const capture = pending.length ? Promise.all(pending).then(results => {
      if (request === copyRequest && !results.includes(false)) return copy();
    }) : copy();
    const task = capture.finally(() => { if (copyPending === task) copyPending = null; });
    copyPending = task;
    return task;
  }

  async function copyAgentsNow(nodes, request) {
    if (!nodes.length && !selectedEdges.size) return;
    const captured = await window.YAAM.copyWorkflow({
      workflow: { agents: collectAgents(nodes), startPoint: collectEndpoint(".workflow-start"),
        stopPoint: collectEndpoint(".workflow-stop"), edges },
      names: nodes.map(node => node.dataset.name),
      selectedEdges: [...selectedEdges],
    });
    if (request === copyRequest) clipboard = captured;
  }

  function pasteClipboard() {
    const pending = pasteClipboardNow();
    printPastes.add(pending);
    return pending.finally(() => printPastes.delete(pending));
  }

  async function pasteClipboardNow() {
    if (copyPending) await copyPending;
    const copied = clipboard;
    if (!copied) return;
    const x = spawnX, y = spawnY;
    const labels = Object.fromEntries(AGENT_ROLES.map(role => [role, t(role)]));
    labels["Your name is {name}."] = t("Your name is {name}.", { name: "{name}" });
    labels["You are an agent of type {role}."] = t("You are an agent of type {role}.", { role: "{role}" });
    let delta, version;
    do {
      version = graphVersion;
      const agents = [...world.querySelectorAll(".workflow-node")].map(({ dataset }) => {
        const { name, type } = dataset;
        const field = type + "Index";
        return dataset[field] ? { name, type, [field]: Number(dataset[field]) } : { name, type };
      });
      const workflow = { agents, startPoint: collectEndpoint(".workflow-start"), stopPoint: collectEndpoint(".workflow-stop"), edges };
      delta = await window.YAAM.pasteWorkflow({ workflow, clipboard: copied, x, y, labels });
    } while (version !== graphVersion);
    if (copied.agents.length || copied.start || copied.stop) clearSelection();
    for (const agent of delta.agents) mountWorkflowAgent(agent).classList.add("is-selected");
    if (delta.startPoint) {
      addStartPoint(delta.startPoint.x, delta.startPoint.y, false);
      world.querySelector(".workflow-start").classList.add("is-selected");
    }
    if (delta.stopPoint) {
      addStopPoint(delta.stopPoint.x, delta.stopPoint.y, false);
      world.querySelector(".workflow-stop").classList.add("is-selected");
    }
    for (const { from, to } of delta.edges) {
      edges.push({ fromName: from.name, fromPin: from.pin, toName: to.name, toPin: to.pin });
    }
    if (delta.agents.length || delta.edges.length || delta.startPoint || delta.stopPoint) {
      renderEdges();
      setDirty(true);
    }
    for (const [title, message] of delta.errors) await window.YAAM?.showError?.(title, message);
  }

  function setNameError(message, el = nameError) {
    if (!el) return;
    if (!message) {
      el.classList.add("hidden");
      el.textContent = "";
      el.style.removeProperty("display");
      return;
    }
    el.textContent = message;
    el.classList.remove("hidden");
    el.style.display = "block";
  }

  function agentNameError(name, excludeNode = null) {
    if (!NAME_PATTERN.test(name)) {
      return t("The name can only contain letters and numbers (max 50 characters).");
    }
    const lower = name.toLowerCase();
    for (const node of world.querySelectorAll(".workflow-node")) {
      if (node === excludeNode) continue;
      const existing = node.dataset.name || "";
      if (existing.toLowerCase() === lower) {
        return t("An agent with this name already exists.");
      }
    }
    return "";
  }

  function currentAgentName() {
    return (agentSettingsName.value || settingsNode?.dataset.name || "").trim();
  }

  function outputRefTag(name) {
    return `{{${name || "name"}_out}}`;
  }

  function refreshOutputRefLabel() {
    const el = document.getElementById("agent-output-ref");
    if (!el) return;
    el.textContent = outputRefTag(currentAgentName());
  }

  function shellOutputTags(index) {
    const n = Number.isInteger(index) && index >= 1 ? index : 1;
    return {
      stdout: `{{shell_${n}_stdout}}`,
      stderr: `{{shell_${n}_stderr}}`,
      exitcode: `{{shell_${n}_exitcode}}`,
    };
  }

  function refreshShellOutputRefs(node) {
    const index = Number(node?.dataset?.shellIndex);
    const tags = shellOutputTags(index);
    const stdout = document.getElementById("shell-output-ref-stdout");
    const stderr = document.getElementById("shell-output-ref-stderr");
    const exitcode = document.getElementById("shell-output-ref-exitcode");
    if (stdout) stdout.textContent = tags.stdout;
    if (stderr) stderr.textContent = tags.stderr;
    if (exitcode) exitcode.textContent = tags.exitcode;
  }

  function refreshTextOutputRef(node) {
    const el = document.getElementById("text-output-ref");
    if (!el) return;
    const index = Number(node?.dataset?.textIndex);
    const n = Number.isInteger(index) && index >= 1 ? index : 1;
    el.textContent = `{{text_${n}_out}}`;
  }

  function refreshOpenOutputRefs(node) {
    const index = Number(node?.dataset?.openIndex);
    const n = Number.isInteger(index) && index >= 1 ? index : 1;
    const pathEl = document.getElementById("open-output-ref-path");
    const streamEl = document.getElementById("open-output-ref-stream");
    if (pathEl) pathEl.textContent = `{{open_file_${n}_path}}`;
    if (streamEl) streamEl.textContent = `{{open_file_${n}_stream}}`;
  }

  function refreshEvaluateOutputRef(node) {
    const el = document.getElementById("evaluate-output-ref");
    if (!el) return;
    const index = Number(node?.dataset?.evaluateIndex);
    const n = Number.isInteger(index) && index >= 1 ? index : 1;
    el.textContent = `{{evaluate_${n}_out}}`;
  }

  function refreshNumberOutputRef(node) {
    const el = document.getElementById("number-output-ref");
    if (!el) return;
    const index = Number(node?.dataset?.numberIndex);
    const n = Number.isInteger(index) && index >= 1 ? index : 1;
    el.textContent = `{{number_${n}_out}}`;
  }

  function refreshBooleanOutputRef(node) {
    const el = document.getElementById("boolean-output-ref");
    if (!el) return;
    const index = Number(node?.dataset?.booleanIndex);
    const n = Number.isInteger(index) && index >= 1 ? index : 1;
    el.textContent = `{{boolean_${n}_out}}`;
  }

  function refreshColorOutputRef(node) {
    const el = document.getElementById("color-output-ref");
    if (!el) return;
    const index = Number(node?.dataset?.colorIndex);
    const n = Number.isInteger(index) && index >= 1 ? index : 1;
    el.textContent = `{{color_${n}_out}}`;
  }

  const OUT_REF_MARK =
    /\{\{(?:open_file_[1-9]\d{0,8}_(?:path|stream)|text_[1-9]\d{0,8}_out|evaluate_[1-9]\d{0,8}_out|number_[1-9]\d{0,8}_out|boolean_[1-9]\d{0,8}_out|color_[1-9]\d{0,8}_out|compute_[1-9]\d{0,8}_out|shell_[1-9]\d{0,8}_(?:stdout|stderr|exitcode)|[A-Za-z0-9]{1,50}_out)\}\}/gi;
  const SHELL_OUT_REF =
    /^\{\{shell_[1-9]\d{0,8}_(?:stdout|stderr|exitcode)\}\}$/i;
  const TEXT_OUT_REF = /^\{\{text_[1-9]\d{0,8}_out\}\}$/i;
  const EVAL_OUT_REF = /^\{\{evaluate_[1-9]\d{0,8}_out\}\}$/i;
  const NUMBER_OUT_REF = /^\{\{(?:number|compute)_[1-9]\d{0,8}_out\}\}$/i;
  const BOOLEAN_OUT_REF = /^\{\{boolean_[1-9]\d{0,8}_out\}\}$/i;
  const COLOR_OUT_REF = /^\{\{color_[1-9]\d{0,8}_out\}\}$/i;
  const OPEN_OUT_REF = /^\{\{open_file_[1-9]\d{0,8}_(?:path|stream)\}\}$/i;
  const AGENT_OUT_REF = /^\{\{(?!text_|evaluate_|number_|boolean_|color_|compute_)[A-Za-z0-9]{1,50}_out\}\}$/i;
  const INDEXED_OUTPUT_TAGS = {
    shell: ["shellIndex", "shell", ["stdout", "stderr", "exitcode"]],
    text: ["textIndex", "text", ["out"]],
    open: ["openIndex", "open_file", ["path", "stream"]],
    evaluate: ["evaluateIndex", "evaluate", ["out"]],
    number: ["numberIndex", "number", ["out"]],
    boolean: ["booleanIndex", "boolean", ["out"]],
    color: ["colorIndex", "color", ["out"]],
    compute: ["computeIndex", "compute", ["out"]],
  };

  function knownOutputRefs() {
    const known = new Set();
    for (const node of world.querySelectorAll(".workflow-node")) {
      const type = node.dataset.type || "llm";
      const name = node.dataset.name || "";
      if (type === "llm") {
        if (/^[A-Za-z0-9]{1,50}$/.test(name)) known.add(`{{${name}_out}}`.toLowerCase());
        continue;
      }
      const indexed = INDEXED_OUTPUT_TAGS[type];
      if (!indexed) continue;
      const [field, prefix, suffixes] = indexed;
      const index = Number(node.dataset[field]);
      if (!Number.isInteger(index) || index < 1 || index > 999999999) continue;
      for (const suffix of suffixes) known.add(`{{${prefix}_${index}_${suffix}}}`.toLowerCase());
    }
    return known;
  }

  function nodeHasOutputRefs(node) {
    if (!node) return false;
    if ((node.dataset.source || "").trim()) return true;
    const fields = [
      node.dataset.preamble,
      node.dataset.command,
      node.dataset.shell,
      node.dataset.timeout,
      node.dataset.text,
      node.dataset.path,
      node.dataset.left,
      node.dataset.operator,
      node.dataset.right,
      node.dataset.value,
    ];
    return fields.some((value) => {
      if (!value) return false;
      OUT_REF_MARK.lastIndex = 0;
      return OUT_REF_MARK.test(value);
    });
  }

  function paintOutRefEditor(textarea) {
    if (!textarea) return;
    const backdrop = textarea
      .closest(".out-ref-field")
      ?.querySelector(".out-ref-backdrop");
    if (!backdrop) return;
    const style = getComputedStyle(textarea);
    const copy = [
      "font",
      "fontFamily",
      "fontSize",
      "fontWeight",
      "fontStyle",
      "lineHeight",
      "letterSpacing",
      "textIndent",
      "paddingTop",
      "paddingRight",
      "paddingBottom",
      "paddingLeft",
      "tabSize",
      "wordSpacing",
      "whiteSpace",
      "wordBreak",
      "overflowWrap",
    ];
    for (const prop of copy) backdrop.style[prop] = style[prop];
    backdrop.style.boxSizing = "border-box";
    backdrop.style.top = style.borderTopWidth;
    backdrop.style.left = style.borderLeftWidth;
    backdrop.style.width = `${textarea.clientWidth}px`;
    backdrop.style.height = `${textarea.clientHeight}px`;
    const isInput = textarea.tagName === "INPUT";
    if (isInput) {
      backdrop.style.display = "flex";
      backdrop.style.alignItems = "center";
      backdrop.style.whiteSpace = "nowrap";
      backdrop.style.overflow = "hidden";
      backdrop.style.paddingTop = "0px";
      backdrop.style.paddingBottom = "0px";
      backdrop.style.lineHeight = "normal";
    }
    const known = knownOutputRefs();
    OUT_REF_MARK.lastIndex = 0;
    const html = escapeHtml(textarea.value).replace(OUT_REF_MARK, (tag) => {
      if (!known.has(tag.toLowerCase())) return tag;
      let cls = "out-ref-mark";
      if (SHELL_OUT_REF.test(tag)) cls = "out-ref-mark-shell";
      else if (TEXT_OUT_REF.test(tag)) cls = "out-ref-mark-text";
      else if (EVAL_OUT_REF.test(tag)) cls = "out-ref-mark-evaluate";
      else if (NUMBER_OUT_REF.test(tag)) cls = "out-ref-mark-number";
      else if (BOOLEAN_OUT_REF.test(tag)) cls = "out-ref-mark-boolean";
      else if (COLOR_OUT_REF.test(tag)) cls = "out-ref-mark-color";
      else if (OPEN_OUT_REF.test(tag)) cls = "out-ref-mark-open";
      SHELL_OUT_REF.lastIndex = 0;
      TEXT_OUT_REF.lastIndex = 0;
      EVAL_OUT_REF.lastIndex = 0;
      NUMBER_OUT_REF.lastIndex = 0;
      BOOLEAN_OUT_REF.lastIndex = 0;
      COLOR_OUT_REF.lastIndex = 0;
      OPEN_OUT_REF.lastIndex = 0;
      return `<span class="${cls}">${tag}</span>`;
    });
    backdrop.textContent = "";
    backdrop.innerHTML = isInput ? `<span class="out-ref-line">${html}</span>` : html;
    backdrop.scrollTop = textarea.scrollTop;
    backdrop.scrollLeft = textarea.scrollLeft;
  }

  function bindOutRefEditor(textarea) {
    if (!textarea) return;
    textarea.addEventListener("input", () => paintOutRefEditor(textarea));
    textarea.addEventListener("scroll", () => paintOutRefEditor(textarea));
    if (typeof ResizeObserver === "function") {
      new ResizeObserver(() => paintOutRefEditor(textarea)).observe(textarea);
    }
    paintOutRefEditor(textarea);
  }

  function currentRole() {
    if (pendingRole === "Custom") return { value: agentRoleValue.value };
    if (pendingRole === "Dynamic") return { value: selectedRoleConfig().roleValue };
    return normalizeRole(pendingRole || settingsNode?.dataset.role);
  }

  function namePrefix(name) {
    return t("Your name is {name}.", { name: name || "" });
  }

  function rolePrefix(role) {
    const value = role && typeof role === "object" ? role.value : AGENT_ROLES.includes(role) ? t(role) : String(role || "");
    return t("You are an agent of type {role}.", { role: value });
  }

  function lockedPrefix(name, role, includeName, includeRole) {
    const parts = [];
    if (includeFlagOn(includeName)) parts.push(namePrefix(name));
    if (includeFlagOn(includeRole)) parts.push(rolePrefix(role));
    return parts.join("\n");
  }

  function firstLine(text) {
    const newline = String(text).indexOf("\n");
    return newline === -1 ? String(text) : String(text).slice(0, newline);
  }

  function looksLikeNamePrefix(line, name) {
    const trimmed = String(line || "").trim();
    if (!trimmed) return false;
    const exact = namePrefix(name).trim();
    if (exact && trimmed === exact) return true;
    if (/^Your name is .+\.$/.test(trimmed)) return true;
    if (/^Il tuo nome è .+\.$/.test(trimmed)) return true;
    return false;
  }

  function looksLikeRolePrefix(line, role) {
    const trimmed = String(line || "").trim();
    if (!trimmed) return false;
    const exact = rolePrefix(role).trim();
    if (exact && trimmed === exact) return true;
    const match = trimmed.match(
      /^(?:You are an agent of type |Sei un agente di tipo |You are |Sei )(.+)\.$/
    );
    if (!match) return false;
    const inner = match[1];
    for (const item of AGENT_ROLES) {
      if (inner === item || inner === t(item)) return true;
    }
    return false;
  }

  function stripLeadingLineIf(text, match) {
    const source = String(text || "");
    if (!source) return "";
    const line = firstLine(source);
    if (!match(line)) return source;
    const newline = source.indexOf("\n");
    return newline === -1 ? "" : source.slice(newline + 1);
  }

  function extraFromPreamble(text, name, role) {
    let rest = String(text || "");
    rest = stripLeadingLineIf(rest, (line) => looksLikeNamePrefix(line, name));
    rest = stripLeadingLineIf(rest, (line) => looksLikeRolePrefix(line, role));
    return rest;
  }

  function composePreamble(extra, name, role, includeName, includeRole) {
    const prefix = lockedPrefix(name, role, includeName, includeRole);
    const body = extra || "";
    if (!prefix) return body;
    if (!body) return prefix;
    if (body.startsWith("\n") || body.startsWith(" ")) return prefix + body;
    return `${prefix}\n${body}`;
  }

  function fillPreambleEditor(stored, name) {
    const role = currentRole();
    const extra = variableRole(pendingRole) ? stored : extraFromPreamble(stored, name, role);
    renderPreambleBody(extra);
  }

  function preambleEditorBody() {
    const value = agentPreamble.value;
    if (!preambleManagedPrefix || !value.startsWith(preambleManagedPrefix)) return value;
    const tail = value.slice(preambleManagedPrefix.length);
    return tail.startsWith("\n") ? tail.slice(1) : tail;
  }

  function renderPreambleBody(extra) {
    const name = currentAgentName(), role = currentRole();
    preambleManagedPrefix = lockedPrefix(name, role, pendingIncludeName, pendingIncludeRole);
    agentPreamble.value = variableRole(pendingRole) && preambleManagedPrefix
      ? preambleManagedPrefix + (extra ? `\n${extra}` : "")
      : composePreamble(extra, name, role, pendingIncludeName, pendingIncludeRole);
    paintOutRefEditor(agentPreamble);
  }

  function enforcePreamblePrefix() {
    if (!includeFlagOn(pendingIncludeName) && !includeFlagOn(pendingIncludeRole)) return;
    const name = currentAgentName();
    const role = currentRole();
    const prefix = lockedPrefix(name, role, pendingIncludeName, pendingIncludeRole);
    if (!prefix) return;
    const value = agentPreamble.value;
    if (value.startsWith(prefix)) return;
    renderPreambleBody(preambleEditorBody());
  }

  function lockPreambleCaret() {
    if (!includeFlagOn(pendingIncludeName) && !includeFlagOn(pendingIncludeRole)) return;
    const prefix = lockedPrefix(
      currentAgentName(),
      currentRole(),
      pendingIncludeName,
      pendingIncludeRole
    );
    if (!prefix) return;
    const min = prefix.length;
    const start = agentPreamble.selectionStart;
    const end = agentPreamble.selectionEnd;
    if (start < min || end < min) {
      agentPreamble.setSelectionRange(Math.max(start, min), Math.max(end, min));
    }
  }

  function closeAgentSettings() {
    roleSettingsRequest++;
    roleSettingsLoading = null;
    settingsNode = null;
    agentSettings.classList.add("hidden");
    agentSettings.classList.remove("flex");
    agentSettingsDivider.classList.add("hidden");
    closeRoleMenu();
    setNameError("", agentSettingsError);
    setNameError("", agentRoleError);
  }

  function closeShellSettings() {
    shellSettingsNode = null;
    shellSettings.classList.add("hidden");
    shellSettings.classList.remove("flex");
    shellSettingsDivider.classList.add("hidden");
    setNameError("", shellSettingsError);
  }

  function closeTextSettings() {
    textSettingsNode = null;
    textSettings.classList.add("hidden");
    textSettings.classList.remove("flex");
    textSettingsDivider.classList.add("hidden");
  }

  function closeWriteSettings() {
    writeSettingsRequest++;
    writePathRequest++;
    writeSettingsLoading = null;
    writeSettingsNode = null;
    writeSettings.classList.add("hidden");
    writeSettings.classList.remove("flex");
    writeSettingsDivider.classList.add("hidden");
    setNameError("", writeSettingsError);
  }

  function closePrintSettings() {
    printSettingsRequest++;
    printSettingsNode = null;
    printSettingsLoading = null;
    printSettings.classList.add("hidden");
    printSettings.classList.remove("flex");
    printSettingsDivider.classList.add("hidden");
  }

  function closeComputeSettings() {
    computeSettingsRequest++;
    computeSettingsNode = null;
    computeSettingsLoading = null;
    computeSettings.classList.add("hidden");
    computeSettings.classList.remove("flex");
    computeSettingsDivider.classList.add("hidden");
  }

  function closeOpenSettings() {
    openPathRequest++;
    openSettingsNode = null;
    openSettings.classList.add("hidden");
    openSettings.classList.remove("flex");
    openSettingsDivider.classList.add("hidden");
    setNameError("", openSettingsError);
  }

  function closeEvaluateSettings() {
    evaluateSettingsNode = null;
    evaluateSettings.classList.add("hidden");
    evaluateSettings.classList.remove("flex");
    evaluateSettingsDivider.classList.add("hidden");
    setNameError("", evaluateSettingsError);
  }

  function closeNumberSettings() {
    numberSettingsNode = null;
    numberSettings.classList.add("hidden");
    numberSettings.classList.remove("flex");
    numberSettingsDivider.classList.add("hidden");
  }

  function closeBooleanSettings() {
    booleanSettingsNode = null;
    booleanSettings.classList.add("hidden");
    booleanSettings.classList.remove("flex");
    booleanSettingsDivider.classList.add("hidden");
  }

  function closeColorSettings() {
    colorSettingsNode = null;
    colorSettings.classList.add("hidden");
    colorSettings.classList.remove("flex");
    colorSettingsDivider.classList.add("hidden");
  }

  function closeParallelSettings() {
    parallelSettingsNode = null;
    parallelSettings.classList.add("hidden");
    parallelSettings.classList.remove("flex");
    parallelSettingsDivider.classList.add("hidden");
    setNameError("", parallelSettingsError);
  }

  function closeIfSettings() {
    ifSettingsRequest++;
    ifSettingsNode = null;
    ifSettings.classList.add("hidden");
    ifSettings.classList.remove("flex");
    ifSettingsDivider.classList.add("hidden");
    setNameError("", ifSettingsError);
  }

  let shellsCache = null;

  async function loadShells() {
    if (shellsCache) return shellsCache;
    const result = await window.YAAM?.listShells?.();
    if (result && result.ok) {
      shellsCache = result;
      return result;
    }
    return { shells: [], default: "" };
  }

  function shellError(result) {
    return (result?.errors?.length ? result.errors : [{ key: "Could not configure Shell." }])
      .map((error) => t(error.key, error.vars)).join("\n");
  }

  async function configureShell(config, nodeName) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const workflow = collectWorkflow(), snapshot = JSON.stringify(workflow);
      let result;
      try {
        result = await window.YAAM?.configureShell?.(workflow, config, nodeName);
      } catch {
        result = { ok: false, options: [], commandOptions: [], errors: [{ key: "Could not configure Shell." }] };
      }
      if (snapshot === JSON.stringify(collectWorkflow())) return result;
    }
    return { ok: false, options: [], commandOptions: [], errors: [{ key: "Could not configure Shell." }] };
  }

  async function fillShellKindSelect(selected) {
    if (!shellKind) return;
    const payload = await loadShells();
    const catalog = (Array.isArray(payload.shells) ? payload.shells : []).map((item) => ({
      value: item.id || "",
      label: item.name || item.id || "",
    })).filter((item) => item.value);
    const wanted = selected || payload.default || "";
    fillPrintSourceSelect(shellKind, { options: catalog }, wanted);
    if (!shellKind.value && payload.default) shellKind.value = payload.default;
  }

  async function loadShellKindOptions(selected) {
    const node = shellSettingsNode, request = ++shellSettingsRequest;
    if (!node || !shellKind || !shellCommand) return false;
    const current = selected && typeof selected === "object" ? selected : {
      shell: typeof selected === "string" ? selected : referenceDraft(shellKind) || node.dataset.shell || "",
      command: referenceDraft(shellCommand) || node.dataset.command || "",
      timeout: timeoutFlagValue(referenceDraft(shellTimeout) || node.dataset.timeout),
    };
    current.timeout = timeoutFlagValue(current.timeout);
    setPrintLoading(shellKind, current.shell);
    setPrintLoading(shellCommand, current.command);
    setPrintLoading(shellTimeout, current.timeout);
    shellSettingsSave.disabled = true;
    let result = typeof window.YAAM?.configureShell === "function"
      ? await configureShell({ shell: current.shell, command: current.command, timeout: current.timeout }, node.dataset.name)
      : null;
    if (request !== shellSettingsRequest || node !== shellSettingsNode || !world.contains(node)) return false;
    if (!result || !Array.isArray(result.options)) {
      await fillShellKindSelect(current.shell);
      fillPrintSourceSelect(shellCommand, { options: [] }, current.command);
      fillPrintSourceSelect(shellTimeout, { options: result?.timeoutOptions || [{ value: "0", label: "0" }] }, current.timeout);
      if (request !== shellSettingsRequest || node !== shellSettingsNode) return false;
      const valid = Boolean(shellCommand.value);
      shellSettingsSave.disabled = !valid;
      setNameError(valid ? "" : t("Select a Text output for the command."), shellSettingsError);
      return valid;
    }
    fillPrintSourceSelect(shellKind, result, result.ok ? result.config?.shell ?? current.shell : current.shell);
    fillPrintSourceSelect(shellCommand, { options: result.commandOptions || [] }, result.ok ? result.config?.command ?? current.command : current.command);
    fillPrintSourceSelect(shellTimeout, { options: result.timeoutOptions || [{ value: "0", label: "0" }] }, result.ok && result.config?.timeout !== undefined ? timeoutFlagValue(result.config.timeout) : current.timeout);
    if (!shellKind.value && result.default) shellKind.value = result.default;
    if (!shellTimeout.value) shellTimeout.value = "0";
    const valid = result.ok && Boolean(shellCommand.value);
    shellSettingsSave.disabled = !valid;
    if (!result.ok) setNameError(shellError(result), shellSettingsError);
    else if (!shellCommand.value) {
      setNameError(t(result.commandOptions?.length ? "Select a Text output for the command." : "No output references are available before this module."), shellSettingsError);
    } else setNameError("", shellSettingsError);
    return valid;
  }

  function openShellSettings(node) {
    closeAgentSettings();
    closeTextSettings();
    closeWriteSettings();
    closePrintSettings();
    closeComputeSettings();
    closeOpenSettings();
    closeEvaluateSettings();
    closeNumberSettings();
    closeBooleanSettings();
    closeColorSettings();
    closeParallelSettings();
    closeIfSettings();
    shellSettingsNode = node;
    refreshShellOutputRefs(node);
    setNameError("", shellSettingsError);
    void loadShellKindOptions({
      shell: node.dataset.shell || "",
      command: node.dataset.command || "",
      timeout: timeoutFlagValue(node.dataset.timeout),
    });
    shellSettings.classList.remove("hidden");
    shellSettings.classList.add("flex");
    shellSettingsDivider.classList.remove("hidden");
  }

  function openTextSettings(node) {
    closeAgentSettings();
    closeShellSettings();
    closeWriteSettings();
    closePrintSettings();
    closeComputeSettings();
    closeOpenSettings();
    closeEvaluateSettings();
    closeNumberSettings();
    closeBooleanSettings();
    closeColorSettings();
    closeParallelSettings();
    closeIfSettings();
    textSettingsNode = node;
    textField.value = node.dataset.text || "";
    setNameError("", textSettingsError);
    paintOutRefEditor(textField);
    refreshTextOutputRef(node);
    textSettings.classList.remove("hidden");
    textSettings.classList.add("flex");
    textSettingsDivider.classList.remove("hidden");
  }

  function referenceDraft(select) {
    return select.hasAttribute("aria-busy") ? select.dataset.pendingValue || "" : select.value;
  }

  function loadReferenceOptions(nodeName) {
    return (async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        const workflow = collectWorkflow(), snapshot = JSON.stringify(workflow);
        let result;
        try { result = await window.YAAM?.outputOptions?.(workflow, nodeName); }
        catch (_) { result = { ok: false, errors: [{ key: "Could not load output references." }] }; }
        if (snapshot === JSON.stringify(collectWorkflow())) return result;
      }
      return { ok: false, errors: [{ key: "Could not load output references." }] };
    })();
  }

  function outputOptionsError(result, selected) {
    if (!result?.ok) return (result?.errors?.length ? result.errors : [{ key: "Could not load output references." }]).map(error => t(error.key, error.vars)).join("\n");
    if (selected) return t("The selected output is not available before this module.");
    return t(result.options?.length ? "Select an output reference." : "No output references are available before this module.");
  }

  function templateRefsError(result) {
    return (result?.errors?.length ? result.errors : [{ key: "Could not validate output references." }])
      .map(error => t(error.key, error.vars)).join("\n");
  }

  async function configureTemplateRefs(nodeName, fields) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const workflow = collectWorkflow(), snapshot = JSON.stringify(workflow);
      let result;
      try { result = await window.YAAM?.configureTemplateRefs?.(workflow, nodeName, fields); }
      catch (_) { result = { ok: false, errors: [{ key: "Could not validate output references." }] }; }
      if (snapshot === JSON.stringify(collectWorkflow())) return result;
    }
    return { ok: false, errors: [{ key: "Could not validate output references." }] };
  }

  function saveTemplateFieldSettings(node, errorEl, fields, apply) {
    // Python is the only authority for interpolated output references.
    if (!node || !world.contains(node)) return Promise.resolve(false);
    const key = JSON.stringify(fields);
    const previous = templateNodeTasks.get(node);
    if (previous?.key === key) return previous.promise;
    const request = (templateNodeRequests.get(node) || 0) + 1;
    templateNodeRequests.set(node, request);
    const task = (async () => {
      const result = await configureTemplateRefs(node.dataset.name, fields);
      if (!world.contains(node) || templateNodeRequests.get(node) !== request) return true;
      if (!result?.ok) {
        setNameError(templateRefsError(result), errorEl);
        return false;
      }
      apply(fields);
      setNameError("", errorEl);
      return true;
    })();
    templatePending.add(task);
    templateNodeTasks.set(node, { key, promise: task });
    void task.finally(() => {
      templatePending.delete(task);
      if (templateNodeTasks.get(node)?.promise === task) templateNodeTasks.delete(node);
    });
    return task;
  }

  function loadWriteOptions(selected = referenceDraft(writeSourceSelect)) {
    const node = writeSettingsNode, request = ++writeSettingsRequest;
    if (!node) return Promise.resolve(false);
    setPrintLoading(writeSourceSelect, selected);
    writeSettingsSave.disabled = true;
    const loading = (async () => {
      const result = await loadReferenceOptions(node.dataset.name);
      if (request !== writeSettingsRequest || node !== writeSettingsNode || !world.contains(node)) return false;
      fillPrintSourceSelect(writeSourceSelect, result, selected);
      const valid = result?.ok && Boolean(writeSourceSelect.value) && Boolean(writePathField.value);
      writeSettingsSave.disabled = !valid;
      setNameError(valid ? "" : outputOptionsError(result, selected), writeSettingsError);
      return Boolean(valid);
    })();
    writeSettingsLoading = loading;
    return loading;
  }

  function filePathError(result) {
    return (result?.errors?.length ? result.errors : [{ key: "Could not configure file path." }])
      .map((error) => t(error.key, error.vars)).join("\n");
  }

  async function configureFilePath(config, nodeName) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const workflow = collectWorkflow(), snapshot = JSON.stringify(workflow);
      let result;
      try { result = await window.YAAM?.configureFilePath?.(workflow, config, nodeName); }
      catch {
        result = { ok: false, options: [], errors: [{ key: "Could not configure file path." }] };
      }
      if (snapshot === JSON.stringify(collectWorkflow())) return result;
    }
    return { ok: false, options: [], errors: [{ key: "Could not configure file path." }] };
  }

  async function loadFilePathSelect(select, node, current, errorEl, requestToken, getToken) {
    if (!node || !select) return false;
    setPrintLoading(select, current);
    const result = typeof window.YAAM?.configureFilePath === "function"
      ? await configureFilePath({ path: current }, node.dataset.name)
      : null;
    if (requestToken !== getToken() || !world.contains(node)) return false;
    if (!result) {
      fillPrintSourceSelect(select, { options: [] }, current);
      setNameError(t("Could not configure file path."), errorEl);
      return false;
    }
    const canonical = result.ok ? result.config?.path ?? current : current;
    fillPrintSourceSelect(select, result, canonical);
    const valid = result.ok && Boolean(select.value);
    if (!result.ok) setNameError(filePathError(result), errorEl);
    else if (!valid) setNameError(t(result.options?.length ? "Select a Text output or choose a path." : "No output references are available before this module."), errorEl);
    return valid;
  }

  async function loadWritePathOptions(selected) {
    const node = writeSettingsNode, request = ++writePathRequest;
    if (!node) return false;
    const current = selected !== undefined ? selected : referenceDraft(writePathField) || node.dataset.path || "";
    const valid = await loadFilePathSelect(writePathField, node, current, writeSettingsError, request, () => writePathRequest);
    if (request !== writePathRequest || node !== writeSettingsNode) return false;
    writeSettingsSave.disabled = !writePathField.value || !writeSourceSelect.value;
    if (valid && writeSourceSelect.value) setNameError("", writeSettingsError);
    return valid;
  }

  async function loadOpenPathOptions(selected) {
    const node = openSettingsNode, request = ++openPathRequest;
    if (!node) return false;
    const current = selected !== undefined ? selected : referenceDraft(openPathField) || node.dataset.path || "";
    openSettingsSave.disabled = true;
    const valid = await loadFilePathSelect(openPathField, node, current, openSettingsError, request, () => openPathRequest);
    if (request !== openPathRequest || node !== openSettingsNode) return false;
    openSettingsSave.disabled = !valid;
    if (valid) setNameError("", openSettingsError);
    return valid;
  }

  function openWriteSettings(node) {
    closePrintSettings();
    closeComputeSettings();
    closeAgentSettings();
    closeShellSettings();
    closeTextSettings();
    closeOpenSettings();
    closeEvaluateSettings();
    closeNumberSettings();
    closeBooleanSettings();
    closeColorSettings();
    closeParallelSettings();
    closeIfSettings();
    writeSettingsNode = node;
    setNameError("", writeSettingsError);
    writeSettings.classList.remove("hidden");
    writeSettings.classList.add("flex");
    writeSettingsDivider.classList.remove("hidden");
    void loadWritePathOptions(node.dataset.path || "");
    return loadWriteOptions(node.dataset.source || "");
  }

  function printError(result) {
    const errors = result?.errors?.length ? result.errors : [{ key: "Could not configure Print." }];
    return errors.map(error => t(error.key, error.vars)).join("\n");
  }

  async function configurePrint(source, validate = false, asyncPrint = "false", nodeName, context) {
    // Python is the only authority for output references. Retry if the canvas
    // changed while the request was in flight, never commit a stale catalog.
    for (let attempt = 0; attempt < 3; attempt++) {
      const workflow = collectWorkflow();
      const snapshot = JSON.stringify(workflow);
      let result;
      try {
        result = validate
          ? await window.YAAM?.configurePrint?.(workflow, source, asyncPrint, nodeName, context)
          : await window.YAAM?.configurePrint?.(workflow, undefined, undefined, nodeName, context);
      } catch (_) {
        result = { ok: false, errors: [{ key: "Could not configure Print." }] };
      }
      if (snapshot === JSON.stringify(collectWorkflow())) return result;
    }
    return { ok: false, errors: [{ key: "Could not configure Print." }] };
  }

  function setPrintLoading(select, selected = referenceDraft(select)) {
    select.dataset.pendingValue = selected;
    const option = document.createElement("option");
    option.textContent = t("Loading...");
    option.value = "";
    option.disabled = true;
    select.replaceChildren(option);
    select.disabled = true;
    select.setAttribute("aria-busy", "true");
  }

  function fillPrintSourceSelect(select, result, selected) {
    select.removeAttribute("aria-busy");
    select.replaceChildren();
    for (const item of result?.options || []) {
      const option = document.createElement("option");
      option.value = item.value;
      option.textContent = item.label;
      const value = String(item.value || "").trim();
      option.classList.toggle("number-output-option", NUMBER_OUT_REF.test(value));
      option.classList.toggle("boolean-output-option", BOOLEAN_OUT_REF.test(value));
      option.classList.toggle("color-output-option", COLOR_OUT_REF.test(value));
      option.classList.toggle("text-output-option", TEXT_OUT_REF.test(value));
      option.classList.toggle("evaluate-output-option", EVAL_OUT_REF.test(value));
      option.classList.toggle("shell-output-option", SHELL_OUT_REF.test(value));
      option.classList.toggle("open-output-option", OPEN_OUT_REF.test(value));
      option.classList.toggle("agent-output-option", AGENT_OUT_REF.test(value));
      select.append(option);
    }
    // A removed/invalid stored reference must be replaced explicitly. There is
    // no blank option that can accidentally become a saved Print source.
    if (selected !== undefined) {
      const reference = typeof selected === "string" && /^\s*\{\{.+\}\}\s*$/.test(selected);
      const option = [...select.options].find(option => reference
        ? option.value.toLowerCase() === selected.trim().toLowerCase() : option.value === selected);
      select.value = option?.value || "";
    }
    select.disabled = !select.options.length;
  }

  function openPrintSettings(node) {
    closeAllModuleSettings();
    printSettingsNode = node;
    setNameError("", printSettingsError);
    hideSaveFeedback(document.getElementById("print-settings-saved"));
    printSettings.classList.remove("hidden");
    printSettings.classList.add("flex");
    printSettingsDivider.classList.remove("hidden");
    return loadPrintOptions({source:node.dataset.source || "", asyncPrint:node.dataset.asyncPrint ?? "false"});
  }

  function loadPrintOptions(selected = {
    source: referenceDraft(printSourceSelect) || printSettingsNode?.dataset.source || "",
    asyncPrint: referenceDraft(printAsyncSelect) || printSettingsNode?.dataset.asyncPrint || "false",
  }) {
    const node = printSettingsNode, request = ++printSettingsRequest;
    if (!node) return Promise.resolve(false);
    setPrintLoading(printSourceSelect, selected.source);
    setPrintLoading(printAsyncSelect, selected.asyncPrint);
    printSettingsSave.disabled = true;
    const loading = (async () => {
      const result = await configurePrint(selected.source, true, selected.asyncPrint, node.dataset.name);
      if (request !== printSettingsRequest || printSettingsNode !== node || !world.contains(node)) return false;
      fillPrintSourceSelect(printSourceSelect, result, result?.ok ? result.source : selected.source);
      fillPrintSourceSelect(printAsyncSelect, { options: result?.asyncOptions }, result?.ok ? result.asyncPrint : selected.asyncPrint);
      printSettingsSave.disabled = !result?.ok || !printSourceSelect.value || !printAsyncSelect.value;
      if (!result?.ok) setNameError(printError(result), printSettingsError);
      else if (!printSourceSelect.value) setNameError(t("Select a valid output reference for Print."), printSettingsError);
      else setNameError("", printSettingsError);
      return result?.ok === true;
    })();
    printSettingsLoading = loading;
    return loading;
  }

  function insertionError(result) {
    return (result?.errors?.length ? result.errors : [{ key: "Could not load insertion points." }])
      .map(error => t(error.key, error.vars)).join("\n");
  }

  async function insertionOptions(kind, name) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const workflow = collectWorkflow(), snapshot = JSON.stringify(workflow);
      let result;
      try { result = await window.YAAM?.insertionOptions?.(workflow, kind, name); }
      catch (_) { result = { ok: false, errors: [{ key: "Could not load insertion points." }] }; }
      if (snapshot === JSON.stringify(collectWorkflow())) return result;
    }
    return { ok: false, errors: [{ key: "Could not load insertion points." }] };
  }

  function insertionContext(select, name, type) {
    try { return { name, type, edge: JSON.parse(select.value) }; }
    catch (_) { return null; }
  }

  function insertConfiguredNode(context, create) {
    if (!context || findNodeByName(context.name)) return false;
    const index = edges.findIndex(edge => edge.fromName === context.edge?.from?.name && edge.fromPin === context.edge?.from?.pin &&
      edge.toName === context.edge?.to?.name && edge.toPin === context.edge?.to?.pin);
    if (index < 0) return false;
    const previous = edges[index];
    create();
    selectedEdges.delete(previous);
    edges.splice(index, 1,
      { fromName: previous.fromName, fromPin: previous.fromPin, toName: context.name, toPin: PIN_IN },
      { fromName: context.name, fromPin: PIN_OUT, toName: previous.toName, toPin: previous.toPin });
    renderEdges(); setDirty(true);
    return true;
  }

  function printCreateReady() {
    return Boolean(printCreateSource.value && printCreateAsync.value);
  }

  async function openPrintCreateDialog() {
    printCreatePoint = { x: spawnX, y: spawnY };
    printCreateName = nextPrintName();
    for (const select of [printCreateSource, printCreateAsync]) {
      select.replaceChildren();
      select.removeAttribute("aria-busy");
      delete select.dataset.pendingValue;
    }
    setNameError("", printCreateError);
    if (!printCreateDialog.open) printCreateDialog.showModal();
    return loadPrintCreateOptions();
  }

  async function loadPrintCreateOptions(selected = {
    source: referenceDraft(printCreateSource) || undefined,
    asyncPrint: referenceDraft(printCreateAsync) || "false",
  }) {
    const request = ++printCreateRequest;
    setPrintLoading(printCreateSource, selected.source || "");
    setPrintLoading(printCreateAsync, selected.asyncPrint || "false");
    printCreateConfirm.disabled = true;
    const result = await configurePrint(undefined, false, selected.asyncPrint);
    if (request !== printCreateRequest || !printCreateDialog.open) return;
    fillPrintSourceSelect(printCreateSource, result, selected.source);
    fillPrintSourceSelect(printCreateAsync, { options: result?.asyncOptions }, result?.ok ? result.asyncPrint : selected.asyncPrint);
    printCreateConfirm.disabled = !result?.ok || !printCreateReady();
    setNameError(result?.ok ? "" : printError(result), printCreateError);
  }

  async function confirmPrintCreate() {
    if (!printCreateDialog.open || printCreateConfirm.disabled) return;
    const request = ++printCreateRequest;
    const source = printCreateSource.value, asyncPrint = printCreateAsync.value, point = printCreatePoint, name = printCreateName;
    printCreateConfirm.disabled = true;
    printCreateSource.disabled = true;
    printCreateAsync.disabled = true;
    const result = await configurePrint(source, true, asyncPrint);
    if (request !== printCreateRequest || !printCreateDialog.open) return;
    if (!result?.ok || !result.source || findNodeByName(name)) {
      fillPrintSourceSelect(printCreateSource, result, source);
      fillPrintSourceSelect(printCreateAsync, { options: result?.asyncOptions }, asyncPrint);
      printCreateConfirm.disabled = !printCreateReady();
      setNameError(printError(result), printCreateError);
      return;
    }
    addAgent(name, point.x, point.y, true, DEFAULT_AGENT_ROLE,
      "", "", "", "print", "", false, 0, "", "", [], false, "", result.source,
      0, "", 0, 0, 0, "", "==", "", 0, "", 0, 0, 0, result.asyncPrint ?? "false");
    printCreateDialog.close();
  }

  printCreateConfirm.addEventListener("click", confirmPrintCreate);
  document.getElementById("print-create-cancel").addEventListener("click", () => printCreateDialog.close());
  printCreateDialog.addEventListener("close", () => { if (!printCreateDialog.open) { printCreateRequest++; printCreatePoint = null; } });
  printCreateDialog.addEventListener("cancel", () => { printCreateRequest++; });
  for (const select of [printCreateSource, printCreateAsync]) {
    select.addEventListener("change", () => {
      setNameError("", printCreateError);
      printCreateConfirm.disabled = !printCreateReady();
    });
  }

  function computeError(result) {
    return (result?.errors?.length ? result.errors : [{ key: "Could not configure Compute expression." }])
      .map(error => t(error.key, error.vars)).join("\n");
  }

  async function configureCompute(config, validate = false, nodeName, context) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const workflow = collectWorkflow();
      const snapshot = JSON.stringify(workflow);
      let result;
      try { result = await window.YAAM?.configureCompute?.(workflow, validate ? config : undefined, nodeName, context); }
      catch { result = { ok: false, errors: [{ key: "Could not configure Compute expression." }] }; }
      if (snapshot === JSON.stringify(collectWorkflow())) return result;
    }
    return { ok: false, errors: [{ key: "Could not configure Compute expression." }] };
  }

  function computeSelection(fields) {
    return Object.fromEntries(Object.entries(fields).map(([key, field]) => [key, field.value]));
  }

  function fillComputeFields(fields, result, selection) {
    for (const [key, select] of Object.entries(fields)) {
      select.removeAttribute("aria-busy");
      select.replaceChildren();
      const values = key === "operator"
        ? (result?.operators || []).map(value => ({ value, label: value }))
        : result?.options || [];
      for (const item of values) {
        const option = document.createElement("option");
        option.value = item.value;
        option.textContent = item.label;
        if (key !== "operator") option.classList.add("number-output-option");
        else option.classList.toggle("text-output-option", TEXT_OUT_REF.test(String(item.value || "").trim()));
        select.append(option);
      }
      if (selection) select.value = selection[key] || "";
      select.disabled = !select.options.length;
    }
  }

  function addComputeNode(name, x, y, config) {
    addAgent(name, x, y, true, DEFAULT_AGENT_ROLE, "", "", "", "compute", "", false,
      0, "", "", [], false, "", "", 0, "", 0, 0, 0,
      config.left, config.operator, config.right, 0, "", 0, 0);
    return findNodeByName(name);
  }

  function openComputeSettings(node) {
    closeAllModuleSettings();
    computeSettingsNode = node;
    setNameError("", computeSettingsError);
    hideSaveFeedback(document.getElementById("compute-settings-saved"));
    document.getElementById("compute-output-ref").textContent = `{{compute_${node.dataset.computeIndex}_out}}`;
    computeSettings.classList.remove("hidden");
    computeSettings.classList.add("flex");
    computeSettingsDivider.classList.remove("hidden");
    return loadComputeOptions({ left: node.dataset.left || "", operator: node.dataset.operator || "", right: node.dataset.right || "" });
  }

  function loadComputeOptions(selected = Object.fromEntries(Object.entries(computeFields).map(([key,field])=>[key,referenceDraft(field)||computeSettingsNode?.dataset[key]||""]))) {
    const node = computeSettingsNode, request = ++computeSettingsRequest;
    if (!node) return Promise.resolve(false);
    for (const [key,select] of Object.entries(computeFields)) setPrintLoading(select, selected[key]);
    computeSettingsSave.disabled = true;
    const loading = (async () => {
      const result = await configureCompute(selected, true, node.dataset.name);
      if (request !== computeSettingsRequest || computeSettingsNode !== node || !world.contains(node)) return false;
      fillComputeFields(computeFields, result, result?.ok ? result.config : selected);
      computeSettingsSave.disabled = !result?.ok || !Object.values(computeSelection(computeFields)).every(Boolean);
      setNameError(result?.ok ? "" : computeError(result), computeSettingsError);
      return result?.ok === true;
    })();
    computeSettingsLoading = loading;
    return loading;
  }

  async function saveComputeSettings() {
    const node = computeSettingsNode;
    const panelRequest = computeSettingsRequest;
    if (!node || !world.contains(node)) return false;
    if (Object.values(computeFields).some(field => field.hasAttribute("aria-busy")) && computeSettingsLoading) await computeSettingsLoading;
    if (node !== computeSettingsNode || panelRequest !== computeSettingsRequest) return false;
    const config = computeSelection(computeFields);
    const key = JSON.stringify(config);
    const previous = computeNodeTasks.get(node);
    if (previous?.key === key) return previous.promise;
    const request = (computeNodeRequests.get(node) || 0) + 1;
    computeNodeRequests.set(node, request);
    computeSettingsSave.disabled = true;
    hideSaveFeedback(document.getElementById("compute-settings-saved"));
    const pending = (async () => {
      const result = await configureCompute(config, true, node.dataset.name);
      if (!world.contains(node) || computeNodeRequests.get(node) !== request) return true;
      const active = node === computeSettingsNode && panelRequest === computeSettingsRequest;
      if (!result?.ok || !result.config) {
        if (active) setNameError(computeError(result), computeSettingsError);
        return false;
      }
      let changed = false;
      for (const field of ["left", "operator", "right"]) {
        if (node.dataset[field] !== result.config[field]) { node.dataset[field] = result.config[field]; changed = true; }
      }
      if (changed) setDirty(true);
      if (active) setNameError("", computeSettingsError);
      return true;
    })();
    computePending.add(pending);
    computeNodeTasks.set(node, { key, promise: pending });
    try { return await pending; }
    finally {
      computePending.delete(pending);
      if (computeNodeTasks.get(node)?.promise === pending) computeNodeTasks.delete(node);
      if (node === computeSettingsNode && panelRequest === computeSettingsRequest && computeNodeRequests.get(node) === request) {
        computeSettingsSave.disabled = !Object.values(computeSelection(computeFields)).every(Boolean);
      }
    }
  }

  async function openComputeCreateDialog() {
    computeCreatePoint = { x: spawnX, y: spawnY };
    computeCreateName = nextComputeName();
    for (const field of [computeCreateConnection, ...Object.values(computeCreateFields)]) {
      field.replaceChildren(); field.removeAttribute("aria-busy"); delete field.dataset.pendingValue;
    }
    setNameError("", computeCreateError);
    if (!computeCreateDialog.open) computeCreateDialog.showModal();
    return refreshComputeInsertion(undefined);
  }

  async function refreshComputeInsertion(selectedEdge = referenceDraft(computeCreateConnection) || undefined) {
    const request = ++computeCreateRequest;
    const selection = Object.fromEntries(Object.entries(computeCreateFields).map(([key,field])=>[key,referenceDraft(field)]));
    setPrintLoading(computeCreateConnection, selectedEdge || "");
    for (const [key,field] of Object.entries(computeCreateFields)) setPrintLoading(field, selection[key]);
    computeCreateConfirm.disabled = true;
    const result = await insertionOptions("compute", computeCreateName);
    if (request !== computeCreateRequest || !computeCreateDialog.open) return;
    fillPrintSourceSelect(computeCreateConnection, result, selectedEdge);
    if (!result?.ok || !computeCreateConnection.value) {
      fillComputeFields(computeCreateFields, {options:[],operators:[]});
      setNameError(insertionError(result), computeCreateError); return;
    }
    return loadComputeCreateOptions(Object.values(selection).some(Boolean) ? selection : undefined);
  }

  async function loadComputeCreateOptions(selection) {
    const context = insertionContext(computeCreateConnection, computeCreateName, "compute");
    if (!context?.edge) return;
    const request = ++computeCreateRequest;
    for (const [key,select] of Object.entries(computeCreateFields)) setPrintLoading(select, selection?.[key] || "");
    computeCreateConfirm.disabled = true;
    const result = await configureCompute(undefined, false, undefined, context);
    if (request !== computeCreateRequest || !computeCreateDialog.open) return;
    fillComputeFields(computeCreateFields, result, selection);
    computeCreateConfirm.disabled = !result?.ok || !Object.values(computeSelection(computeCreateFields)).every(Boolean);
    setNameError(result?.ok ? "" : computeError(result), computeCreateError);
  }

  async function confirmComputeCreate() {
    if (!computeCreateDialog.open || computeCreateConfirm.disabled) return;
    const request = ++computeCreateRequest;
    const config = computeSelection(computeCreateFields), point = computeCreatePoint;
    const context = insertionContext(computeCreateConnection, computeCreateName, "compute");
    computeCreateConfirm.disabled = true; computeCreateConnection.disabled = true;
    for (const select of Object.values(computeCreateFields)) select.disabled = true;
    const result = await configureCompute(config, true, undefined, context);
    if (request !== computeCreateRequest || !computeCreateDialog.open) return;
    if (!result?.ok || !result.config || !result.context || !insertConfiguredNode(result.context, () => {
      addComputeNode(result.context.name, point.x, point.y, result.config);
    })) {
      fillComputeFields(computeCreateFields, result, config);
      computeCreateConnection.disabled = !computeCreateConnection.options.length;
      computeCreateConfirm.disabled = !computeCreateConnection.value || !Object.values(computeSelection(computeCreateFields)).every(Boolean);
      setNameError(result?.ok ? t("The selected connection is no longer available.") : computeError(result), computeCreateError);
      return;
    }
    computeCreateDialog.close();
  }

  for (const field of Object.values(computeFields)) field.addEventListener("change", () => { void saveComputeSettings(); });
  computeCreateConnection.addEventListener("change", () => {
    if (computeCreateConnection.hasAttribute("aria-busy") || !computeCreateConnection.value) return;
    void loadComputeCreateOptions();
  });
  for (const field of Object.values(computeCreateFields)) field.addEventListener("change", () => {
    setNameError("", computeCreateError);
    computeCreateConfirm.disabled = !computeCreateConnection.value || !Object.values(computeSelection(computeCreateFields)).every(Boolean);
  });
  computeSettingsSave.addEventListener("click", async () => {
    const node = computeSettingsNode, request = computeSettingsRequest;
    const saved = await saveComputeSettings();
    if (node !== computeSettingsNode || request !== computeSettingsRequest) return;
    const note = document.getElementById("compute-settings-saved");
    if (saved) showSaveFeedback(note); else hideSaveFeedback(note);
  });
  document.getElementById("compute-settings-close").addEventListener("click", closeComputeSettings);
  computeCreateConfirm.addEventListener("click", confirmComputeCreate);
  document.getElementById("compute-create-cancel").addEventListener("click", () => computeCreateDialog.close());
  computeCreateDialog.addEventListener("close", () => { if (!computeCreateDialog.open) { computeCreateRequest++; computeCreatePoint = null; } });
  computeCreateDialog.addEventListener("cancel", () => { computeCreateRequest++; });

  function roleError(result) {
    return (result?.errors?.length ? result.errors : [{ key: "Could not configure agent role." }]).map(error => t(error.key, error.vars)).join("\n");
  }

  async function configureRole(config, nodeName) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const workflow = collectWorkflow(), snapshot = JSON.stringify(workflow);
      let result;
      try { result = await window.YAAM?.configureRole?.(workflow, config, nodeName); }
      catch (_) { result = { ok: false, errors: [{ key: "Could not configure agent role." }] }; }
      if (snapshot === JSON.stringify(collectWorkflow())) return result;
    }
    return { ok: false, errors: [{ key: "Could not configure agent role." }] };
  }

  function selectedRoleConfig() {
    const role = normalizeRole(pendingRole);
    if (role === "Custom") return { role, roleValue: agentRoleValue.value, roleColor: agentRoleColor.value };
    if (role === "Dynamic") return {
      role,
      roleValue: agentRoleTextSource.hasAttribute("aria-busy") ? agentRoleTextSource.dataset.pendingValue || "" : agentRoleTextSource.value,
      roleColor: agentRoleColorSource.hasAttribute("aria-busy") ? agentRoleColorSource.dataset.pendingValue || "" : agentRoleColorSource.value,
    };
    return { role };
  }

  function loadRoleOptions(selected) {
    const node = settingsNode, request = ++roleSettingsRequest;
    const current = selected || (agentRoleTextSource.options.length ? selectedRoleConfig() : undefined);
    const includeName = includeFlagValue(pendingIncludeName);
    const includeRole = includeFlagValue(pendingIncludeRole);
    setPrintLoading(agentIncludeName, includeName);
    setPrintLoading(agentIncludeRole, includeRole);
    if (pendingRole === "Dynamic") {
      agentRoleTextSource.dataset.pendingValue = current?.roleValue || "";
      agentRoleColorSource.dataset.pendingValue = current?.roleColor || "";
      setPrintLoading(agentRoleTextSource, current?.roleValue || "");
      setPrintLoading(agentRoleColorSource, current?.roleColor || "");
    }
    setPrintLoading(agentTimeout, timeoutFlagValue(pendingTimeout));
    if (variableProvider(pendingProvider)) {
      setPrintLoading(agentProviderSource, pendingProviderValue);
      setPrintLoading(agentModelSource, pendingModel);
      setPrintLoading(agentEffortSource, pendingEffort);
    }
    const task = (async () => {
      const providerConfig = variableProvider(pendingProvider) && pendingProviderValue && pendingModel && pendingEffort
        ? { provider: "Dynamic", providerValue: pendingProviderValue, model: pendingModel, effort: pendingEffort }
        : {};
      const rolePayload = pendingRole === "Dynamic"
        ? (current || selectedRoleConfig())
        : (Object.keys(providerConfig).length ? selectedRoleConfig() : undefined);
      const result = await configureRole(
        rolePayload ? { ...rolePayload, ...providerConfig } : undefined,
        node?.dataset.name
      );
      if (node !== settingsNode || request !== roleSettingsRequest) return false;
      fillPrintSourceSelect(agentIncludeName, { options: result?.booleanOptions }, includeName);
      fillPrintSourceSelect(agentIncludeRole, { options: result?.booleanOptions }, includeRole);
      fillPrintSourceSelect(agentTimeout, { options: result?.timeoutOptions }, result?.ok && result.config?.timeout !== undefined ? timeoutFlagValue(result.config.timeout) : timeoutFlagValue(pendingTimeout));
      pendingIncludeName = includeFlagValue(referenceDraft(agentIncludeName) || includeName);
      pendingIncludeRole = includeFlagValue(referenceDraft(agentIncludeRole) || includeRole);
      pendingTimeout = timeoutFlagValue(referenceDraft(agentTimeout) || pendingTimeout);
      if (variableProvider(pendingProvider)) {
        fillPrintSourceSelect(agentProviderSource, { options: result?.textOptions }, result?.ok ? result.config?.providerValue ?? pendingProviderValue : pendingProviderValue);
        fillPrintSourceSelect(agentModelSource, { options: result?.textOptions }, result?.ok ? result.config?.model ?? pendingModel : pendingModel);
        fillPrintSourceSelect(agentEffortSource, { options: result?.textOptions }, result?.ok ? result.config?.effort ?? pendingEffort : pendingEffort);
        pendingProviderValue = referenceDraft(agentProviderSource) || pendingProviderValue;
        pendingModel = referenceDraft(agentModelSource) || pendingModel;
        pendingEffort = referenceDraft(agentEffortSource) || pendingEffort;
        if (!result?.textOptions?.length) {
          setNameError(t("Dynamic provider requires at least one Text module."), agentLlmDynamicError);
        } else if (!result?.ok && result?.errors?.some(error => String(error.key || "").includes("dynamic provider") || String(error.key || "").includes("dynamic model") || String(error.key || "").includes("dynamic effort") || String(error.key || "").includes("Dynamic provider"))) {
          setNameError(roleError(result), agentLlmDynamicError);
        } else setNameError("", agentLlmDynamicError);
      }
      if (pendingRole !== "Dynamic") return result?.ok === true;
      const body = preambleEditorBody();
      fillPrintSourceSelect(agentRoleTextSource, { options: result?.textOptions }, result?.ok ? result.config?.roleValue ?? current?.roleValue : current?.roleValue);
      fillPrintSourceSelect(agentRoleColorSource, { options: result?.colorOptions }, result?.ok ? result.config?.roleColor ?? current?.roleColor : current?.roleColor);
      renderPreambleBody(body);
      if (!result?.ok) setNameError(roleError(result), agentRoleError);
      else if (!result.textOptions?.length || !result.colorOptions?.length) {
        setNameError(t("Dynamic role requires at least one Text module and one Color module."), agentRoleError);
      } else setNameError("", agentRoleError);
      return result?.ok === true;
    })();
    roleSettingsLoading = task;
    void task.finally(() => { if (roleSettingsLoading === task) roleSettingsLoading = null; });
    return task;
  }

  function openAgentSettings(node) {
    closeShellSettings();
    closeTextSettings();
    closeWriteSettings();
    closePrintSettings();
    closeComputeSettings();
    closeOpenSettings();
    closeEvaluateSettings();
    closeNumberSettings();
    closeBooleanSettings();
    closeColorSettings();
    closeParallelSettings();
    closeIfSettings();
    settingsNode = node;
    roleSettingsRequest++;
    roleSettingsLoading = null;
    agentSettings.classList.remove("hidden");
    agentSettings.classList.add("flex");
    agentSettingsDivider.classList.remove("hidden");
    agentSettingsName.value = node.dataset.name || "";
    agentRoleValue.value = node.dataset.role === "Custom" ? node.dataset.roleValue || "" : "";
    agentRoleColor.value = node.dataset.role === "Custom" && /^#[\da-f]{6}$/i.test(node.dataset.roleColor) ? node.dataset.roleColor : "#38bdf8";
    agentRoleTextSource.replaceChildren();
    agentRoleColorSource.replaceChildren();
    setNameError("", agentRoleError);
    fillRoleMenu();
    setRolePicker(node.dataset.role);
    closeRoleMenu();
    pendingProvider = node.dataset.provider || "";
    pendingProviderValue = node.dataset.providerValue || "";
    pendingModel = node.dataset.model || "";
    pendingEffort = node.dataset.effort || "";
    pendingIncludeName = includeFlagValue(node.dataset.includeName);
    pendingIncludeRole = includeFlagValue(node.dataset.includeRole);
    pendingTimeout = timeoutFlagValue(node.dataset.timeout);
    fillPreambleEditor(node.dataset.preamble || "", node.dataset.name || "");
    refreshOutputRefLabel();
    paintOutRefEditor(agentPreamble);
    pendingKb = parseAgentKb(node.dataset.kb || node.dataset.mcps);
    renderAgentKbList();
    fillProviderSelect();
    syncLlmOptions();
    setNameError("", agentSettingsError);
    agentSettingsName.focus();
    agentSettingsName.select();
    return loadRoleOptions(savedRoleConfig(node));
  }

  function updateTitle() {
    const section = document.querySelector("#project-sidebar .menu-active .sidebar-label")?.getAttribute("data-i18n") || "Chat";
    const chat = section === "Chat" ? window.YAAMChat?.active?.()?.chat : null;
    const chatTitle = chat ? ` - ${chat.title || t("New chat")}` : "";
    const title = `YAAM - ${projectName} - ${t(section)}${chatTitle}${dirty ? " *" : ""}`;
    if (document.title !== title) document.title = title;
  }
  window.addEventListener("YAAM:active-chat-changed", updateTitle);

  function setDirty(value) {
    if (value) graphVersion++;
    dirty = value;
    updateTitle();
    window.YAAM?.setProjectDirty?.(value);
  }

  function collectAgents(nodes = world.querySelectorAll(".workflow-node")) {
    return [...nodes]
      .filter(
        (node) => node.dataset.type !== "start" && node.dataset.type !== "stop"
      )
      .map((node) => {
      const type = moduleTypeOf(node);
      if (type === "shell") {
        const shellIndex = Number(node.dataset.shellIndex);
        return {
          type,
          name: node.dataset.name,
          x: Number(node.dataset.x),
          y: Number(node.dataset.y),
          command: node.dataset.command || "",
          timeout: timeoutFlagValue(node.dataset.timeout),
          shell: node.dataset.shell || "",
          shellIndex:
            Number.isInteger(shellIndex) && shellIndex >= 1 ? shellIndex : undefined,
        };
      }
      if (type === "text") {
        return {
          type,
          name: node.dataset.name,
          x: Number(node.dataset.x),
          y: Number(node.dataset.y),
          text: node.dataset.text || "",
          textIndex: Number.isInteger(Number(node.dataset.textIndex)) && Number(node.dataset.textIndex) >= 1
            ? Number(node.dataset.textIndex)
            : undefined,
        };
      }
      if (type === "write") {
        return {
          type,
          name: node.dataset.name,
          x: Number(node.dataset.x),
          y: Number(node.dataset.y),
          path: node.dataset.path || "",
          source: node.dataset.source || "",
        };
      }
      if (type === "print") {
        return {
          type,
          name: node.dataset.name,
          x: Number(node.dataset.x),
          y: Number(node.dataset.y),
          source: node.dataset.source || "",
          asyncPrint: node.dataset.asyncPrint ?? "false",
        };
      }
      if (type === "open") {
        const openIndex = Number(node.dataset.openIndex);
        return {
          type,
          name: node.dataset.name,
          x: Number(node.dataset.x),
          y: Number(node.dataset.y),
          path: node.dataset.path || "",
          openIndex:
            Number.isInteger(openIndex) && openIndex >= 1 ? openIndex : undefined,
        };
      }
      if (type === "evaluate") {
        const evaluateIndex = Number(node.dataset.evaluateIndex);
        const valueType = node.dataset.valueType;
        return {
          type,
          name: node.dataset.name,
          x: Number(node.dataset.x),
          y: Number(node.dataset.y),
          valueType: ["number", "text", "boolean", "color"].includes(valueType) ? valueType : "number",
          left: node.dataset.left || "",
          operator: node.dataset.operator || "",
          right: node.dataset.right || "",
          evaluateIndex:
            Number.isInteger(evaluateIndex) && evaluateIndex >= 1
              ? evaluateIndex
              : undefined,
        };
      }
      if (type === "compute") {
        return { type, name: node.dataset.name, x: Number(node.dataset.x), y: Number(node.dataset.y),
          left: node.dataset.left || "", operator: node.dataset.operator || "", right: node.dataset.right || "",
          computeIndex: Number(node.dataset.computeIndex) || undefined };
      }
      if (type === "number") {
        const numberIndex = Number(node.dataset.numberIndex);
        return {
          type,
          name: node.dataset.name,
          x: Number(node.dataset.x),
          y: Number(node.dataset.y),
          value: node.dataset.value || "",
          numberIndex:
            Number.isInteger(numberIndex) && numberIndex >= 1
              ? numberIndex
              : undefined,
        };
      }
      if (type === "boolean") {
        const booleanIndex = Number(node.dataset.booleanIndex);
        return {
          type,
          name: node.dataset.name,
          x: Number(node.dataset.x),
          y: Number(node.dataset.y),
          value: node.dataset.value || "",
          booleanIndex:
            Number.isInteger(booleanIndex) && booleanIndex >= 1
              ? booleanIndex
              : undefined,
        };
      }
      if (type === "color") {
        const colorIndex = Number(node.dataset.colorIndex);
        return {
          type,
          name: node.dataset.name,
          x: Number(node.dataset.x),
          y: Number(node.dataset.y),
          value: node.dataset.value || "",
          colorIndex:
            Number.isInteger(colorIndex) && colorIndex >= 1
              ? colorIndex
              : undefined,
        };
      }
      if (type === "parallel" || type === "merge") {
        return {
          type,
          name: node.dataset.name,
          x: Number(node.dataset.x),
          y: Number(node.dataset.y),
          ways: parseWays(node.dataset.ways),
        };
      }
      if (type === "if") {
        return {
          type,
          name: node.dataset.name,
          x: Number(node.dataset.x),
          y: Number(node.dataset.y),
          source: node.dataset.source || "",
        };
      }
      return {
        type,
        name: node.dataset.name,
        x: Number(node.dataset.x),
        y: Number(node.dataset.y),
        role: normalizeRole(node.dataset.role),
        ...savedRoleConfig(node),
        provider: node.dataset.provider || "",
        ...(variableProvider(node.dataset.provider) ? { providerValue: node.dataset.providerValue || "" } : {}),
        model: node.dataset.model || "",
        effort: node.dataset.effort || "",
        preamble: node.dataset.preamble || "",
        includeName: includeFlagValue(node.dataset.includeName),
        includeRole: includeFlagValue(node.dataset.includeRole),
        timeout: timeoutFlagValue(node.dataset.timeout),
        kb: parseAgentKb(node.dataset.kb || node.dataset.mcps),
      };
    });
  }

  function collectEndpoint(selector) {
    const el = world.querySelector(selector);
    if (!el) return null;
    return {
      x: Number(el.dataset.x),
      y: Number(el.dataset.y),
    };
  }

  function collectWorkflow() {
    return {
      agents: collectAgents(),
      startPoint: collectEndpoint(".workflow-start"),
      stopPoint: collectEndpoint(".workflow-stop"),
      edges: edges.map((edge) => ({
        from: { name: edge.fromName, pin: edge.fromPin },
        to: { name: edge.toName, pin: edge.toPin },
      })),
    };
  }

  function findNodeByName(name) {
    return [...world.querySelectorAll(".workflow-node")].find(
      (node) => node.dataset.name === name
    );
  }

  function incomingStopSlot(edge) {
    const incoming = edges.filter((item) => item.toName === STOP_NODE_NAME);
    const index = incoming.indexOf(edge);
    return { index: Math.max(0, index), count: Math.max(1, incoming.length) };
  }

  function pinPosition(node, pin, slot) {
    const box = nodeBox(node);
    const ways = parseWays(node.dataset.ways);
    const inMatch = typeof pin === "string" ? pin.match(IN_PIN) : null;
    if (inMatch) {
      const index = Number(inMatch[1]);
      const count = Math.max(ways, index);
      const t = (index - 0.5) / count;
      return { x: box.x + box.w * t, y: box.y };
    }
    if (pin === "false") return { x: box.x, y: box.y + box.h };
    if (pin === "true") return { x: box.x + box.w, y: box.y + box.h };
    if (pin === PIN_IN) {
      let x = box.x + box.w / 2;
      if (node.dataset.type === "stop" && slot && slot.count > 1) {
        const span = Math.max(box.w, 16);
        x = box.x + box.w / 2 + ((slot.index + 0.5) / slot.count - 0.5) * span;
      }
      return { x, y: box.y };
    }
    const outMatch = typeof pin === "string" ? pin.match(OUT_PIN) : null;
    if (outMatch) {
      const index = Number(outMatch[1]);
      const count = Math.max(ways, index);
      const t = (index - 0.5) / count;
      return { x: box.x + box.w * t, y: box.y + box.h };
    }
    return { x: box.x + box.w / 2, y: box.y + box.h };
  }

  function pinHasOutgoing(name, pin) {
    return edges.some((edge) => {
      if (edge.fromName !== name) return false;
      return pin ? edge.fromPin === pin : true;
    });
  }

  function pinHasIncoming(name, pin) {
    return edges.some((edge) => {
      if (edge.toName !== name) return false;
      return pin ? edge.toPin === pin : true;
    });
  }

  function isOutgoingPin(node, pin) {
    if (node?.dataset?.type === "parallel") return OUT_PIN.test(pin || "");
    if (node?.dataset?.type === "if") return pin === "true" || pin === "false";
    return pin === PIN_OUT;
  }

  function isIncomingPin(node, pin) {
    if (node?.dataset?.type === "merge") return IN_PIN.test(pin || "");
    return pin === PIN_IN;
  }

  function canStartWire(node, pin) {
    const name = node?.dataset?.name;
    return Boolean(name) && isOutgoingPin(node, pin) && !pinHasOutgoing(name, pin);
  }

  function canReceiveWire(node, pin) {
    const name = node?.dataset?.name;
    if (!name || !isIncomingPin(node, pin)) return false;
    if (node.dataset.type === "stop") return true;
    return !pinHasIncoming(name, pin);
  }

  function edgePairKey(fromName, fromPin, toName, toPin) {
    const a = `${fromName}\0${fromPin}`;
    const b = `${toName}\0${toPin}`;
    return a < b ? `${a}\n${b}` : `${b}\n${a}`;
  }

  function hasEdgeBetween(fromName, fromPin, toName, toPin) {
    const key = edgePairKey(fromName, fromPin, toName, toPin);
    return edges.some(
      (edge) =>
        edgePairKey(edge.fromName, edge.fromPin, edge.toName, edge.toPin) ===
        key
    );
  }

  function edgeCubic(fromNode, fromPin, toNode, toPin, cursor, slot) {
    const start = pinPosition(fromNode, fromPin);
    const end = cursor || pinPosition(toNode, toPin, slot);
    const startNormal = PIN_NORMAL[fromPin] || PIN_NORMAL.bottom;
    const endNormal = PIN_NORMAL[toPin] || { x: 0, y: 0 };
    const dx = end.x - start.x;
    const dy = end.y - start.y;
    const dist = Math.hypot(dx, dy);
    const sameNode = fromNode === toNode;
    const along = Math.abs(startNormal.x * dx + startNormal.y * dy);
    const pull = sameNode
      ? Math.max(48, Math.max(fromNode.offsetWidth, fromNode.offsetHeight) * 0.5)
      : Math.max(18, Math.min(64, along * 0.4, dist * 0.3));
    return {
      p0: start,
      p1: {
        x: start.x + startNormal.x * pull,
        y: start.y + startNormal.y * pull,
      },
      p2: {
        x: end.x + endNormal.x * (cursor ? pull * 0.35 : pull),
        y: end.y + endNormal.y * (cursor ? pull * 0.35 : pull),
      },
      p3: end,
    };
  }

  function edgePathD(c) {
    return `M ${c.p0.x} ${c.p0.y} C ${c.p1.x} ${c.p1.y}, ${c.p2.x} ${c.p2.y}, ${c.p3.x} ${c.p3.y}`;
  }

  function edgePath(fromNode, fromPin, toNode, toPin, cursor, slot) {
    return edgePathD(edgeCubic(fromNode, fromPin, toNode, toPin, cursor, slot));
  }

  function cubicPoint(c, t) {
    const u = 1 - t;
    const uu = u * u;
    const tt = t * t;
    return {
      x: uu * u * c.p0.x + 3 * uu * t * c.p1.x + 3 * u * tt * c.p2.x + tt * t * c.p3.x,
      y: uu * u * c.p0.y + 3 * uu * t * c.p1.y + 3 * u * tt * c.p2.y + tt * t * c.p3.y,
    };
  }

  function distanceToSegment(p, a, b) {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len2 = dx * dx + dy * dy;
    if (len2 === 0) return Math.hypot(p.x - a.x, p.y - a.y);
    const t = Math.max(
      0,
      Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2)
    );
    return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
  }

  function distanceToCubic(p, c, samples = 48) {
    let min = Infinity;
    let prev = cubicPoint(c, 0);
    for (let i = 1; i <= samples; i++) {
      const next = cubicPoint(c, i / samples);
      min = Math.min(min, distanceToSegment(p, prev, next));
      prev = next;
    }
    return min;
  }

  function clearEdgePreview() {
    edgeLayer.querySelectorAll(".workflow-edge.is-preview").forEach((path) => {
      path.remove();
    });
    world.querySelectorAll(".workflow-pin.is-target").forEach((pin) => {
      pin.classList.remove("is-target");
    });
  }

  function workflowNodesByName() {
    const nodesByName = new Map();
    for (const node of world.querySelectorAll(".workflow-node")) {
      if (node.dataset.name) nodesByName.set(node.dataset.name, node);
    }
    return nodesByName;
  }

  function edgePathFor(edge, nodesByName) {
    const fromNode = nodesByName.get(edge.fromName);
    const toNode = nodesByName.get(edge.toName);
    if (!fromNode || !toNode) return "";
    const slot = toNode.dataset.type === "stop" ? incomingStopSlot(edge) : null;
    return edgePath(fromNode, edge.fromPin, toNode, edge.toPin, null, slot);
  }

  function syncEdgePaths(nodesByName) {
    const hits = edgeLayer.querySelectorAll("path.workflow-edge-hit");
    const vis = edgeLayer.querySelectorAll("path.workflow-edge:not(.is-preview)");
    if (hits.length !== edges.length || vis.length !== edges.length) return false;
    for (let index = 0; index < edges.length; index++) {
      if (Number(hits[index].dataset.edgeIndex) !== index || Number(vis[index].dataset.edgeIndex) !== index) {
        return false;
      }
      const d = edgePathFor(edges[index], nodesByName);
      if (!d) return false;
      hits[index].setAttribute("d", d);
      vis[index].setAttribute("d", d);
    }
    return true;
  }

  function renderEdges(mode) {
    // Hidden nodes have no dimensions. Draw their edges once the pane is visible.
    if (workflowView.classList.contains("hidden")) {
      edgesNeedRender = true;
      return;
    }
    edgesNeedRender = false;
    const nodesByName = workflowNodesByName();
    if (mode === "positions" && syncEdgePaths(nodesByName)) return;
    scheduleReferenceRefresh();
    edgeLayer.querySelectorAll("path.workflow-edge, path.workflow-edge-hit").forEach((path) => {
      path.remove();
    });
    const ns = "http://www.w3.org/2000/svg";
    for (const [index, edge] of edges.entries()) {
      const d = edgePathFor(edge, nodesByName);
      if (!d) continue;
      const hit = document.createElementNS(ns, "path");
      hit.setAttribute("class", "workflow-edge-hit");
      hit.setAttribute("fill", "none");
      hit.setAttribute("d", d);
      hit.dataset.edgeIndex = String(index);
      const path = document.createElementNS(ns, "path");
      path.setAttribute("class", "workflow-edge");
      path.setAttribute("fill", "none");
      path.setAttribute("d", d);
      path.setAttribute("marker-end", "url(#edge-arrow)");
      path.dataset.edgeIndex = String(index);
      if (selectedEdges.has(edge)) path.classList.add("is-selected");
      edgeLayer.append(hit, path);
    }
    updatePinLabels();
  }

  function scheduleReferenceRefresh() {
    const key = JSON.stringify({
      nodes: [...world.querySelectorAll(".workflow-node")].map(node => [node.dataset.name, node.dataset.type,
        node.dataset.shellIndex, node.dataset.textIndex, node.dataset.openIndex, node.dataset.evaluateIndex,
        node.dataset.numberIndex, node.dataset.computeIndex, node.dataset.booleanIndex, node.dataset.colorIndex, node.dataset.ways]),
      edges,
    });
    if (key === referenceTopologyKey) return;
    referenceTopologyKey = key;
    if (referenceRefreshQueued) return;
    referenceRefreshQueued = true;
    queueMicrotask(() => {
      referenceRefreshQueued = false;
      if (writeSettingsNode && !writeSettings.classList.contains("hidden")) {
        void loadWriteOptions(referenceDraft(writeSourceSelect) || writeSettingsNode.dataset.source || "");
        void loadWritePathOptions(referenceDraft(writePathField) || writeSettingsNode.dataset.path || "");
      }
      if (openSettingsNode && !openSettings.classList.contains("hidden")) {
        void loadOpenPathOptions(referenceDraft(openPathField) || openSettingsNode.dataset.path || "");
      }
      if (printSettingsNode && !printSettings.classList.contains("hidden")) void loadPrintOptions();
      if (computeSettingsNode && !computeSettings.classList.contains("hidden")) void loadComputeOptions();
      if (shellSettingsNode && !shellSettings.classList.contains("hidden")) void loadShellKindOptions();
      if (evaluateSettingsNode && !evaluateSettings.classList.contains("hidden")) void loadEvaluateOptions();
      if (ifSettingsNode && !ifSettings.classList.contains("hidden")) void loadIfOptions();
      if (settingsNode && !agentSettings.classList.contains("hidden")) {
        if (pendingRole === "Dynamic") {
          const selected = selectedRoleConfig();
          selected.roleValue ||= settingsNode.dataset.roleValue || "";
          selected.roleColor ||= settingsNode.dataset.roleColor || "";
          void loadRoleOptions(selected);
        } else {
          void loadRoleOptions();
        }
      }
      if (printCreateDialog?.open) void loadPrintCreateOptions();
      if (computeCreateDialog.open) void refreshComputeInsertion();
      for (const field of [
        agentPreamble, textField,
        numberValueField, booleanValueField, colorValueField,
      ]) paintOutRefEditor(field);
    });
  }

  function paintSelectedEdges() {
    edgeLayer.querySelectorAll("path.workflow-edge").forEach((path) => {
      if (path.classList.contains("is-preview")) return;
      const index = Number(path.dataset.edgeIndex);
      const edge = Number.isInteger(index) ? edges[index] : null;
      path.classList.toggle("is-selected", Boolean(edge && selectedEdges.has(edge)));
    });
  }

  function updatePinLabels() {
    for (const node of world.querySelectorAll(".workflow-node")) {
      const name = node.dataset.name;
      for (const pin of node.querySelectorAll(".workflow-pin")) {
        const id = pin.dataset.pin;
        if (id === PIN_IN || IN_PIN.test(id || "")) {
          pin.classList.toggle("has-edge", pinHasIncoming(name, id));
        } else {
          pin.classList.toggle("has-edge", pinHasOutgoing(name, id));
        }
      }
    }
  }

  function setEdgePreview(fromNode, fromPin, cursor, targetPin) {
    clearEdgePreview();
    const toNode = targetPin?.closest(".workflow-node");
    const toPin = targetPin?.dataset.pin;
    const validTarget =
      Boolean(targetPin) &&
      Boolean(toNode) &&
      canStartWire(fromNode, fromPin) &&
      canReceiveWire(toNode, toPin);
    const ns = "http://www.w3.org/2000/svg";
    const path = document.createElementNS(ns, "path");
    path.setAttribute("class", "workflow-edge is-preview");
    path.setAttribute(
      "d",
      edgePath(
        fromNode,
        fromPin,
        validTarget ? toNode : fromNode,
        validTarget ? toPin : fromPin,
        validTarget ? null : cursor,
        validTarget && toNode.dataset.type === "stop"
          ? { index: edges.filter((edge) => edge.toName === STOP_NODE_NAME).length,
              count: edges.filter((edge) => edge.toName === STOP_NODE_NAME).length + 1 }
          : null
      )
    );
    path.setAttribute("marker-end", "url(#edge-arrow)");
    edgeLayer.append(path);
    if (validTarget) targetPin.classList.add("is-target");
  }

  function pinFromPoint(clientX, clientY) {
    const hits = [...edgeLayer.querySelectorAll(".workflow-edge-hit")];
    const previous = hits.map((hit) => hit.style.pointerEvents);
    hits.forEach((hit) => {
      hit.style.pointerEvents = "none";
    });
    const el = document.elementFromPoint(clientX, clientY);
    hits.forEach((hit, index) => {
      hit.style.pointerEvents = previous[index];
    });
    return el?.closest?.(".workflow-pin") || null;
  }

  function setNodePosition(node, x, y, redraw = true) {
    node.dataset.x = String(x);
    node.dataset.y = String(y);
    node.style.left = `${x}px`;
    node.style.top = `${y}px`;
    if (redraw) renderEdges("positions");
  }

  function nodeBox(node, x = Number(node.dataset.x), y = Number(node.dataset.y)) {
    let size = nodeBoxCache?.get(node);
    if (!size) {
      size = { w: node.offsetWidth, h: node.offsetHeight };
      if (nodeBoxCache) nodeBoxCache.set(node, size);
    }
    return { x, y, w: size.w, h: size.h };
  }

  function boxEdges(box) {
    return {
      left: box.x,
      cx: box.x + box.w / 2,
      right: box.x + box.w,
      top: box.y,
      cy: box.y + box.h / 2,
      bottom: box.y + box.h,
    };
  }

  function mergeGuideLines(lines) {
    const vertical = new Map();
    const horizontal = new Map();
    const keyOf = (value) => value.toFixed(3);
    for (const line of lines) {
      if (line.axis === "v") {
        const key = keyOf(line.at);
        const prev = vertical.get(key);
        if (!prev) {
          vertical.set(key, {
            axis: "v",
            at: line.at,
            a: line.y1,
            b: line.y2,
          });
        } else {
          prev.a = Math.min(prev.a, line.y1);
          prev.b = Math.max(prev.b, line.y2);
        }
      } else {
        const key = keyOf(line.at);
        const prev = horizontal.get(key);
        if (!prev) {
          horizontal.set(key, {
            axis: "h",
            at: line.at,
            a: line.x1,
            b: line.x2,
          });
        } else {
          prev.a = Math.min(prev.a, line.x1);
          prev.b = Math.max(prev.b, line.x2);
        }
      }
    }
    return [...vertical.values(), ...horizontal.values()];
  }

  function clearAlignGuides() {
    alignGuides.replaceChildren();
  }

  function drawAlignGuides(lines) {
    const ns = "http://www.w3.org/2000/svg";
    clearAlignGuides();
    for (const line of mergeGuideLines(lines)) {
      const el = document.createElementNS(ns, "line");
      if (line.axis === "v") {
        const x = line.at * zoom + panX;
        el.setAttribute("x1", String(x));
        el.setAttribute("x2", String(x));
        el.setAttribute("y1", String(line.a * zoom + panY));
        el.setAttribute("y2", String(line.b * zoom + panY));
      } else {
        const y = line.at * zoom + panY;
        el.setAttribute("y1", String(y));
        el.setAttribute("y2", String(y));
        el.setAttribute("x1", String(line.a * zoom + panX));
        el.setAttribute("x2", String(line.b * zoom + panX));
      }
      alignGuides.append(el);
    }
  }

  function flushDragRender() {
    dragRenderFrame = 0;
    const job = pendingDragRender;
    pendingDragRender = null;
    if (!job || !movingNode) return;
    for (const item of movingGroup) {
      setNodePosition(item.node, item.startX + job.dx, item.startY + job.dy, false);
    }
    renderEdges("positions");
    drawAlignGuides(job.lines);
  }

  function snapAndGuides(node, x, y, ignore = []) {
    const threshold = SNAP_PX / zoom;
    const moving = nodeBox(node, x, y);
    const start = boxEdges(moving);
    const skip = new Set(ignore);
    skip.add(node);
    const others = [...world.querySelectorAll(".workflow-node")]
      .filter((other) => !skip.has(other))
      .map((other) => nodeBox(other));

    let bestXd = threshold;
    let bestYd = threshold;
    let dx = 0;
    let dy = 0;
    const xKeys = ["left", "cx", "right"];
    const yKeys = ["top", "cy", "bottom"];

    for (const other of others) {
      const edge = boxEdges(other);
      for (const me of xKeys) {
        for (const them of xKeys) {
          const dist = Math.abs(start[me] - edge[them]);
          if (dist < bestXd) {
            bestXd = dist;
            dx = edge[them] - start[me];
          }
        }
      }
      for (const me of yKeys) {
        for (const them of yKeys) {
          const dist = Math.abs(start[me] - edge[them]);
          if (dist < bestYd) {
            bestYd = dist;
            dy = edge[them] - start[me];
          }
        }
      }
    }

    const snappedX = bestXd <= threshold ? x + dx : x;
    const snappedY = bestYd <= threshold ? y + dy : y;
    const snapped = boxEdges(nodeBox(node, snappedX, snappedY));
    const epsilon = 0.51 / zoom;
    const lines = [];

    for (const other of others) {
      const edge = boxEdges(other);
      for (const them of xKeys) {
        if (
          Math.abs(snapped.left - edge[them]) <= epsilon ||
          Math.abs(snapped.cx - edge[them]) <= epsilon ||
          Math.abs(snapped.right - edge[them]) <= epsilon
        ) {
          lines.push({
            axis: "v",
            at: edge[them],
            y1: Math.min(snapped.top, edge.top),
            y2: Math.max(snapped.bottom, edge.bottom),
          });
        }
      }
      for (const them of yKeys) {
        if (
          Math.abs(snapped.top - edge[them]) <= epsilon ||
          Math.abs(snapped.cy - edge[them]) <= epsilon ||
          Math.abs(snapped.bottom - edge[them]) <= epsilon
        ) {
          lines.push({
            axis: "h",
            at: edge[them],
            x1: Math.min(snapped.left, edge.left),
            x2: Math.max(snapped.right, edge.right),
          });
        }
      }
    }

    return { x: snappedX, y: snappedY, lines };
  }

  function parseTimeout(value) {
    const timeout = Number(value);
    if (!Number.isFinite(timeout) || timeout < 0) return 0;
    return Math.floor(timeout);
  }

  function parseAgentKb(raw) {
    let value = raw;
    if (typeof raw === "string") {
      try {
        value = JSON.parse(raw);
      } catch {
        return [];
      }
    }
    if (!Array.isArray(value)) return [];
    const out = [];
    const seen = new Set();
    for (const item of value) {
      if (!item || typeof item !== "object") continue;
      const kind = String(item.kind || (item.server ? "mcp" : "")).trim();
      let name = String(item.name || "").trim();
      if (!kind || !name) continue;
      let server = String(item.server || "").trim();
      if (kind === "mcp" && name === "ask_user" && (!server || server === "YAAM")) {
        name = "YAAM_ask_user";
        server = "YAAM";
      }
      const ref =
        kind === "mcp"
          ? {
              kind: "mcp",
              server,
              name,
            }
          : { kind, name };
      const id = kbItemId(ref);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push(ref);
    }
    return out;
  }

  function kbKey(items) {
    return parseAgentKb(items)
      .map((item) => kbItemId(item))
      .filter(Boolean)
      .sort()
      .join("\n");
  }

  function setAgentKb(node, items) {
    node.dataset.kb = JSON.stringify(parseAgentKb(items));
  }

  function setAgentLlm(
    node,
    provider,
    model,
    effort,
    preamble,
    includeName,
    timeout,
    includeRole = false,
    providerValue = ""
  ) {
    node.dataset.provider = provider || "";
    node.dataset.model = model || "";
    node.dataset.effort = effort || "";
    if (variableProvider(provider)) node.dataset.providerValue = providerValue || "";
    else delete node.dataset.providerValue;
    node.dataset.preamble = preamble || "";
    node.dataset.includeName = includeFlagValue(includeName);
    node.dataset.includeRole = includeFlagValue(includeRole);
    node.dataset.timeout = timeoutFlagValue(timeout);
  }

  function appendPin(node, side, withLabel) {
    const pin = document.createElement("span");
    pin.className = "workflow-pin";
    pin.dataset.pin = side;
    if (withLabel) {
      const pinLabel = document.createElement("span");
      pinLabel.className = "workflow-pin-label";
      const key =
        side === "true"
          ? "IF (true)"
          : side === "false"
            ? "ELSE (false)"
            : side === PIN_IN || IN_PIN.test(side || "")
              ? "IN"
              : "OUT";
      pinLabel.setAttribute("data-i18n", key);
      pinLabel.textContent = t(key);
      pin.append(pinLabel);
    }
    node.append(pin);
  }

  function addStartPoint(x = spawnX, y = spawnY, markDirty = true) {
    if (hasStartPoint()) return;
    const node = document.createElement("div");
    node.className = "workflow-node workflow-start";
    node.dataset.type = "start";
    node.dataset.name = START_NODE_NAME;
    setNodePosition(node, x, y);
    const label = document.createElement("span");
    label.className = "workflow-start-label";
    label.setAttribute("data-i18n", "Start");
    label.textContent = t("Start");
    node.append(label);
    appendPin(node, PIN_OUT, false);
    node.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      event.stopPropagation();
      const selected = selectedAgents();
      if (
        node.classList.contains("is-selected") &&
        (selected.length > 1 || selectedEdges.size > 0)
      ) {
        showSelectionMenu(event);
        return;
      }
      selectAgent(node);
      showAgentMenu(event);
    });
    world.append(node);
    scheduleReferenceRefresh();
    updateEndpointMenuItems();
    if (markDirty) setDirty(true);
  }

  function addStopPoint(x = spawnX, y = spawnY, markDirty = true) {
    if (hasStopPoint()) return;
    const node = document.createElement("div");
    node.className = "workflow-node workflow-stop";
    node.dataset.type = "stop";
    node.dataset.name = STOP_NODE_NAME;
    setNodePosition(node, x, y);
    const label = document.createElement("span");
    label.className = "workflow-stop-label";
    label.setAttribute("data-i18n", "Stop");
    label.textContent = t("Stop");
    node.append(label);
    appendPin(node, PIN_IN, false);
    node.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      event.stopPropagation();
      const selected = selectedAgents();
      if (
        node.classList.contains("is-selected") &&
        (selected.length > 1 || selectedEdges.size > 0)
      ) {
        showSelectionMenu(event);
        return;
      }
      selectAgent(node);
      showAgentMenu(event);
    });
    world.append(node);
    scheduleReferenceRefresh();
    updateEndpointMenuItems();
    if (markDirty) setDirty(true);
  }

  function takenShellIndexes() {
    const used = new Set();
    for (const node of world.querySelectorAll(".workflow-node")) {
      if (node.dataset.type !== "shell") continue;
      const index = Number(node.dataset.shellIndex);
      if (Number.isInteger(index) && index >= 1) used.add(index);
    }
    return used;
  }

  function assignShellIndex(preferred) {
    const used = takenShellIndexes();
    const index = Number(preferred);
    if (Number.isInteger(index) && index >= 1 && !used.has(index)) return index;
    let next = 1;
    while (used.has(next)) next += 1;
    return next;
  }

  function nextShellName() {
    const taken = takenAgentNames();
    if (!taken.has("shell")) return "Shell";
    for (let n = 2; n < 10000; n++) {
      const name = `Shell${n}`;
      if (!taken.has(name.toLowerCase())) return name;
    }
    return "Shell";
  }

  function takenTextIndexes() {
    const used = new Set();
    for (const node of world.querySelectorAll(".workflow-node")) {
      if (node.dataset.type !== "text") continue;
      const index = Number(node.dataset.textIndex);
      if (Number.isInteger(index) && index >= 1) used.add(index);
    }
    return used;
  }

  function assignTextIndex(preferred) {
    const used = takenTextIndexes();
    const index = Number(preferred);
    if (Number.isInteger(index) && index >= 1 && !used.has(index)) return index;
    let next = 1;
    while (used.has(next)) next += 1;
    return next;
  }

  function nextTextName() {
    const taken = takenAgentNames();
    if (!taken.has("text")) return "Text";
    for (let n = 2; n < 10000; n++) {
      const name = `Text${n}`;
      if (!taken.has(name.toLowerCase())) return name;
    }
    return "Text";
  }

  function nextWriteName() {
    const taken = takenAgentNames();
    if (!taken.has("write")) return "Write";
    for (let n = 2; n < 10000; n++) {
      const name = `Write${n}`;
      if (!taken.has(name.toLowerCase())) return name;
    }
    return "Write";
  }

  function nextPrintName() {
    const taken = takenAgentNames();
    if (!taken.has("print")) return "Print";
    for (let n = 2; n < 10000; n++) {
      const name = `Print${n}`;
      if (!taken.has(name.toLowerCase())) return name;
    }
    return "Print";
  }

  function takenOpenIndexes() {
    const used = new Set();
    for (const node of world.querySelectorAll(".workflow-node")) {
      if (node.dataset.type !== "open") continue;
      const index = Number(node.dataset.openIndex);
      if (Number.isInteger(index) && index >= 1) used.add(index);
    }
    return used;
  }

  function assignOpenIndex(preferred) {
    const used = takenOpenIndexes();
    const index = Number(preferred);
    if (Number.isInteger(index) && index >= 1 && !used.has(index)) return index;
    let next = 1;
    while (used.has(next)) next += 1;
    return next;
  }

  function nextOpenName() {
    const taken = takenAgentNames();
    if (!taken.has("open")) return "Open";
    for (let n = 2; n < 10000; n++) {
      const name = `Open${n}`;
      if (!taken.has(name.toLowerCase())) return name;
    }
    return "Open";
  }

  function takenEvaluateIndexes() {
    const used = new Set();
    for (const node of world.querySelectorAll(".workflow-node")) {
      if (node.dataset.type !== "evaluate") continue;
      const index = Number(node.dataset.evaluateIndex);
      if (Number.isInteger(index) && index >= 1) used.add(index);
    }
    return used;
  }

  function assignEvaluateIndex(preferred) {
    const used = takenEvaluateIndexes();
    const index = Number(preferred);
    if (Number.isInteger(index) && index >= 1 && !used.has(index)) return index;
    let next = 1;
    while (used.has(next)) next += 1;
    return next;
  }

  function nextEvaluateName() {
    const taken = takenAgentNames();
    if (!taken.has("evaluate")) return "Evaluate";
    for (let n = 2; n < 10000; n++) {
      const name = `Evaluate${n}`;
      if (!taken.has(name.toLowerCase())) return name;
    }
    return "Evaluate";
  }

  function takenNumberIndexes() {
    const used = new Set();
    for (const node of world.querySelectorAll(".workflow-node")) {
      if (node.dataset.type !== "number") continue;
      const index = Number(node.dataset.numberIndex);
      if (Number.isInteger(index) && index >= 1) used.add(index);
    }
    return used;
  }

  function takenBooleanIndexes() {
    const used = new Set();
    for (const node of world.querySelectorAll(".workflow-node")) {
      if (node.dataset.type !== "boolean") continue;
      const index = Number(node.dataset.booleanIndex);
      if (Number.isInteger(index) && index >= 1) used.add(index);
    }
    return used;
  }

  function takenColorIndexes() {
    const used = new Set();
    for (const node of world.querySelectorAll(".workflow-node")) {
      if (node.dataset.type !== "color") continue;
      const index = Number(node.dataset.colorIndex);
      if (Number.isInteger(index) && index >= 1) used.add(index);
    }
    return used;
  }

  function assignNumberIndex(preferred) {
    const used = takenNumberIndexes();
    const index = Number(preferred);
    if (Number.isInteger(index) && index >= 1 && !used.has(index)) return index;
    let next = 1;
    while (used.has(next)) next += 1;
    return next;
  }

  function assignBooleanIndex(preferred) {
    const used = takenBooleanIndexes();
    const index = Number(preferred);
    if (Number.isInteger(index) && index >= 1 && index <= 999999999 && !used.has(index)) return index;
    let next = 1;
    while (used.has(next)) next += 1;
    return next;
  }

  function assignColorIndex(preferred) {
    const used = takenColorIndexes();
    const index = Number(preferred);
    if (Number.isInteger(index) && index >= 1 && index <= 999999999 && !used.has(index)) return index;
    let next = 1;
    while (used.has(next)) next += 1;
    return next;
  }

  function nextNumberName() {
    const taken = takenAgentNames();
    if (!taken.has("number")) return "Number";
    for (let n = 2; n < 10000; n++) {
      const name = `Number${n}`;
      if (!taken.has(name.toLowerCase())) return name;
    }
    return "Number";
  }

  function nextBooleanName() {
    const taken = takenAgentNames();
    if (!taken.has("boolean")) return "Boolean";
    for (let n = 2; n < 10000; n++) {
      const name = `Boolean${n}`;
      if (!taken.has(name.toLowerCase())) return name;
    }
    return "Boolean";
  }

  function nextColorName() {
    const taken = takenAgentNames();
    if (!taken.has("color")) return "Color";
    for (let n = 2; n < 10000; n++) {
      const name = `Color${n}`;
      if (!taken.has(name.toLowerCase())) return name;
    }
    return "Color";
  }

  function assignComputeIndex(preferred) {
    const used = new Set([...world.querySelectorAll('.workflow-node[data-type="compute"]')].map(node => Number(node.dataset.computeIndex)));
    const index = Number(preferred);
    if (Number.isInteger(index) && index >= 1 && !used.has(index)) return index;
    let next = 1;
    while (used.has(next)) next++;
    return next;
  }

  function nextComputeName() {
    const taken = takenAgentNames();
    if (!taken.has("compute")) return "Compute";
    for (let n = 2; n < 10000; n++) if (!taken.has(`compute${n}`)) return `Compute${n}`;
    return "Compute";
  }

  function nextParallelName() {
    const taken = takenAgentNames();
    if (!taken.has("parallel")) return "Parallel";
    for (let n = 2; n < 10000; n++) {
      const name = `Parallel${n}`;
      if (!taken.has(name.toLowerCase())) return name;
    }
    return "Parallel";
  }

  function nextMergeName() {
    const taken = takenAgentNames();
    if (!taken.has("merge")) return "Merge";
    for (let n = 2; n < 10000; n++) {
      const name = `Merge${n}`;
      if (!taken.has(name.toLowerCase())) return name;
    }
    return "Merge";
  }

  function nextIfName() {
    const taken = takenAgentNames();
    if (!taken.has("if")) return "If";
    for (let n = 2; n < 10000; n++) {
      const name = `If${n}`;
      if (!taken.has(name.toLowerCase())) return name;
    }
    return "If";
  }

  function applyIfLayout(node) {
    node.querySelectorAll(".workflow-pin").forEach((pin) => pin.remove());
    appendPin(node, PIN_IN, true);
    appendPin(node, "false", true);
    appendPin(node, "true", true);
  }

  function parseWays(value) {
    const n = Number(value);
    if (Number.isInteger(n) && n >= MIN_PARALLEL_WAYS && n <= MAX_PARALLEL_WAYS) {
      return n;
    }
    return MIN_PARALLEL_WAYS;
  }

  function waysErrorMessage(value) {
    const raw = String(value ?? "").trim();
    if (!/^[1-9]\d{0,2}$/.test(raw)) {
      return t("The number of ways must be an integer greater than or equal to 2.");
    }
    const n = Number(raw);
    if (!Number.isInteger(n) || n < MIN_PARALLEL_WAYS || n > MAX_PARALLEL_WAYS) {
      return t("The number of ways must be an integer greater than or equal to 2.");
    }
    return "";
  }

  function applyParallelLayout(node) {
    const ways = parseWays(node.dataset.ways);
    node.dataset.ways = String(ways);
    node.style.width = `${Math.max(12, ways * 2.75)}rem`;
    node.querySelectorAll(".workflow-pin").forEach((pin) => pin.remove());
    appendPin(node, PIN_IN, true);
    for (let i = 1; i <= ways; i++) {
      const id = `out${i}`;
      appendPin(node, id, true);
      const pin = node.querySelector(`.workflow-pin[data-pin="${id}"]`);
      if (pin) pin.style.left = `${((i - 0.5) / ways) * 100}%`;
    }
  }

  function setParallelWays(node, ways) {
    const next = parseWays(ways);
    const name = node.dataset.name;
    node.dataset.ways = String(next);
    applyParallelLayout(node);
    edges = edges.filter((edge) => {
      if (edge.fromName !== name) return true;
      const match = String(edge.fromPin || "").match(OUT_PIN);
      if (!match) return false;
      return Number(match[1]) <= next;
    });
    renderEdges();
  }

  function applyMergeLayout(node) {
    const ways = parseWays(node.dataset.ways);
    node.dataset.ways = String(ways);
    node.style.width = `${Math.max(12, ways * 2.75)}rem`;
    node.querySelectorAll(".workflow-pin").forEach((pin) => pin.remove());
    for (let i = 1; i <= ways; i++) {
      const id = `in${i}`;
      appendPin(node, id, true);
      const pin = node.querySelector(`.workflow-pin[data-pin="${id}"]`);
      if (pin) pin.style.left = `${((i - 0.5) / ways) * 100}%`;
    }
    appendPin(node, PIN_OUT, true);
  }

  function setMergeWays(node, ways) {
    const next = parseWays(ways);
    const name = node.dataset.name;
    node.dataset.ways = String(next);
    applyMergeLayout(node);
    edges = edges.filter((edge) => {
      if (edge.toName !== name) return true;
      const match = String(edge.toPin || "").match(IN_PIN);
      if (!match) return false;
      return Number(match[1]) <= next;
    });
    renderEdges();
  }

  function setGateWays(node, ways) {
    if (node.dataset.type === "merge") setMergeWays(node, ways);
    else setParallelWays(node, ways);
  }

  function mountWorkflowAgent(agent) {
    return addAgent(
      agent.name,
      agent.x,
      agent.y,
      false,
      agent.role,
      agent.provider,
      agent.model,
      agent.effort,
      agent.type,
      agent.preamble,
      agent.includeName,
      agent.timeout,
      agent.command,
      agent.text,
      agent.kb || agent.mcps,
      agent.includeRole,
      agent.path,
      agent.source,
      agent.shellIndex,
      agent.shell,
      agent.textIndex,
      agent.ways,
      agent.openIndex,
      agent.left,
      agent.operator,
      agent.right,
      agent.evaluateIndex,
      agent.value,
      agent.numberIndex,
      agent.computeIndex,
      agent.booleanIndex,
      agent.asyncPrint,
      agent.colorIndex,
      agent
    );
  }

  function addAgent(
    name,
    x = spawnX,
    y = spawnY,
    markDirty = true,
    role = DEFAULT_AGENT_ROLE,
    provider = "",
    model = "",
    effort = "",
    type = "llm",
    preamble = "",
    includeName = false,
    timeout = 0,
    command = "",
    text = "",
    kb = [],
    includeRole = false,
    path = "",
    source = "",
    shellIndex = 0,
    shell = "",
    textIndex = 0,
    ways = 0,
    openIndex = 0,
    left = "",
    operator = "==",
    right = "",
    evaluateIndex = 0,
    value = "",
    numberIndex = 0,
    computeIndex = 0,
    booleanIndex = 0,
    asyncPrint = "false",
    colorIndex = 0,
    roleConfig = {}
  ) {
    const node = document.createElement("div");
    node.className = "workflow-node";
    const kindType = moduleTypeOf(type);
    node.dataset.type = kindType;
    node.dataset.name = name;
    if (kindType === "llm") {
      setAgentRole(node, role, roleConfig);
      setAgentLlm(node, provider, model, effort, preamble, includeName, timeout, includeRole, roleConfig.providerValue);
      setAgentKb(node, kb);
    } else if (kindType === "shell") {
      node.dataset.command = command || "";
      node.dataset.timeout = timeoutFlagValue(timeout);
      node.dataset.shellIndex = String(assignShellIndex(shellIndex));
      if (shell) node.dataset.shell = shell;
    } else if (kindType === "text") {
      node.dataset.text = text || "";
      node.dataset.textIndex = String(assignTextIndex(textIndex));
    } else if (kindType === "write") {
      node.dataset.path = path || "";
      node.dataset.source = source || "";
    } else if (kindType === "print") {
      node.dataset.source = source || "";
      node.dataset.asyncPrint = String(asyncPrint);
    } else if (kindType === "open") {
      node.dataset.path = path || "";
      node.dataset.openIndex = String(assignOpenIndex(openIndex));
    } else if (kindType === "evaluate") {
      const storedType = roleConfig && roleConfig.valueType;
      node.dataset.valueType = ["number", "text", "boolean", "color"].includes(storedType) ? storedType : "number";
      node.dataset.left = left || "";
      node.dataset.operator = typeof operator === "string" ? operator : "==";
      node.dataset.right = right || "";
      node.dataset.evaluateIndex = String(assignEvaluateIndex(evaluateIndex));
    } else if (kindType === "compute") {
      node.dataset.left = left || "";
      node.dataset.operator = typeof operator === "string" ? operator : "";
      node.dataset.right = right || "";
      node.dataset.computeIndex = String(assignComputeIndex(computeIndex));
    } else if (kindType === "number") {
      node.dataset.value = value || "";
      node.dataset.numberIndex = String(assignNumberIndex(numberIndex));
    } else if (kindType === "boolean") {
      node.dataset.value = typeof value === "string" ? value : "";
      node.dataset.booleanIndex = String(assignBooleanIndex(booleanIndex));
    } else if (kindType === "color") {
      node.dataset.value = typeof value === "string" ? value : "";
      node.dataset.colorIndex = String(assignColorIndex(colorIndex));
    } else if (kindType === "parallel") {
      node.classList.add("workflow-parallel");
      node.dataset.ways = String(parseWays(ways));
    } else if (kindType === "merge") {
      node.classList.add("workflow-merge");
      node.dataset.ways = String(parseWays(ways));
    } else if (kindType === "if") {
      node.classList.add("workflow-if");
      node.dataset.source = source || "";
    }
    setNodePosition(node, x, y);

    const header = document.createElement("div");
    header.className =
      kindType === "if"
        ? "workflow-if-label"
        : kindType === "parallel"
        ? "workflow-parallel-label"
        : kindType === "merge"
          ? "workflow-merge-label"
          : kindType === "text" ||
              kindType === "write" ||
              kindType === "print" ||
              kindType === "open" ||
              kindType === "evaluate" ||
              kindType === "number" ||
              kindType === "boolean" ||
              kindType === "color" ||
              kindType === "compute"
            ? "flex items-center gap-2"
            : "flex items-start justify-between gap-3";

    const kindKey =
      kindType === "shell"
        ? "Shell"
        : kindType === "text"
          ? "Text"
          : kindType === "print"
            ? "Print"
          : kindType === "write"
            ? "Write file"
            : kindType === "open"
              ? "Open file"
              : kindType === "evaluate"
                ? "Evaluate Expression"
              : kindType === "compute"
                ? "Compute expression"
              : kindType === "number"
                ? "Number"
              : kindType === "boolean"
                ? "Boolean"
              : kindType === "color"
                ? "Color"
              : kindType === "parallel"
                ? "Parallel"
                : kindType === "merge"
                  ? "Merge"
                  : kindType === "if"
                    ? "If"
                  : "LLM Agent";
    const kind = document.createElement("p");
    kind.className =
      kindType === "parallel" || kindType === "merge" || kindType === "if"
        ? "text-xs text-base-content/70"
        : "text-xs text-base-content/60";
    kind.setAttribute("data-i18n", kindKey);
    kind.textContent = t(kindKey);

    const icon = document.createElement("span");
    icon.className =
      kindType === "shell"
        ? "agent-shell-icon"
        : kindType === "text"
          ? "agent-text-icon"
          : kindType === "print"
            ? "agent-print-icon"
          : kindType === "write"
            ? "agent-write-icon"
            : kindType === "open"
              ? "agent-open-icon"
              : kindType === "evaluate"
                ? "agent-evaluate-icon"
              : kindType === "compute"
                ? "agent-compute-icon"
              : kindType === "number"
                ? "agent-number-icon"
              : kindType === "boolean"
                ? "agent-boolean-icon"
              : kindType === "color"
                ? "agent-color-icon"
              : kindType === "parallel"
                ? "agent-parallel-icon"
                : kindType === "merge"
                  ? "agent-merge-icon"
                  : kindType === "if"
                    ? "agent-if-icon"
                  : "agent-bot-icon";
    icon.setAttribute("aria-hidden", "true");

    if (
      kindType === "text" ||
      kindType === "write" ||
      kindType === "print" ||
      kindType === "open" ||
      kindType === "evaluate" ||
      kindType === "number" ||
      kindType === "boolean" ||
      kindType === "color" ||
      kindType === "compute" ||
      kindType === "parallel" ||
      kindType === "merge" ||
      kindType === "if"
    ) {
      if (kindType === "if") header.append(kind);
      else header.append(icon, kind);
    } else {
      header.append(kind, icon);
    }

    if (kindType === "parallel") {
      node.append(header);
      applyParallelLayout(node);
    } else if (kindType === "merge") {
      node.append(header);
      applyMergeLayout(node);
    } else if (kindType === "if") {
      const shape = document.createElement("div");
      shape.className = "workflow-if-shape";
      shape.setAttribute("aria-hidden", "true");
      node.append(shape, header);
      applyIfLayout(node);
    } else {
      for (const side of AGENT_PINS) {
        appendPin(node, side, true);
      }
      node.append(header);
    }
    if (kindType === "llm") {
      const label = document.createElement("p");
      label.className = "agent-name mt-1 font-medium";
      label.textContent = name;
      node.append(label);
    }
    node.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      event.stopPropagation();
      const selected = selectedAgents();
      if (
        node.classList.contains("is-selected") &&
        (selected.length > 1 || selectedEdges.size > 0)
      ) {
        showSelectionMenu(event);
        return;
      }
      selectAgent(node);
      showAgentMenu(event);
    });
    world.append(node);
    scheduleReferenceRefresh();
    if (kindType === "llm") applyAgentRoleAppearance(node);
    if (markDirty) setDirty(true);
    return node;
  }

  function saveProject() {
    if (!workflowSnapshot) return Promise.resolve(false);
    const saving = workflowSaves.then(saveProjectNow);
    workflowSaves = saving.catch(() => false);
    return saving;
  }

  async function saveProjectNow() {
    if (writeSettingsNode && !writeSettings.classList.contains("hidden") && !(await saveWriteSettings())) return false;
    while (writePending.size) if ((await Promise.all([...writePending])).some(ok => !ok)) return false;
    if (settingsNode && !agentSettings.classList.contains("hidden") && !(await saveAgentSettings())) return false;
    while (rolePending.size) if ((await Promise.all([...rolePending])).some(ok => !ok)) return false;
    if (textSettingsNode && !textSettings.classList.contains("hidden")) await saveTextSettings();
    if (shellSettingsNode && !shellSettings.classList.contains("hidden")) await saveShellSettings();
    if (openSettingsNode && !openSettings.classList.contains("hidden")) await saveOpenSettings();
    if (evaluateSettingsNode && !evaluateSettings.classList.contains("hidden")) await saveEvaluateSettings();
    if (ifSettingsNode && !ifSettings.classList.contains("hidden") && !(await saveIfSettings())) return false;
    if (numberSettingsNode && !numberSettings.classList.contains("hidden")) await saveNumberSettings();
    if (booleanSettingsNode && !booleanSettings.classList.contains("hidden")) await saveBooleanSettings();
    if (colorSettingsNode && !colorSettings.classList.contains("hidden")) await saveColorSettings();
    while (templatePending.size) await Promise.all([...templatePending]);
    while (printPastes.size) await Promise.all([...printPastes]);
    if (computeSettingsNode && !computeSettings.classList.contains("hidden") && !(await saveComputeSettings())) return false;
    while (computePending.size) if ((await Promise.all([...computePending])).some(ok => !ok)) return false;
    if (printSettingsNode && !printSettings.classList.contains("hidden") && !(await savePrintSettings())) return false;
    while (printPending.size) {
      const results = await Promise.all([...printPending]);
      if (results.some(ok => !ok)) return false;
    }
    const version = graphVersion;
    const result = await window.YAAM?.saveProject?.(collectWorkflow(), workflowSnapshot);
    if (!result?.ok) {
      if (result?.conflict && !dirty) setDirty(true);
      return false;
    }
    workflowSnapshot = { root: workflowSnapshot.root, expectedRevision: result.revision };
    // Close and Run must also see that a newer edit still needs saving.
    if (graphVersion !== version) return false;
    setDirty(false);
    return true;
  }

  async function saveProjectShortcut() {
    if (settingsNode && !agentSettings.classList.contains("hidden")) {
      if (!(await saveAgentSettings())) return false;
    }
    if (shellSettingsNode && !shellSettings.classList.contains("hidden")) {
      if (!(await saveShellSettings())) return false;
    }
    if (textSettingsNode && !textSettings.classList.contains("hidden")) {
      await saveTextSettings();
    }
    if (writeSettingsNode && !writeSettings.classList.contains("hidden")) {
      if (!(await saveWriteSettings())) return false;
    }
    if (printSettingsNode && !printSettings.classList.contains("hidden")) {
      if (!(await savePrintSettings())) return false;
    }
    if (computeSettingsNode && !computeSettings.classList.contains("hidden")) {
      if (!(await saveComputeSettings())) return false;
    }
    if (openSettingsNode && !openSettings.classList.contains("hidden")) {
      if (!(await saveOpenSettings())) return false;
    }
    if (evaluateSettingsNode && !evaluateSettings.classList.contains("hidden")) {
      if (!(await saveEvaluateSettings())) return false;
    }
    if (numberSettingsNode && !numberSettings.classList.contains("hidden")) {
      await saveNumberSettings();
    }
    if (booleanSettingsNode && !booleanSettings.classList.contains("hidden")) {
      await saveBooleanSettings();
    }
    if (colorSettingsNode && !colorSettings.classList.contains("hidden")) {
      await saveColorSettings();
    }
    if (parallelSettingsNode && !parallelSettings.classList.contains("hidden")) {
      if (!saveParallelSettings()) return false;
    }
    if (ifSettingsNode && !ifSettings.classList.contains("hidden")) {
      if (!(await saveIfSettings())) return false;
    }
    return saveProject();
  }
  window.saveWorkflowProject = saveProject;
  window.saveWorkflowFromShortcut = saveProjectShortcut;

  canvas.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    if (
      !menu.classList.contains("hidden") ||
      !agentMenu.classList.contains("hidden") ||
      !edgeMenu.classList.contains("hidden") ||
      !selectionMenu.classList.contains("hidden")
    ) {
      hideMenus();
      return;
    }
    lastX = event.clientX;
    lastY = event.clientY;
    const pin =
      event.target.closest(".workflow-pin") ||
      pinFromPoint(event.clientX, event.clientY);
    const pinNode = pin?.closest(".workflow-node");
    if (pin && pinNode && canStartWire(pinNode, pin.dataset.pin)) {
      canvas.setPointerCapture(event.pointerId);
      selectAgent(pinNode);
      wiring = { node: pinNode, pin: pin.dataset.pin };
      canvas.classList.add("is-wiring");
      setEdgePreview(pinNode, wiring.pin, toWorld(event), pin);
      return;
    }
    const node =
      event.target.closest(".workflow-node") ||
      (document.elementFromPoint(event.clientX, event.clientY) || {}).closest?.(
        ".workflow-node"
      );
    if (node && event.detail >= 2) {
      const settingsNode = canvasSettingsNode(event);
      if (settingsNode) {
        event.preventDefault();
        openSettingsFromCanvas(settingsNode);
      }
      return;
    }
    if (node) {
      const selected = selectedAgents();
      const group =
        selected.length > 1 && selected.includes(node) ? selected : [node];
      if (group.length === 1) {
        clearSelection();
        node.classList.add("is-selected");
      }
      movingNode = node;
      movingGroup = group.map((item) => ({
        node: item,
        startX: Number(item.dataset.x),
        startY: Number(item.dataset.y),
      }));
      nodeMoved = false;
      dragStartX = Number(node.dataset.x);
      dragStartY = Number(node.dataset.y);
      dragPointerX = event.clientX;
      dragPointerY = event.clientY;
      dragPointerId = event.pointerId;
      return;
    }
    canvas.setPointerCapture(event.pointerId);
    if (selectMode) {
      const point = canvasPoint(event);
      selecting = true;
      selectStartX = point.x;
      selectStartY = point.y;
      updateSelectionMarquee(point.x, point.y, point.x, point.y);
      return;
    }
    clearSelection();
    panning = true;
    canvas.classList.add("is-panning");
  });

  canvas.addEventListener("pointermove", (event) => {
    if (wiring) {
      const target = pinFromPoint(event.clientX, event.clientY);
      setEdgePreview(wiring.node, wiring.pin, toWorld(event), target);
      return;
    }
    if (movingNode) {
      if (!canvas.classList.contains("is-moving-node")) {
        if (Math.hypot(event.clientX - dragPointerX, event.clientY - dragPointerY) < 5) {
          return;
        }
        if (dragPointerId != null) canvas.setPointerCapture(dragPointerId);
        for (const item of movingGroup) item.node.classList.add("is-dragging");
        canvas.classList.add("is-moving-node");
        nodeBoxCache = new Map();
      }
      const origin =
        movingGroup.find((item) => item.node === movingNode) || {
          startX: dragStartX,
          startY: dragStartY,
        };
      const x = origin.startX + (event.clientX - dragPointerX) / zoom;
      const y = origin.startY + (event.clientY - dragPointerY) / zoom;
      const ignore = movingGroup.map((item) => item.node);
      const snapped = snapAndGuides(movingNode, x, y, ignore);
      const dx = snapped.x - origin.startX;
      const dy = snapped.y - origin.startY;
      pendingDragRender = { dx, dy, lines: snapped.lines };
      nodeMoved = Math.abs(dx) > 0.01 || Math.abs(dy) > 0.01;
      if (!dragRenderFrame) dragRenderFrame = requestAnimationFrame(flushDragRender);
      return;
    }
    if (selecting) {
      const point = canvasPoint(event);
      updateSelectionMarquee(selectStartX, selectStartY, point.x, point.y);
      selectInMarquee(selectStartX, selectStartY, point.x, point.y);
      return;
    }
    if (!panning) return;
    panX += event.clientX - lastX;
    panY += event.clientY - lastY;
    lastX = event.clientX;
    lastY = event.clientY;
    applyView();
  });

  function finishWiring(event) {
    const source = wiring;
    wiring = null;
    canvas.classList.remove("is-wiring");
    const target = pinFromPoint(event.clientX, event.clientY);
    clearEdgePreview();
    if (!source || !target) return;
    const toNode = target.closest(".workflow-node");
    const toPin = target.dataset.pin;
    if (
      !toNode ||
      !canStartWire(source.node, source.pin) ||
      !canReceiveWire(toNode, toPin)
    ) {
      return;
    }
    const fromName = source.node.dataset.name;
    const toName = toNode.dataset.name;
    if (!fromName || !toName) return;
    if (hasEdgeBetween(fromName, source.pin, toName, toPin)) return;
    edges.push({
      fromName,
      fromPin: source.pin,
      toName,
      toPin,
    });
    setDirty(true);
    renderEdges();
  }

  function stopDrag(event) {
    if (wiring) {
      finishWiring(event);
    }
    if (movingNode) {
      if (dragRenderFrame) {
        cancelAnimationFrame(dragRenderFrame);
        flushDragRender();
      }
      for (const item of movingGroup) item.node.classList.remove("is-dragging");
      canvas.classList.remove("is-moving-node");
      clearAlignGuides();
      if (nodeMoved) setDirty(true);
      nodeBoxCache = null;
      followSettingsSelection();
      movingNode = null;
      movingGroup = [];
      nodeMoved = false;
      dragPointerId = null;
    }
    if (selecting) {
      const point = canvasPoint(event);
      const width = Math.abs(point.x - selectStartX);
      const height = Math.abs(point.y - selectStartY);
      if (width < 4 && height < 4) {
        const edge = edgeHitFromEvent(event);
        if (edge) {
          clearSelection();
          selectedEdges.add(edge);
          paintSelectedEdges();
        } else {
          clearSelection();
        }
      } else selectInMarquee(selectStartX, selectStartY, point.x, point.y);
      hideSelectionMarquee();
      selecting = false;
      followSettingsSelection();
    }
    if (panning) {
      panning = false;
      canvas.classList.remove("is-panning");
    }
    if (canvas.hasPointerCapture(event.pointerId)) {
      canvas.releasePointerCapture(event.pointerId);
    }
  }

  canvas.addEventListener("pointerup", stopDrag);
  canvas.addEventListener("pointercancel", stopDrag);

  canvas.addEventListener("dblclick", (event) => {
    const node = canvasSettingsNode(event);
    if (!node) return;
    event.preventDefault();
    openSettingsFromCanvas(node);
  });

  const EDGE_HIT_PX = 8;

  function edgeHitFromEvent(event) {
    const point = toWorld(event);
    const limit = EDGE_HIT_PX / zoom;
    const nodesByName = new Map();
    for (const node of world.querySelectorAll(".workflow-node")) {
      if (node.dataset.name) nodesByName.set(node.dataset.name, node);
    }
    let best = null;
    let bestDist = limit;
    for (let i = edges.length - 1; i >= 0; i--) {
      const edge = edges[i];
      const fromNode = nodesByName.get(edge.fromName);
      const toNode = nodesByName.get(edge.toName);
      if (!fromNode || !toNode) continue;
      const dist = distanceToCubic(
        point,
        edgeCubic(fromNode, edge.fromPin, toNode, edge.toPin, null,
          toNode.dataset.type === "stop" ? incomingStopSlot(edge) : null)
      );
      if (dist <= bestDist) {
        bestDist = dist;
        best = edge;
      }
    }
    return best;
  }

  function showEdgeMenu(event, edge) {
    contextEdge = edge;
    hideMenus();
    placeMenu(edgeMenu, event);
  }

  canvas.addEventListener("contextmenu", (event) => {
    event.preventDefault();
    event.stopPropagation();
    if (event.target.closest(".workflow-node")) return;
    const edge = edgeHitFromEvent(event);
    if (edge) {
      if (
        selectedEdges.has(edge) &&
        (selectedEdges.size > 1 || selectedAgents().length > 0)
      ) {
        showSelectionMenu(event);
        return;
      }
      showEdgeMenu(event, edge);
      return;
    }
    const nodeCount = selectedAgents().length;
    const edgeCount = selectedEdges.size;
    if (nodeCount + edgeCount > 1 || (selectMode && nodeCount + edgeCount > 0)) {
      showSelectionMenu(event);
      return;
    }
    clearSelection();
    showCanvasMenu(event);
  });

  document.addEventListener("pointerdown", (event) => {
    const kbFolderMenu = document.getElementById("kb-folder-menu");
    const inMenu =
      menu.contains(event.target) ||
      agentMenu.contains(event.target) ||
      edgeMenu.contains(event.target) ||
      selectionMenu.contains(event.target) ||
      // Keep the role option mounted through pointerup/click. hideMenus also
      // closes this picker, so treating it as an outside click loses selection.
      agentRolePicker.contains(event.target) ||
      Boolean(kbFolderMenu && kbFolderMenu.contains(event.target));
    if (!inMenu) hideMenus();
    if (!agentRolePicker.contains(event.target)) closeRoleMenu();
    const kindPicker = document.getElementById("kb-file-kind-picker");
    if (kindPicker && !kindPicker.contains(event.target)) closeKbFileKindMenu();
  });

  agentRoleButton.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    const open = agentRoleMenu.classList.contains("hidden");
    if (open) {
      fillRoleMenu();
      setRolePicker(pendingRole);
      agentRoleMenu.classList.remove("hidden");
      agentRoleButton.setAttribute("aria-expanded", "true");
    } else {
      closeRoleMenu();
    }
  });

  canvas.addEventListener(
    "wheel",
    (event) => {
      event.preventDefault();
      hideMenus();
      zoomAt(canvasPoint(event), event.deltaY < 0 ? 1.08 : 1 / 1.08);
    },
    { passive: false }
  );

  document.getElementById("canvas-tools").addEventListener("pointerdown", (event) => {
    event.stopPropagation();
  });
  document.getElementById("canvas-run-bar")?.addEventListener("pointerdown", (event) => {
    event.stopPropagation();
  });

  gridBtn.addEventListener("click", () => {
    hideMenus();
    const current = gridMode();
    setGridMode(
      current === "dots" ? "plain" : current === "plain" ? "grid" : "dots"
    );
  });

  selectBtn.addEventListener("click", () => {
    hideMenus();
    setSelectMode(!selectMode);
  });

  zoomInBtn.addEventListener("click", () => {
    hideMenus();
    zoomAt(canvasCenter(), 1.08);
  });
  zoomOutBtn.addEventListener("click", () => {
    hideMenus();
    zoomAt(canvasCenter(), 1 / 1.08);
  });
  homeBtn.addEventListener("click", () => {
    hideMenus();
    resetView();
  });
  runBtn.addEventListener("click", () => {
    hideMenus();
    runWorkflow();
  });

  function runStatusLabel(status, item) {
    if (status === "scheduled") {
      return t("Scheduled for {time}", { time: formatRunStartAt(item?.start_at) });
    }
    if (status === "running") return t("Running...");
    if (status === "ok") return t("Completed");
    if (status === "stopped") return t("Stopped");
    if (status === "error") return t("Execution failed.");
    return t("Unknown");
  }

  const runContextChoice = new Map();
  let runErrorSnapshot = null;

  function runErrorText(error) {
    if (error == null) return "";
    if (typeof error === "string") return error.trim() ? error : "";
    // Older/imported records can contain structured diagnostics.
    if (typeof error === "object") {
      try { return JSON.stringify(error, null, 2) || ""; }
      catch { return ""; }
    }
    return String(error);
  }

  function openRunErrorDialog(item) {
    // Keep the saved diagnostic stable while the executions list keeps polling.
    runErrorSnapshot = { id: String(item.id || ""), text: runErrorText(item.error) };
    runErrorId.textContent = runErrorSnapshot.id;
    runErrorContent.textContent = runErrorSnapshot.text ||
      t("No failure details are available for this execution.");
    runErrorContent.scrollTop = 0;
    runErrorId.scrollTop = 0;
    if (!runErrorDialog.open) runErrorDialog.showModal();
    runErrorClose.focus({ preventScroll: true });
  }

  function focusRunErrorButton(id) {
    const button = runsList.querySelector(
      `[data-run-id="${CSS.escape(id)}"] .run-error-info`
    );
    (button || runsDialogClose).focus({ preventScroll: true });
  }

  runErrorClose.addEventListener("click", () => runErrorDialog.close());
  runErrorDialog.addEventListener("close", () => {
    if (runErrorDialog.open) return;
    const id = runErrorSnapshot?.id;
    runErrorSnapshot = null;
    runErrorContent.textContent = "";
    runErrorId.textContent = "";
    if (runsDialog.open && id != null) focusRunErrorButton(id);
  });
  runsDialog.addEventListener("close", () => {
    if (!runsDialog.open && runErrorDialog.open) runErrorDialog.close();
  });
  window.addEventListener("YAAM:language-changed", () => {
    updateTitle();
    if (runErrorDialog.open && runErrorSnapshot && !runErrorSnapshot.text) {
      runErrorContent.textContent = t("No failure details are available for this execution.");
    }
  });
  window.YAAM?.onConnectorsChanged?.(() => {
    fillProviderSelect();
    if (!dialog?.open) return;
    const providers = connectedProviders();
    const selected = agentCreateProvider.value;
    agentCreateProvider.replaceChildren();
    const placeholder = document.createElement("option");
    placeholder.value = "";
    placeholder.textContent = t("Select a provider");
    agentCreateProvider.append(placeholder);
    for (const provider of providers) {
      const option = document.createElement("option");
      option.value = provider;
      option.textContent = providerLabel(provider);
      agentCreateProvider.append(option);
    }
    if (providers.includes(selected)) {
      agentCreateProvider.value = selected;
      agentCreateProvider.disabled = false;
      syncAgentCreateButton();
      return;
    }
    invalidateAgentCreation();
    agentCreateProvider.value = "";
    agentCreateProvider.disabled = !providers.length;
    creationPlaceholder(agentCreateModel, "Select a model");
    creationPlaceholder(agentCreateEffort, "Select an effort");
    agentCreateCatalog = { models: [], efforts: [] };
    setCreationStatus(providers.length ? "" : t("No connected providers."), !providers.length);
    syncAgentCreateButton();
  });

  function runAgents(item) {
    const agents = item?.agents;
    if (!agents || typeof agents !== "object" || Array.isArray(agents)) return {};
    return agents;
  }

  function runAgentNames(item) {
    return Object.keys(runAgents(item)).sort((a, b) => a.localeCompare(b));
  }

  function selectedRunAgent(item) {
    const names = runAgentNames(item);
    if (!names.length) return "";
    const saved = runContextChoice.get(item.id);
    if (saved && names.includes(saved)) return saved;
    if (item.node && names.includes(item.node)) return item.node;
    return names[0];
  }

  function formatTokenCount(value) {
    if (!Number.isFinite(value) || value < 0) return "—";
    return Math.trunc(value).toLocaleString(dateLocale());
  }

  function contextEntry(item, name) {
    return runAgents(item)[name] || {};
  }

  function fillRunContextStats(item, name, el) {
    if (!el) return;
    const entry = contextEntry(item, name);
    const used = formatTokenCount(Number(entry.used));
    const total = Number(entry.total) > 0 ? formatTokenCount(Number(entry.total)) : "—";
    el.textContent = t("{used}/{total} tokens", { used, total });
  }

  function updateRunContextNumbers(items) {
    for (const item of items || []) {
      const id = item.id || "";
      const name = selectedRunAgent(item);
      fillRunContextStats(
        item,
        name,
        runsList.querySelector(`[data-run-context="${CSS.escape(id)}"]`)
      );
    }
  }

  function renderRunsList(items) {
    const active = document.activeElement;
    if (active && runsList.contains(active) && active.tagName === "SELECT") {
      updateRunContextNumbers(items);
      return;
    }
    const focusedErrorId = active?.matches(".run-error-info") && runsList.contains(active)
      ? active.closest("[data-run-id]")?.dataset.runId : null;
    runsList.replaceChildren();
    if (!items.length) {
      runsEmpty.classList.remove("hidden");
      if (focusedErrorId != null && runsDialog.open) runsDialogClose.focus({ preventScroll: true });
      return;
    }
    runsEmpty.classList.add("hidden");
    for (const item of items) {
      const id = item.id || "";
      const color = item.color || "#22c55e";
      const wrap = document.createElement("div");
      wrap.className = "run-list-item";
      wrap.dataset.runId = id;
      const row = document.createElement("div");
      row.className = "run-list-row";
      const swatch = document.createElement("span");
      swatch.className = "run-list-swatch";
      swatch.style.background = color;
      const name = document.createElement("span");
      name.className = "run-list-id";
      name.textContent = id;
      const status = document.createElement("span");
      status.className = "run-list-status";
      status.textContent = runStatusLabel(item.status, item);
      row.append(swatch, name, status);
      if (item.status === "error") {
        const info = document.createElement("button");
        info.type = "button";
        info.className =
          "run-error-info tooltip tooltip-left hover-relief inline-flex h-6 w-6 items-center justify-center text-base-content";
        const label = t("Show failure details");
        info.setAttribute("aria-label", label);
        info.setAttribute("data-i18n-aria", "Show failure details");
        info.setAttribute("data-i18n-tip", "Show failure details");
        info.setAttribute("data-tip", label);
        info.setAttribute("aria-haspopup", "dialog");
        info.setAttribute("aria-controls", "run-error-dialog");
        const icon = document.createElement("span");
        icon.className = "run-info-icon";
        icon.setAttribute("aria-hidden", "true");
        info.append(icon);
        info.addEventListener("click", () => openRunErrorDialog(item));
        row.append(info);
      }
      if (item.status === "running" || item.status === "scheduled") {
        const stop = document.createElement("button");
        stop.type = "button";
        stop.className =
          "tooltip tooltip-left hover-relief inline-flex h-6 w-6 items-center justify-center text-base-content";
        const stopLabel = t("Stop");
        stop.setAttribute("aria-label", stopLabel);
        stop.setAttribute("data-i18n-aria", "Stop");
        stop.setAttribute("data-i18n-tip", "Stop");
        stop.setAttribute("data-tip", stopLabel);
        const icon = document.createElement("span");
        icon.className = "run-stop-icon";
        icon.setAttribute("aria-hidden", "true");
        stop.append(icon);
        stop.addEventListener("click", async () => {
          stop.disabled = true;
          await window.YAAM?.stopRun?.(id);
          await openRunsDialog();
          pollWorkflowRuns();
        });
        row.append(stop);
      }
      wrap.append(row);
      const agentNames = runAgentNames(item);
      if (agentNames.length) {
        const context = document.createElement("div");
        context.className = "run-context";
        const selectLabel = document.createElement("span");
        selectLabel.className = "run-context-stat-label";
        selectLabel.setAttribute("data-i18n", "Context");
        selectLabel.textContent = t("Context");
        const select = document.createElement("select");
        select.className = "run-agent-select";
        select.setAttribute("aria-label", t("Context"));
        const chosen = selectedRunAgent(item);
        for (const agentName of agentNames) {
          const option = document.createElement("option");
          option.value = agentName;
          option.textContent = agentName;
          if (agentName === chosen) option.selected = true;
          select.append(option);
        }
        const usage = document.createElement("p");
        usage.className = "run-context-usage";
        usage.dataset.runContext = id;
        fillRunContextStats(item, chosen, usage);
        select.addEventListener("change", () => {
          runContextChoice.set(id, select.value);
          fillRunContextStats(item, select.value, usage);
        });
        context.append(selectLabel, select, usage);
        wrap.append(context);
      }
      runsList.append(wrap);
    }
    if (typeof applyI18n === "function") applyI18n();
    if (focusedErrorId != null && runsDialog.open && !runErrorDialog.open) {
      focusRunErrorButton(focusedErrorId);
    }
  }

  async function openRunsDialog() {
    const result = await window.YAAM?.listRuns?.();
    const items = Array.isArray(result?.runs) ? result.runs : [];
    renderRunsList(items);
    if (!runsDialog.open) runsDialog.showModal();
  }

  runsBtn.addEventListener("click", () => {
    hideMenus();
    openRunsDialog();
  });
  runsDialogClose.addEventListener("click", () => {
    runsDialog.close();
  });
  runsDialogClear.addEventListener("click", async () => {
    const ok = await window.YAAM?.confirm?.(
      "Clean",
      "Delete finished execution records? Running workflows will be kept.",
      true
    );
    if (!ok) return;
    await window.YAAM?.clearRuns?.();
    await openRunsDialog();
    pollWorkflowRuns();
  });
  runDialogCancel.addEventListener("click", () => {
    runDialog.close();
  });
  runDialogConfirm.addEventListener("click", () => {
    confirmRunDialog();
  });
  runIdInput.addEventListener("input", () => {
    setRunIdError("");
  });
  runIdInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      confirmRunDialog();
    }
  });
  runStartInput.addEventListener("input", () => {
    setRunStartError("");
  });
  runStartInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      confirmRunDialog();
    }
  });
  runStartClear.addEventListener("click", () => {
    runStartInput.value = "";
    setRunStartError("");
    runStartInput.focus();
  });

  copyAgentBtn.addEventListener("click", (event) => {
    event.preventDefault();
    hideMenus();
    const nodes = selectedAgents();
    if (nodes.length === 0) {
      const node = selectedAgent();
      if (node) copyAgents([node]);
      return;
    }
    copyAgents(nodes);
  });

  copySelectionBtn.addEventListener("click", (event) => {
    event.preventDefault();
    hideMenus();
    copyAgents(selectedAgents());
  });

  pasteAgentsBtn.addEventListener("click", (event) => {
    event.preventDefault();
    if (pasteAgentsBtn.disabled) return;
    hideMenus();
    pasteClipboard();
  });

  addMenuWrap?.addEventListener("pointerenter", () => {
    openAddSubmenu();
  });
  addMenuWrap?.addEventListener("pointerleave", () => {
    closeAddSubmenu();
  });
  addMenuOpen?.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    openAddSubmenu();
  });
  flowControlWrap?.addEventListener("pointerenter", openFlowControlSubmenu);
  flowControlWrap?.addEventListener("pointerleave", closeFlowControlSubmenu);
  flowControlButton?.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    openFlowControlSubmenu();
  });
  dataMenuWrap?.addEventListener("pointerenter", openDataSubmenu);
  dataMenuWrap?.addEventListener("pointerleave", closeDataSubmenu);
  dataMenuButton?.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    openDataSubmenu();
  });
  filesMenuWrap?.addEventListener("pointerenter", openFilesSubmenu);
  filesMenuWrap?.addEventListener("pointerleave", closeFilesSubmenu);
  filesMenuButton?.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    openFilesSubmenu();
  });
  actionsMenuWrap?.addEventListener("pointerenter", openActionsSubmenu);
  actionsMenuWrap?.addEventListener("pointerleave", closeActionsSubmenu);
  actionsMenuButton?.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    openActionsSubmenu();
  });

  function agentCreationSelection() {
    return { name: nameInput.value.trim(), provider: agentCreateProvider.value,
      model: agentCreateModel.value, effort: agentCreateEffort.value };
  }

  function creationEfforts() {
    const model = agentCreateCatalog.models.find(item => item.id === agentCreateModel.value);
    if (!model) return [];
    const source = Object.hasOwn(model, "efforts") ? model.efforts : agentCreateCatalog.efforts;
    return Array.isArray(source) ? [...new Set(source.filter(value => typeof value === "string" && value.trim()))] : [];
  }

  function syncAgentCreateButton() {
    const value = agentCreationSelection();
    agentCreateConfirm.disabled = agentCreateLoading || agentCreateValidating ||
      !value.name || Boolean(agentNameError(value.name)) || !connectedProviders().includes(value.provider) ||
      !agentCreateCatalog.models.some(item => item.id === value.model) || !creationEfforts().includes(value.effort);
    agentCreateConfirm.setAttribute("aria-busy", agentCreateValidating ? "true" : "false");
  }

  function setCreationStatus(message = "", error = false, retry = false) {
    agentCreateStatus.textContent = message;
    agentCreateStatus.classList.toggle("hidden", !message);
    agentCreateStatus.classList.toggle("text-error", error);
    agentCreateStatus.classList.toggle("text-base-content/60", !error);
    agentCreateRetry.classList.toggle("hidden", !retry);
  }

  function creationPlaceholder(select, key) {
    const option = document.createElement("option");
    option.value = ""; option.textContent = t(key); option.disabled = true; option.selected = true;
    select.replaceChildren(option); select.disabled = true;
  }

  function invalidateAgentCreation() {
    agentCreateFormVersion++;
    if (agentCreateValidating) setCreationStatus();
    agentCreateValidating = false;
    setNameError("");
  }

  function fillCreationEfforts(preferred = "") {
    creationPlaceholder(agentCreateEffort, "Select an effort");
    const model = agentCreateCatalog.models.find(item => item.id === agentCreateModel.value);
    const efforts = creationEfforts();
    for (const effort of efforts) {
      const option = document.createElement("option"); option.value = effort; option.textContent = effort === "default" ? t("Provider default") : effort;
      agentCreateEffort.append(option);
    }
    if (efforts.length) {
      const wanted = preferred || model?.defaultEffort || agentCreateCatalog.defaultEffort;
      agentCreateEffort.value = efforts.includes(wanted) ? wanted : efforts[0];
      agentCreateEffort.disabled = false;
      setCreationStatus();
    } else if (model) setCreationStatus(t("No effort options are available for this model."), true, true);
    syncAgentCreateButton();
  }

  async function loadCreationCatalog() {
    const provider = agentCreateProvider.value, session = agentCreateSession;
    const request = ++agentCreateCatalogRequest;
    const preferredModel = agentCreateModel.value, preferredEffort = agentCreateEffort.value;
    agentCreateCatalog = { models: [], efforts: [] };
    creationPlaceholder(agentCreateModel, "Select a model");
    creationPlaceholder(agentCreateEffort, "Select an effort");
    agentCreateLoading = Boolean(provider);
    if (!provider) { setCreationStatus(); syncAgentCreateButton(); return; }
    setCreationStatus(t("Loading models...")); syncAgentCreateButton();
    let result;
    try { result = await window.YAAM?.listProviderModels?.(provider); }
    catch (_) { result = { ok: false, errorKey: "Could not load models." }; }
    if (!dialog.open || session !== agentCreateSession || request !== agentCreateCatalogRequest || provider !== agentCreateProvider.value) return;
    agentCreateLoading = false;
    if (!result?.ok) {
      setCreationStatus(t(result?.errorKey || "Could not load models.", result?.vars), true, true);
      syncAgentCreateButton(); return;
    }
    agentCreateCatalog = {
      models: Array.isArray(result.models) ? result.models.filter(item => item && typeof item.id === "string" && item.id.trim()) : [],
      efforts: Array.isArray(result.efforts) ? result.efforts : [],
      defaultModel: result.defaultModel, defaultEffort: result.defaultEffort,
    };
    for (const model of agentCreateCatalog.models) {
      const option = document.createElement("option"); option.value = model.id; option.textContent = model.label || model.id;
      agentCreateModel.append(option);
    }
    if (!agentCreateCatalog.models.length) {
      setCreationStatus(t("No models are available for this provider."), true, true);
      syncAgentCreateButton(); return;
    }
    const wanted = [preferredModel, agentCreateCatalog.defaultModel].find(value => agentCreateCatalog.models.some(item => item.id === value));
    agentCreateModel.value = wanted || agentCreateCatalog.models[0].id;
    agentCreateModel.disabled = false;
    fillCreationEfforts(preferredEffort);
  }

  function openAgentCreate() {
    invalidateAgentCreation();
    agentCreateSession++;
    agentCreateCatalogRequest++;
    agentCreatePosition = { x: spawnX, y: spawnY };
    agentCreateCatalog = { models: [], efforts: [] };
    agentCreateLoading = false;
    nameInput.value = "";
    creationPlaceholder(agentCreateProvider, "Select a provider");
    creationPlaceholder(agentCreateModel, "Select a model");
    creationPlaceholder(agentCreateEffort, "Select an effort");
    const providers = connectedProviders();
    for (const provider of providers) {
      const option = document.createElement("option"); option.value = provider; option.textContent = providerLabel(provider);
      agentCreateProvider.append(option);
    }
    agentCreateProvider.disabled = !providers.length;
    setCreationStatus(providers.length ? "" : t("No connected providers."), !providers.length);
    syncAgentCreateButton();
    if (!dialog.open) dialog.showModal();
    nameInput.focus();
    if (typeof applyI18n === "function") applyI18n();
  }

  async function confirmAgentCreate() {
    if (!dialog.open || agentCreateValidating || agentCreateLoading || !agentCreatePosition) return;
    const selected = agentCreationSelection();
    const error = agentNameError(selected.name);
    if (error) { setNameError(error); syncAgentCreateButton(); return; }
    syncAgentCreateButton();
    if (agentCreateConfirm.disabled) return;
    const session = agentCreateSession, version = agentCreateFormVersion;
    const position = { ...agentCreatePosition }, key = JSON.stringify(selected);
    const current = () => dialog.open && session === agentCreateSession && version === agentCreateFormVersion && key === JSON.stringify(agentCreationSelection());
    agentCreateValidating = true;
    setNameError(""); setCreationStatus(t("Validating agent...")); syncAgentCreateButton();
    let result;
    // Creation is a Python transaction: revalidate if another canvas operation
    // changed the available names while the request was in flight.
    for (let attempt = 0; attempt < 3; attempt++) {
      if (!current()) return;
      const workflow = collectWorkflow(), snapshot = JSON.stringify(workflow);
      try { result = await window.YAAM?.configureAgent?.(workflow, selected); }
      catch (_) { result = { ok: false, errors: [{ key: "Could not configure agent." }] }; }
      if (!current()) return;
      if (snapshot === JSON.stringify(collectWorkflow())) break;
      result = { ok: false, errors: [{ key: "Could not configure agent." }] };
    }
    if (!current()) return;
    agentCreateValidating = false; setCreationStatus();
    if (!result?.ok || !result.config) {
      const errors = result?.errors?.length ? result.errors : [{ key: "Could not configure agent." }];
      setNameError(errors.map(item => t(item.key, item.vars)).join("\n")); syncAgentCreateButton(); return;
    }
    const config = result.config;
    addAgent(config.name, position.x, position.y, true, DEFAULT_AGENT_ROLE,
      config.provider, config.model, config.effort, "llm", "", false, 0);
    dialog.close();
  }

  document.getElementById("add-llm-agent").addEventListener("click", (event) => {
    event.preventDefault(); hideMenus(); openAgentCreate();
  });

  agentCreateProvider.addEventListener("change", () => {
    invalidateAgentCreation();
    creationPlaceholder(agentCreateModel, "Select a model");
    creationPlaceholder(agentCreateEffort, "Select an effort");
    void loadCreationCatalog();
  });
  agentCreateModel.addEventListener("change", () => { invalidateAgentCreation(); fillCreationEfforts(); });
  agentCreateEffort.addEventListener("change", () => { invalidateAgentCreation(); syncAgentCreateButton(); });
  agentCreateRetry.addEventListener("click", () => { invalidateAgentCreation(); void loadCreationCatalog(); });
  dialog.addEventListener("close", () => {
    if (dialog.open) return; // A queued close event can belong to the previous opening.
    agentCreateSession++; agentCreateCatalogRequest++;
    agentCreateValidating = false; agentCreateLoading = false; agentCreatePosition = null;
  });
  dialog.addEventListener("cancel", () => { agentCreateSession++; agentCreateCatalogRequest++; });

  addShellBtn.addEventListener("click", (event) => {
    event.preventDefault();
    hideMenus();
    addAgent(
      nextShellName(),
      spawnX,
      spawnY,
      true,
      DEFAULT_AGENT_ROLE,
      "",
      "",
      "",
      "shell"
    );
  });

  addTextBtn.addEventListener("click", (event) => {
    event.preventDefault();
    hideMenus();
    addAgent(
      nextTextName(),
      spawnX,
      spawnY,
      true,
      DEFAULT_AGENT_ROLE,
      "",
      "",
      "",
      "text"
    );
  });

  addWriteBtn.addEventListener("click", (event) => {
    event.preventDefault();
    hideMenus();
    addAgent(
      nextWriteName(),
      spawnX,
      spawnY,
      true,
      DEFAULT_AGENT_ROLE,
      "",
      "",
      "",
      "write"
    );
  });

  addPrintBtn.addEventListener("click", (event) => {
    event.preventDefault();
    hideMenus();
    openPrintCreateDialog();
  });

  addOpenBtn.addEventListener("click", (event) => {
    event.preventDefault();
    hideMenus();
    addAgent(
      nextOpenName(),
      spawnX,
      spawnY,
      true,
      DEFAULT_AGENT_ROLE,
      "",
      "",
      "",
      "open"
    );
  });

  addEvaluateBtn.addEventListener("click", (event) => {
    event.preventDefault();
    hideMenus();
    addAgent(
      nextEvaluateName(),
      spawnX,
      spawnY,
      true,
      DEFAULT_AGENT_ROLE,
      "",
      "",
      "",
      "evaluate"
    );
  });

  addComputeBtn.addEventListener("click", event => {
    event.preventDefault(); hideMenus(); void openComputeCreateDialog();
  });

  addNumberBtn.addEventListener("click", (event) => {
    event.preventDefault();
    hideMenus();
    addAgent(
      nextNumberName(),
      spawnX,
      spawnY,
      true,
      DEFAULT_AGENT_ROLE,
      "",
      "",
      "",
      "number"
    );
  });

  addBooleanBtn.addEventListener("click", (event) => {
    event.preventDefault();
    hideMenus();
    addAgent(
      nextBooleanName(),
      spawnX,
      spawnY,
      true,
      DEFAULT_AGENT_ROLE,
      "",
      "",
      "",
      "boolean"
    );
  });

  addColorBtn.addEventListener("click", (event) => {
    event.preventDefault();
    hideMenus();
    addAgent(
      nextColorName(),
      spawnX,
      spawnY,
      true,
      DEFAULT_AGENT_ROLE,
      "",
      "",
      "",
      "color"
    );
  });

  function setWaysError(message) {
    if (!message) {
      waysError.textContent = "";
      waysError.classList.add("hidden");
      return;
    }
    waysError.textContent = message;
    waysError.classList.remove("hidden");
  }

  function openWaysDialog(kind) {
    pendingWaysKind = kind === "merge" ? "merge" : "parallel";
    const titleKey = pendingWaysKind === "merge" ? "Merge" : "Parallel";
    const title = document.getElementById("parallel-ways-title");
    if (title) {
      title.setAttribute("data-i18n", titleKey);
      title.textContent = t(titleKey);
    }
    waysInput.value = String(MIN_PARALLEL_WAYS);
    setWaysError("");
    waysDialog.showModal();
    waysInput.focus();
    waysInput.select();
    if (typeof applyI18n === "function") applyI18n();
  }

  addParallelBtn.addEventListener("click", (event) => {
    event.preventDefault();
    hideMenus();
    openWaysDialog("parallel");
  });

  addMergeBtn.addEventListener("click", (event) => {
    event.preventDefault();
    hideMenus();
    openWaysDialog("merge");
  });

  addIfBtn.addEventListener("click", (event) => {
    event.preventDefault();
    hideMenus();
    addAgent(
      nextIfName(),
      spawnX,
      spawnY,
      true,
      DEFAULT_AGENT_ROLE,
      "",
      "",
      "",
      "if"
    );
  });

  document.getElementById("parallel-ways-cancel").addEventListener("click", () => {
    waysDialog.close();
  });

  document.getElementById("parallel-ways-confirm").addEventListener("click", () => {
    const error = waysErrorMessage(waysInput.value);
    if (error) {
      setWaysError(error);
      waysInput.focus();
      return;
    }
    const ways = Number(String(waysInput.value).trim());
    const kind = pendingWaysKind === "merge" ? "merge" : "parallel";
    addAgent(
      kind === "merge" ? nextMergeName() : nextParallelName(),
      spawnX,
      spawnY,
      true,
      DEFAULT_AGENT_ROLE,
      "",
      "",
      "",
      kind,
      "",
      false,
      0,
      "",
      "",
      [],
      false,
      "",
      "",
      0,
      "",
      0,
      ways
    );
    waysDialog.close();
  });

  waysInput.addEventListener("input", () => {
    setWaysError("");
  });

  waysInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      document.getElementById("parallel-ways-confirm").click();
    }
  });

  addStartBtn.addEventListener("click", (event) => {
    event.preventDefault();
    hideMenus();
    if (hasStartPoint()) return;
    addStartPoint(spawnX, spawnY, true);
  });

  addStopBtn.addEventListener("click", (event) => {
    event.preventDefault();
    hideMenus();
    if (hasStopPoint()) return;
    addStopPoint(spawnX, spawnY, true);
  });

  let deletionPending = false;

  async function deleteWorkflowItems(nodes, edgeList = []) {
    if (deletionPending) return false;
    nodes = nodes.filter(node => world.contains(node));
    edgeList = edgeList.filter(edge => edges.includes(edge));
    if (!nodes.length && !edgeList.length) return false;
    deletionPending = true;
    try {
      const ok = await window.YAAM?.confirm?.("Delete", deleteConfirmMessage(nodes, edgeList));
      if (!ok) return false;
      // Remove the original selection only, even if it changed while awaiting
      // confirmation. A replaced node with the same name is a different item.
      const liveNodes = nodes.filter(node => world.contains(node));
      const liveEdges = edgeList.filter(edge => edges.includes(edge));
      if (!liveNodes.length && !liveEdges.length) return false;
      if (liveNodes.length) removeAgentNodes(liveNodes);
      if (liveEdges.length) {
        const gone = new Set(liveEdges);
        edges = edges.filter(edge => !gone.has(edge));
        for (const edge of gone) selectedEdges.delete(edge);
        renderEdges();
        setDirty(true);
      }
      return true;
    } finally {
      deletionPending = false;
    }
  }

  deleteEdgeBtn.addEventListener("click", (event) => {
    event.preventDefault();
    hideMenus();
    const edge = contextEdge;
    contextEdge = null;
    if (edge) void deleteWorkflowItems([], [edge]);
  });

  deleteSelectionBtn.addEventListener("click", (event) => {
    event.preventDefault();
    hideMenus();
    void deleteWorkflowItems(selectedAgents(), [...selectedEdges]);
  });

  document.getElementById("delete-llm-agent").addEventListener("click", (event) => {
    event.preventDefault();
    hideMenus();
    const node = selectedAgent();
    if (node) void deleteWorkflowItems([node]);
  });

  let executionLive = "";
  let executionFollow = true;
  let executionFrame = 0;
  let stopEngineChunks = null;

  function executionNearBottom() {
    return (
      executionOutput.scrollHeight -
        executionOutput.scrollTop -
        executionOutput.clientHeight <
      48
    );
  }

  window.YAAMKbPicker = {
    open(selected, onConfirm, options) {
      return openKbPicker(selected, onConfirm, options);
    },
  };

  function renderExecutionOutput(output) {
    const nearBottom = executionNearBottom();
    const disclosures = "details.execution-fold, details.markdown-details";
    const openStates = [...executionOutput.querySelectorAll(disclosures)].map(
      (el) => el.open
    );
    executionOutput.innerHTML = window.YAAMLlmOutput.formatHtml(output);
    executionOutput.querySelectorAll(disclosures).forEach((el, index) => {
      if (openStates[index] !== undefined) el.open = openStates[index];
    });
    if (executionFollow || nearBottom) {
      executionOutput.scrollTop = executionOutput.scrollHeight;
    }
  }

  function scheduleExecutionRender() {
    if (executionFrame) return;
    executionFrame = requestAnimationFrame(() => {
      executionFrame = 0;
      renderExecutionOutput(executionLive);
    });
  }

  const executionShell = document.getElementById("execution-shell");
  const executionStdoutEl = document.getElementById("execution-stdout");
  const executionStderrEl = document.getElementById("execution-stderr");
  const executionCodeEl = document.getElementById("execution-code");
  let executionKind = "llm";
  let executionStdout = "";
  let executionStderr = "";
  let executionCode = null;

  function renderShellOutput() {
    if (executionStdoutEl) executionStdoutEl.textContent = executionStdout;
    if (executionStderrEl) executionStderrEl.textContent = executionStderr;
    if (executionCodeEl) {
      executionCodeEl.textContent =
        typeof executionCode === "number" && Number.isFinite(executionCode)
          ? String(executionCode)
          : "";
    }
  }

  function showExecutionDialog(status, output, running, options = {}) {
    executionStatus.textContent = status;
    const kind = options.kind || executionKind || "llm";
    executionKind = kind;
    if (kind === "shell") {
      executionOutput.classList.add("hidden");
      executionShell?.classList.remove("hidden");
      if (options.stdout !== undefined) executionStdout = options.stdout;
      if (options.stderr !== undefined) executionStderr = options.stderr;
      if (Object.hasOwn(options, "code")) executionCode = options.code;
      renderShellOutput();
    } else {
      executionShell?.classList.add("hidden");
      executionOutput.classList.remove("hidden");
      if (output !== null && output !== undefined) {
        executionLive = output;
        renderExecutionOutput(output);
      }
    }
    executionClose.disabled = false;
    if (typeof applyI18n === "function") applyI18n();
    if (!executionDialog.open) executionDialog.showModal();
  }

  function stopExecutionStream() {
    if (typeof stopEngineChunks === "function") stopEngineChunks();
    stopEngineChunks = null;
    if (executionFrame) {
      cancelAnimationFrame(executionFrame);
      executionFrame = 0;
    }
  }

  let executionToken = 0;

  function closeExecutionDialog() {
    if (executionDialog.open) executionDialog.close();
  }

  function outgoingTargets(name) {
    return edges
      .filter((item) => item.fromName === name)
      .sort((a, b) => String(a.fromPin).localeCompare(String(b.fromPin)))
      .map((item) => item.toName)
      .filter(Boolean);
  }

  function setRunIdError(message) {
    if (!message) {
      runIdError.textContent = "";
      runIdError.classList.add("hidden");
      return;
    }
    runIdError.textContent = message;
    runIdError.classList.remove("hidden");
  }

  function runIdErrorMessage(id) {
    if (!NAME_PATTERN.test(id)) {
      return t("The name can only contain letters and numbers (max 50 characters).");
    }
    return "";
  }

  function setRunStartError(message) {
    if (!message) {
      runStartError.textContent = "";
      runStartError.classList.add("hidden");
      return;
    }
    runStartError.textContent = message;
    runStartError.classList.remove("hidden");
  }

  // An empty field keeps the immediate start. Otherwise the local date and
  // time (seconds included) is checked against the system clock here for
  // instant feedback; the Python engine repeats the check and owns the wait.
  function runStartValue() {
    const raw = runStartInput.value.trim();
    if (!raw) return { ok: true, startAt: "" };
    const date = window.YAAMChatSchedule?.fromLocalValue?.(raw);
    if (!date) return { ok: false, error: t("Choose a valid start time.") };
    if (date.getTime() <= Date.now()) {
      return { ok: false, error: t("The start time must be in the future.") };
    }
    return { ok: true, startAt: date.toISOString().replace(/\.\d{3}Z$/, "Z") };
  }

  function formatRunStartAt(value) {
    const date = new Date(value || "");
    if (Number.isNaN(date.getTime())) return "\u2014";
    const language = window.YAAM?.getI18nSync?.()?.language || undefined;
    try {
      return date.toLocaleString(language, { dateStyle: "medium", timeStyle: "medium" });
    } catch {
      return date.toLocaleString();
    }
  }

  function clearRunLights() {
    world.querySelectorAll(".workflow-run-lights").forEach((el) => el.remove());
  }

  function applyRunLights(runs) {
    clearRunLights();
    const byNode = new Map();
    for (const run of runs || []) {
      if (run.status !== "running" && run.status !== "scheduled") continue;
      // A run waiting for its start time has no active module: its light sits on Start.
      const names =
        run.status === "scheduled"
          ? [START_NODE_NAME]
          : Array.isArray(run.nodes) && run.nodes.length
            ? run.nodes
            : run.node
              ? [run.node]
              : [];
      for (const name of names) {
        const node = findNodeByName(name);
        if (!node) continue;
        if (!byNode.has(node)) byNode.set(node, []);
        byNode.get(node).push(run);
      }
    }
    for (const [node, list] of byNode) {
      list.sort(
        (a, b) => (Number(a.node_since) || 0) - (Number(b.node_since) || 0)
      );
      const host = document.createElement("div");
      host.className = "workflow-run-lights";
      if (list.length > 5) {
        const badge = document.createElement("span");
        badge.className = "workflow-run-count";
        badge.textContent = String(list.length);
        badge.title = list.map((run) => run.id).filter(Boolean).join(", ");
        host.append(badge);
      } else {
        for (const run of list) {
          const light = document.createElement("span");
          light.className = "workflow-run-light";
          light.style.background = run.color || "#22c55e";
          light.title =
            run.status === "scheduled"
              ? `${run.id || ""} \u00b7 ${formatRunStartAt(run.start_at)}`
              : run.id || "";
          host.append(light);
        }
      }
      node.append(host);
    }
  }

  function applyRunRoles(runs) {
    let changed = false;
    const normalizedRef = value => typeof value === "string" ? value.trim().toLowerCase() : "";
    for (const node of world.querySelectorAll('.workflow-node[data-type="llm"][data-role="Dynamic"]')) {
      const config = savedRoleConfig(node);
      let resolved = null, resolvedAt = 0, waitingAt = 0;
      for (const run of runs || []) {
        if (run.status !== "running") continue;
        const entry = run.agents?.[node.dataset.name];
        const stamp = Number(entry?.roleResolvedAt) || 0;
        const matches = entry?.roleConfig?.role === config.role &&
          normalizedRef(entry.roleConfig.roleValue) === normalizedRef(config.roleValue) &&
          normalizedRef(entry.roleConfig.roleColor) === normalizedRef(config.roleColor);
        if (matches && stamp > resolvedAt && typeof entry.roleValue === "string" && entry.roleValue && roleColorAllowed(entry.roleColor)) {
          resolved = entry; resolvedAt = stamp;
        }
        const active = Array.isArray(run.nodes) && run.nodes.length ? run.nodes : [run.node];
        if (active.includes(node.dataset.name) && !stamp) {
          waitingAt = Math.max(waitingAt, (Number(run.node_since) || 0) * 1000);
        }
      }
      const before = node.querySelector(".agent-name")?.textContent + node.style.getPropertyValue("--agent-role-color");
      applyAgentRoleAppearance(node, waitingAt > resolvedAt ? null : resolved);
      const after = node.querySelector(".agent-name")?.textContent + node.style.getPropertyValue("--agent-role-color");
      changed ||= before !== after;
    }
    if (changed) renderEdges();
  }

  async function pollWorkflowRuns() {
    const result = await window.YAAM?.listRuns?.();
    if (!result?.ok) return;
    const runs = result.runs || [];
    applyRunLights(runs);
    applyRunRoles(runs);
    if (runsDialog?.open) renderRunsList(runs);
  }

  function startRunPolling() {
    if (!runPollTimer) {
      runPollTimer = setInterval(pollWorkflowRuns, 700);
    }
    pollWorkflowRuns();
  }

  function workflowRunPath() {
    if (!hasStartPoint()) {
      return { ok: false, errorKey: "Add a start point first." };
    }
    if (!hasStopPoint()) {
      return { ok: false, errorKey: "Add a stop point first." };
    }
    if (!pinHasOutgoing(START_NODE_NAME)) {
      return { ok: false, errorKey: "Start must have an outgoing connection." };
    }
    if (!pinHasIncoming(STOP_NODE_NAME)) {
      return { ok: false, errorKey: "Stop must have an incoming connection." };
    }
    const missingProvider = [...world.querySelectorAll(".workflow-node")]
      .filter(
        (node) =>
          moduleTypeOf(node) === "llm" && !(node.dataset.provider || "").trim()
      )
      .map((node) => node.dataset.name)
      .filter(Boolean);
    if (missingProvider.length) {
      return {
        ok: false,
        errorKey: "Agent {name} has no provider assigned.",
        vars: { name: missingProvider.join(", ") },
      };
    }
    const nodes = [];
    const visited = new Set();
    const queue = [START_NODE_NAME];
    let reachedStop = false;
    while (queue.length) {
      const name = queue.shift();
      if (visited.has(name)) continue;
      visited.add(name);
      if (name === STOP_NODE_NAME) {
        reachedStop = true;
        continue;
      }
      const nexts = outgoingTargets(name);
      if (name !== START_NODE_NAME) {
        const node = findNodeByName(name);
        if (!node) {
          return { ok: false, errorKey: "The workflow does not reach stop." };
        }
        if (node.dataset.type === "parallel" && nexts.length < 2) {
          return {
            ok: false,
            errorKey: "Parallel {name} needs at least two outgoing connections.",
            vars: { name },
          };
        }
        if (node.dataset.type === "merge") {
          const incoming = edges.filter((edge) => edge.toName === name).length;
          if (incoming < 2) {
            return {
              ok: false,
              errorKey: "Merge {name} needs at least two incoming connections.",
              vars: { name },
            };
          }
        }
        if (node.dataset.type === "if") {
          const pins = new Set(
            edges.filter((edge) => edge.fromName === name).map((edge) => edge.fromPin)
          );
          if (!pins.has("true") || !pins.has("false")) {
            return {
              ok: false,
              errorKey: "If {name} needs outgoing connections on both IF (true) and ELSE (false).",
              vars: { name },
            };
          }
        }
        if (
          node.dataset.type === "llm" ||
          node.dataset.type === "shell" ||
          node.dataset.type === "text" ||
          node.dataset.type === "write" ||
          node.dataset.type === "print" ||
          node.dataset.type === "open" ||
          node.dataset.type === "evaluate" ||
          node.dataset.type === "number" ||
          node.dataset.type === "boolean" ||
          node.dataset.type === "color" ||
          node.dataset.type === "compute" ||
          node.dataset.type === "parallel" ||
          node.dataset.type === "merge" ||
          node.dataset.type === "if"
        ) {
          nodes.push(node);
        }
      }
      for (const next of nexts) {
        if (next === STOP_NODE_NAME) {
          reachedStop = true;
          continue;
        }
        if (!visited.has(next) && !queue.includes(next)) queue.push(next);
      }
    }
    if (!reachedStop) {
      return { ok: false, errorKey: "The workflow does not reach stop." };
    }
    return { ok: true, nodes };
  }

  function unreachableModules() {
    return [...world.querySelectorAll(".workflow-node")].filter((node) => {
      const type = node.dataset.type;
      if (type === "start" || type === "stop") return false;
      const name = node.dataset.name;
      return Boolean(name) && !pinHasIncoming(name);
    });
  }

  function randomRunLabelColor() {
    const h = Math.random();
    const s = 0.58 + Math.random() * 0.32;
    const l = 0.44 + Math.random() * 0.14;
    const hue2rgb = (p, q, t) => {
      if (t < 0) t += 1;
      if (t > 1) t -= 1;
      if (t < 1 / 6) return p + (q - p) * 6 * t;
      if (t < 1 / 2) return q;
      if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
      return p;
    };
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    const p = 2 * l - q;
    const channel = (t) =>
      Math.round(hue2rgb(p, q, t) * 255).toString(16).padStart(2, "0");
    return `#${channel(h + 1 / 3)}${channel(h)}${channel(h - 1 / 3)}`;
  }

  async function openRunDialog() {
    const walk = workflowRunPath();
    if (!walk.ok) {
      window.YAAM?.showError?.("Run workflow", walk.errorKey, walk.vars);
      return;
    }
    const unreachable = unreachableModules();
    if (unreachable.length) {
      await window.YAAM?.showWarning?.(
        "Run workflow",
        "These modules have no incoming connection and will not run: {names}",
        { names: unreachable.map((node) => node.dataset.name).join(", ") }
      );
    }
    const saveOk = await window.YAAM?.confirm?.(
      "Save Project",
      "The project must be saved before running. Save now?",
      true
    );
    if (!saveOk) return;
    if (settingsNode && !agentSettings.classList.contains("hidden")) {
      if (!(await saveAgentSettings())) return;
    }
    if (shellSettingsNode && !shellSettings.classList.contains("hidden")) {
      if (!(await saveShellSettings())) return;
    }
    if (textSettingsNode && !textSettings.classList.contains("hidden")) {
      if (!(await saveTextSettings())) return;
    }
    if (writeSettingsNode && !writeSettings.classList.contains("hidden")) {
      if (!(await saveWriteSettings())) return;
    }
    if (printSettingsNode && !printSettings.classList.contains("hidden")) {
      if (!(await savePrintSettings())) return;
    }
    if (computeSettingsNode && !computeSettings.classList.contains("hidden")) {
      if (!(await saveComputeSettings())) return;
    }
    if (openSettingsNode && !openSettings.classList.contains("hidden")) {
      if (!(await saveOpenSettings())) return;
    }
    if (evaluateSettingsNode && !evaluateSettings.classList.contains("hidden")) {
      if (!(await saveEvaluateSettings())) return;
    }
    if (numberSettingsNode && !numberSettings.classList.contains("hidden")) {
      if (!(await saveNumberSettings())) return;
    }
    if (booleanSettingsNode && !booleanSettings.classList.contains("hidden")) {
      if (!(await saveBooleanSettings())) return;
    }
    if (colorSettingsNode && !colorSettings.classList.contains("hidden")) {
      if (!(await saveColorSettings())) return;
    }
    if (parallelSettingsNode && !parallelSettings.classList.contains("hidden")) {
      if (!saveParallelSettings()) return;
    }
    if (ifSettingsNode && !ifSettings.classList.contains("hidden")) {
      if (!(await saveIfSettings())) return;
    }
    const saved = await saveProject();
    if (!saved) {
      await window.YAAM?.showError?.(
        "Run workflow",
        "Could not save the project."
      );
      return;
    }
    setRunIdError("");
    setRunStartError("");
    runIdInput.value = String(Date.now());
    runColorInput.value = randomRunLabelColor();
    runStartInput.value = "";
    runStartInput.min =
      window.YAAMChatSchedule?.toLocalValue?.(new Date(), { seconds: true }) || "";
    runDialog.showModal();
    runIdInput.focus();
    runIdInput.select();
  }

  async function confirmRunDialog() {
    const id = runIdInput.value.trim();
    const error = runIdErrorMessage(id);
    if (error) {
      setRunIdError(error);
      runIdInput.focus();
      return;
    }
    const listed = await window.YAAM?.listRuns?.();
    const taken = (listed?.runs || []).some(
      (run) => String(run.id || "").toLowerCase() === id.toLowerCase()
    );
    if (taken) {
      setRunIdError(t("This ID is already in use."));
      runIdInput.focus();
      return;
    }
    const start = runStartValue();
    if (!start.ok) {
      setRunStartError(start.error);
      runStartInput.focus();
      return;
    }
    let color = runColorInput.value;
    if (!/^#[0-9A-Fa-f]{6}$/.test(color)) color = randomRunLabelColor();
    if (settingsNode && !agentSettings.classList.contains("hidden")) {
      if (!(await saveAgentSettings())) return;
    }
    if (shellSettingsNode && !shellSettings.classList.contains("hidden")) {
      if (!(await saveShellSettings())) return;
    }
    if (textSettingsNode && !textSettings.classList.contains("hidden")) {
      if (!(await saveTextSettings())) return;
    }
    if (writeSettingsNode && !writeSettings.classList.contains("hidden")) {
      if (!(await saveWriteSettings())) return;
    }
    if (printSettingsNode && !printSettings.classList.contains("hidden")) {
      if (!(await savePrintSettings())) return;
    }
    if (computeSettingsNode && !computeSettings.classList.contains("hidden")) {
      if (!(await saveComputeSettings())) return;
    }
    if (openSettingsNode && !openSettings.classList.contains("hidden")) {
      if (!(await saveOpenSettings())) return;
    }
    if (evaluateSettingsNode && !evaluateSettings.classList.contains("hidden")) {
      if (!(await saveEvaluateSettings())) return;
    }
    if (numberSettingsNode && !numberSettings.classList.contains("hidden")) {
      if (!(await saveNumberSettings())) return;
    }
    if (booleanSettingsNode && !booleanSettings.classList.contains("hidden")) {
      if (!(await saveBooleanSettings())) return;
    }
    if (colorSettingsNode && !colorSettings.classList.contains("hidden")) {
      if (!(await saveColorSettings())) return;
    }
    if (parallelSettingsNode && !parallelSettings.classList.contains("hidden")) {
      if (!saveParallelSettings()) return;
    }
    if (ifSettingsNode && !ifSettings.classList.contains("hidden")) {
      if (!(await saveIfSettings())) return;
    }
    const walk = workflowRunPath();
    if (!walk.ok) {
      await window.YAAM?.showError?.("Run workflow", walk.errorKey, walk.vars);
      return;
    }
    runDialog.close();
    const started = await window.YAAM?.runWorkflow?.(id, color, start.startAt || undefined);
    if (!started?.ok) {
      await window.YAAM?.showError?.(
        "Run workflow",
        started?.errorKey || "Could not start the execution engine."
      );
      return;
    }
    startRunPolling();
  }

  function runWorkflow() {
    openRunDialog();
  }

  async function testExecuteAgent(node) {
    if (
      !node ||
      node.dataset.type === "start" ||
      node.dataset.type === "stop" ||
      node.dataset.type === "text" ||
      node.dataset.type === "number" ||
      node.dataset.type === "boolean" ||
      node.dataset.type === "color" ||
      node.dataset.type === "compute" ||
      node.dataset.type === "parallel" ||
      node.dataset.type === "merge" ||
      node.dataset.type === "print"
    ) {
      return;
    }
    const isShell = node.dataset.type === "shell";
    const isWrite = node.dataset.type === "write";
    const isOpen = node.dataset.type === "open";
    const isEvaluate = node.dataset.type === "evaluate";
    if (isShell) {
      if (shellSettingsNode === node && !shellSettings.classList.contains("hidden")) {
        if (!(await saveShellSettings())) return;
      }
    } else if (isWrite) {
      if (writeSettingsNode === node && !writeSettings.classList.contains("hidden")) {
        if (!(await saveWriteSettings())) return;
      }
    } else if (isOpen) {
      if (openSettingsNode === node && !openSettings.classList.contains("hidden")) {
        if (!(await saveOpenSettings())) return;
      }
    } else if (isEvaluate) {
      if (
        evaluateSettingsNode === node &&
        !evaluateSettings.classList.contains("hidden")
      ) {
        if (!(await saveEvaluateSettings())) return;
      }
    } else if (settingsNode === node && !agentSettings.classList.contains("hidden")) {
      if (!(await saveAgentSettings())) return;
    }
    if (moduleTypeOf(node) !== "llm" && nodeHasOutputRefs(node)) {
      await window.YAAM?.showWarning?.(
        "Test Execution",
        "Output references are not expanded during Test Execution. They are only filled when you run the full workflow."
      );
    }
    const token = ++executionToken;
    stopExecutionStream();
    executionKind = isShell ? "shell" : "llm";
    executionLive = "";
    executionStdout = "";
    executionStderr = "";
    executionCode = null;
    executionFollow = true;
    showExecutionDialog(t("Running..."), "", true, {
      kind: executionKind,
      stdout: "",
      stderr: "",
      code: null,
    });
    if (typeof window.YAAM?.onEngineChunk === "function") {
      stopEngineChunks = window.YAAM.onEngineChunk((chunk) => {
        if (token !== executionToken || !chunk?.text) return;
        if (isShell) {
          if (chunk.stream === "stdout") executionStdout += chunk.text;
          else if (chunk.stream === "stderr") executionStderr += chunk.text;
          renderShellOutput();
          return;
        }
        if (chunk.stream === "stdout") {
          executionLive += chunk.text;
          scheduleExecutionRender();
        }
      });
    }
    try {
      const saved = await saveProject();
      if (token !== executionToken) return;
      if (!saved) {
        showExecutionDialog(t("Could not save the project."), "", false);
        return;
      }
      if (isShell && !(node.dataset.command || "").trim()) {
        showExecutionDialog(t("No command configured."), null, false, {
          kind: "shell",
          stdout: "",
          stderr: t("No command configured."),
          code: null,
        });
        return;
      }
      if (isWrite && !(node.dataset.path || "").trim()) {
        showExecutionDialog(t("No path configured."), "", false);
        return;
      }
      if (isWrite && !(node.dataset.source || "").trim()) {
        showExecutionDialog(t("No output selected."), "", false);
        return;
      }
      if (isOpen && !(node.dataset.path || "").trim()) {
        showExecutionDialog(t("No path configured."), "", false);
        return;
      }
      const storedTimeout = node.dataset.timeout;
      const timeoutOverride = /^\d+$/.test(String(storedTimeout || "").trim())
        ? parseTimeout(storedTimeout)
        : undefined;
      const result = await window.YAAM?.runNode?.(
        node.dataset.name,
        timeoutOverride
      );
      if (token !== executionToken) return;
      if (!result || result.cancelled) return;
      if (result.spawnError) {
        const message = result.errorKey
          ? t(result.errorKey)
          : t("Could not start the execution engine.");
        const detail = [message, t(result.detail || "")].filter(Boolean).join("\n\n");
        showExecutionDialog(
          t("Could not start the execution engine."),
          detail,
          false,
          isShell
            ? { kind: "shell", stdout: "", stderr: detail, code: null }
            : { kind: "llm" }
        );
        return;
      }
      const timedOut = /Execution timed out/i.test(
        [result.stdout, result.stderr].filter(Boolean).join("\n")
      );
      const refBlock =
        "Test Execution cannot use output references. Use only static values, or run the complete workflow.";
      const stderrText = String(result.stderr || "").replace(/^YAAM-engine:\s*/gm, "").trim();
      if (!result.ok && stderrText.includes(refBlock)) {
        showExecutionDialog(t("Execution failed."), t(refBlock), false, { kind: "llm" });
        return;
      }
      const status = timedOut
        ? t("Execution timed out.")
        : result.ok
          ? t("Test Execution")
          : t("Execution failed.");
      if (isShell) {
        showExecutionDialog(status, null, false, {
          kind: "shell",
          stdout: executionStdout || result.stdout || "",
          stderr: executionStderr || result.stderr || "",
          code: Number.isFinite(result.code) ? result.code : null,
        });
        return;
      }
      const streamed = executionLive.trim();
      let output = streamed || (result.stdout || "").trim();
      if (!result.ok && result.stderr) {
        const err = t(result.stderr.trim());
        if (err && !output.includes(err)) {
          output = [output, err].filter(Boolean).join("\n\n");
        }
      }
      showExecutionDialog(status, output, false, { kind: "llm" });
    } finally {
      if (token === executionToken) stopExecutionStream();
    }
  }

  agentTestExecution.addEventListener("click", (event) => {
    event.preventDefault();
    hideMenus();
    const node = selectedAgent();
    testExecuteAgent(node);
  });

  executionClose.addEventListener("click", (event) => {
    event.preventDefault();
    closeExecutionDialog();
  });
  executionDialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    closeExecutionDialog();
  });
  executionDialog.addEventListener("close", () => {
    executionToken += 1;
    window.YAAM?.abortRun?.();
    stopExecutionStream();
  });
  executionOutput.addEventListener("click", (event) => {
    if (event.target.closest("a")) event.preventDefault();
  });
  executionOutput.addEventListener("scroll", () => {
    executionFollow = executionNearBottom();
  });

  agentSettingsOpen.addEventListener("click", (event) => {
    event.preventDefault();
    hideMenus();
    const node = selectedAgent();
    if (
      !node ||
      node.dataset.type === "start" ||
      node.dataset.type === "stop"
    ) {
      return;
    }
    openSettingsFor(node);
  });

  bindDividerResize(agentSettingsDivider, agentSettings, {
    side: "right",
    minWidth: SETTINGS_MIN_PX,
    widthVar: "--settings-sidebar-width",
    onToggle: () => closeAgentSettings(),
  });

  bindDividerResize(shellSettingsDivider, shellSettings, {
    side: "right",
    minWidth: SETTINGS_MIN_PX,
    widthVar: "--settings-sidebar-width",
    onToggle: () => closeShellSettings(),
  });

  bindDividerResize(textSettingsDivider, textSettings, {
    side: "right",
    minWidth: SETTINGS_MIN_PX,
    widthVar: "--settings-sidebar-width",
    onToggle: () => closeTextSettings(),
  });

  bindDividerResize(writeSettingsDivider, writeSettings, {
    side: "right",
    minWidth: SETTINGS_MIN_PX,
    widthVar: "--settings-sidebar-width",
    onToggle: () => closeWriteSettings(),
  });

  bindDividerResize(printSettingsDivider, printSettings, {
    side: "right",
    minWidth: SETTINGS_MIN_PX,
    widthVar: "--settings-sidebar-width",
    onToggle: () => closePrintSettings(),
  });

  bindDividerResize(computeSettingsDivider, computeSettings, {
    side: "right",
    minWidth: SETTINGS_MIN_PX,
    widthVar: "--settings-sidebar-width",
    onToggle: () => closeComputeSettings(),
  });

  bindDividerResize(openSettingsDivider, openSettings, {
    side: "right",
    minWidth: SETTINGS_MIN_PX,
    widthVar: "--settings-sidebar-width",
    onToggle: () => closeOpenSettings(),
  });

  bindDividerResize(evaluateSettingsDivider, evaluateSettings, {
    side: "right",
    minWidth: SETTINGS_MIN_PX,
    widthVar: "--settings-sidebar-width",
    onToggle: () => closeEvaluateSettings(),
  });

  bindDividerResize(numberSettingsDivider, numberSettings, {
    side: "right",
    minWidth: SETTINGS_MIN_PX,
    widthVar: "--settings-sidebar-width",
    onToggle: () => closeNumberSettings(),
  });

  bindDividerResize(booleanSettingsDivider, booleanSettings, {
    side: "right",
    minWidth: SETTINGS_MIN_PX,
    widthVar: "--settings-sidebar-width",
    onToggle: () => closeBooleanSettings(),
  });

  bindDividerResize(colorSettingsDivider, colorSettings, {
    side: "right",
    minWidth: SETTINGS_MIN_PX,
    widthVar: "--settings-sidebar-width",
    onToggle: () => closeColorSettings(),
  });

  bindDividerResize(parallelSettingsDivider, parallelSettings, {
    side: "right",
    minWidth: SETTINGS_MIN_PX,
    widthVar: "--settings-sidebar-width",
    onToggle: () => closeParallelSettings(),
  });

  bindDividerResize(ifSettingsDivider, ifSettings, {
    side: "right",
    minWidth: SETTINGS_MIN_PX,
    widthVar: "--settings-sidebar-width",
    onToggle: () => closeIfSettings(),
  });

  bindDividerResize(kbEditorDivider, kbEditor, {
    side: "right",
    minWidth: SETTINGS_MIN_PX,
    widthVar: "--settings-sidebar-width",
    onToggle: () => closeKbEditor(),
  });

  bindDividerResize(
    document.getElementById("chat-history-divider"),
    document.getElementById("chat-history"),
    {
      side: "right",
      minWidth: SIDEBAR_MIN_PX,
      collapsedWidth: SIDEBAR_COLLAPSED_PX,
      widthVar: "--chat-history-width",
    }
  );

  bindDividerResize(
    document.getElementById("code-explorer-divider"),
    document.getElementById("code-explorer"),
    {
      side: "right",
      minWidth: SIDEBAR_MIN_PX,
      collapsedWidth: SIDEBAR_COLLAPSED_PX,
      widthVar: "--code-explorer-width",
    }
  );

  document.getElementById("kb-editor-close")?.addEventListener("click", () => {
    closeKbEditor();
  });
  kbEditorSave?.addEventListener("click", () => {
    saveKbEditor();
  });
  kbEditorModePreview?.addEventListener("click", () => { ++kbEditorRequest; setKbEditorMode("preview"); });
  kbEditorModeEdit?.addEventListener("click", () => { ++kbEditorRequest; setKbEditorMode("edit"); });

  document.getElementById("agent-settings-close")?.addEventListener("click", () => {
    closeAgentSettings();
  });

  document.getElementById("shell-settings-close")?.addEventListener("click", () => {
    closeShellSettings();
  });

  document.getElementById("text-settings-close")?.addEventListener("click", () => {
    closeTextSettings();
  });

  document.getElementById("write-settings-close")?.addEventListener("click", () => {
    closeWriteSettings();
  });
  document.getElementById("print-settings-close")?.addEventListener("click", () => {
    closePrintSettings();
    closeComputeSettings();
  });

  document.getElementById("open-settings-close")?.addEventListener("click", () => {
    closeOpenSettings();
  });

  document.getElementById("evaluate-settings-close")?.addEventListener("click", () => {
    closeEvaluateSettings();
  });

  document.getElementById("number-settings-close")?.addEventListener("click", () => {
    closeNumberSettings();
  });

  document.getElementById("boolean-settings-close")?.addEventListener("click", () => {
    closeBooleanSettings();
  });

  document.getElementById("color-settings-close")?.addEventListener("click", () => {
    closeColorSettings();
  });

  document.getElementById("if-settings-close")?.addEventListener("click", () => {
    closeIfSettings();
  });

  document.getElementById("parallel-settings-close")?.addEventListener("click", () => {
    closeParallelSettings();
  });

  function saveShellSettings() {
    if (!shellSettingsNode || !world.contains(shellSettingsNode)) {
      closeShellSettings();
      return Promise.resolve(false);
    }
    const node = shellSettingsNode;
    const command = referenceDraft(shellCommand) || "";
    const timeout = timeoutFlagValue(referenceDraft(shellTimeout));
    const kind = referenceDraft(shellKind) || "";
    return (async () => {
      if (typeof window.YAAM?.configureShell === "function") {
        const result = await configureShell({ shell: kind, command, timeout }, node.dataset.name);
        if (!world.contains(node)) return false;
        if (!result?.ok || !result.config || !result.config.command) {
          setNameError(shellError(result), shellSettingsError);
          return false;
        }
        let changed = false;
        if ((node.dataset.command || "") !== result.config.command) {
          node.dataset.command = result.config.command;
          changed = true;
        }
        const nextTimeout = timeoutFlagValue(result.config.timeout ?? timeout);
        if (timeoutFlagValue(node.dataset.timeout) !== nextTimeout) {
          node.dataset.timeout = nextTimeout;
          changed = true;
        }
        const nextShell = result.config.shell ?? kind;
        if ((node.dataset.shell || "") !== nextShell) {
          if (nextShell) node.dataset.shell = nextShell;
          else delete node.dataset.shell;
          changed = true;
        }
        if (changed) setDirty(true);
        setNameError("", shellSettingsError);
        return true;
      }
      if (!TEXT_OUT_REF.test(command.trim())) {
        setNameError(t("Select a Text output for the command."), shellSettingsError);
        return false;
      }
      return saveTemplateFieldSettings(node, shellSettingsError, { command, ...(TEXT_OUT_REF.test(kind.trim()) ? { shell: kind } : {}) }, (applied) => {
        let changed = false;
        if ((node.dataset.command || "") !== applied.command) {
          node.dataset.command = applied.command;
          changed = true;
        }
        if (timeoutFlagValue(node.dataset.timeout) !== timeout) {
          node.dataset.timeout = timeout;
          changed = true;
        }
        if (applied.shell != null && (node.dataset.shell || "") !== applied.shell) {
          if (applied.shell) node.dataset.shell = applied.shell;
          else delete node.dataset.shell;
          changed = true;
        } else if (!TEXT_OUT_REF.test(kind.trim()) && (node.dataset.shell || "") !== kind) {
          if (kind) node.dataset.shell = kind;
          else delete node.dataset.shell;
          changed = true;
        }
        if (changed) setDirty(true);
      });
    })();
  }

  function saveTextSettings() {
    if (!textSettingsNode || !world.contains(textSettingsNode)) {
      closeTextSettings();
      return Promise.resolve(false);
    }
    const node = textSettingsNode;
    const text = textField.value;
    return saveTemplateFieldSettings(node, textSettingsError, { text }, (fields) => {
      if ((node.dataset.text || "") !== fields.text) {
        node.dataset.text = fields.text;
        setDirty(true);
      }
    });
  }

  function openParallelSettings(node) {
    closeAgentSettings();
    closeShellSettings();
    closeTextSettings();
    closeWriteSettings();
    closePrintSettings();
    closeComputeSettings();
    closeOpenSettings();
    closeEvaluateSettings();
    closeNumberSettings();
    closeBooleanSettings();
    closeColorSettings();
    closeIfSettings();
    parallelSettingsNode = node;
    const icon = document.getElementById("parallel-settings-icon");
    if (icon) {
      icon.className =
        node.dataset.type === "merge" ? "agent-merge-icon" : "agent-parallel-icon";
    }
    parallelWaysField.value = String(parseWays(node.dataset.ways));
    setNameError("", parallelSettingsError);
    parallelSettings.classList.remove("hidden");
    parallelSettings.classList.add("flex");
    parallelSettingsDivider.classList.remove("hidden");
    parallelWaysField.focus();
    parallelWaysField.select();
  }

  function saveParallelSettings() {
    if (!parallelSettingsNode || !world.contains(parallelSettingsNode)) {
      closeParallelSettings();
      return false;
    }
    const error = waysErrorMessage(parallelWaysField.value);
    if (error) {
      setNameError(error, parallelSettingsError);
      return false;
    }
    const ways = Number(String(parallelWaysField.value).trim());
    const previous = parseWays(parallelSettingsNode.dataset.ways);
    if (ways !== previous) {
      setGateWays(parallelSettingsNode, ways);
      setDirty(true);
    }
    setNameError("", parallelSettingsError);
    return true;
  }

  function ifError(result) {
    return (result?.errors?.length ? result.errors : [{ key: "Could not configure If." }])
      .map((error) => t(error.key, error.vars)).join("\n");
  }

  async function configureIf(config, nodeName) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const workflow = collectWorkflow(), snapshot = JSON.stringify(workflow);
      let result;
      try { result = await window.YAAM?.configureIf?.(workflow, config, nodeName); }
      catch {
        result = { ok: false, options: [], errors: [{ key: "Could not configure If." }] };
      }
      if (snapshot === JSON.stringify(collectWorkflow())) return result;
    }
    return { ok: false, options: [], errors: [{ key: "Could not configure If." }] };
  }

  async function loadIfOptions(selected) {
    const node = ifSettingsNode, request = ++ifSettingsRequest;
    if (!node) return false;
    const current = selected !== undefined ? selected : referenceDraft(ifSourceField) || node.dataset.source || "";
    setPrintLoading(ifSourceField, current);
    ifSettingsSave.disabled = true;
    const result = typeof window.YAAM?.configureIf === "function"
      ? await configureIf({ source: current }, node.dataset.name)
      : null;
    if (request !== ifSettingsRequest || node !== ifSettingsNode || !world.contains(node)) return false;
    if (!result) {
      fillPrintSourceSelect(ifSourceField, { options: [] }, current);
      ifSettingsSave.disabled = true;
      setNameError(t("Could not configure If."), ifSettingsError);
      return false;
    }
    const canonical = result.ok ? result.config?.source ?? current : current;
    fillPrintSourceSelect(ifSourceField, result, canonical);
    const valid = result.ok && Boolean(ifSourceField.value);
    ifSettingsSave.disabled = !valid;
    if (!result.ok) setNameError(ifError(result), ifSettingsError);
    else if (!valid) setNameError(t(result.options?.length ? "Select a Boolean or Evaluate output for If." : "No output references are available before this module."), ifSettingsError);
    else setNameError("", ifSettingsError);
    return valid;
  }

  function openIfSettings(node) {
    closeAllModuleSettings();
    ifSettingsNode = node;
    setNameError("", ifSettingsError);
    hideSaveFeedback(document.getElementById("if-settings-saved"));
    void loadIfOptions(node.dataset.source || "");
    ifSettings.classList.remove("hidden");
    ifSettings.classList.add("flex");
    ifSettingsDivider.classList.remove("hidden");
  }

  function saveIfSettings() {
    if (!ifSettingsNode || !world.contains(ifSettingsNode)) {
      closeIfSettings();
      return Promise.resolve(false);
    }
    const node = ifSettingsNode;
    const source = referenceDraft(ifSourceField) || "";
    return (async () => {
      if (typeof window.YAAM?.configureIf !== "function") {
        setNameError(t("Could not configure If."), ifSettingsError);
        return false;
      }
      const result = await configureIf({ source }, node.dataset.name);
      if (!world.contains(node)) return false;
      if (!result?.ok || !result.config?.source) {
        setNameError(ifError(result), ifSettingsError);
        return false;
      }
      if ((node.dataset.source || "") !== result.config.source) {
        node.dataset.source = result.config.source;
        setDirty(true);
      }
      setNameError("", ifSettingsError);
      return true;
    })();
  }

  function openOpenSettings(node) {
    closeAgentSettings();
    closeShellSettings();
    closeTextSettings();
    closeWriteSettings();
    closePrintSettings();
    closeComputeSettings();
    closeEvaluateSettings();
    closeNumberSettings();
    closeBooleanSettings();
    closeColorSettings();
    closeParallelSettings();
    closeIfSettings();
    openSettingsNode = node;
    refreshOpenOutputRefs(node);
    setNameError("", openSettingsError);
    openSettings.classList.remove("hidden");
    openSettings.classList.add("flex");
    openSettingsDivider.classList.remove("hidden");
    void loadOpenPathOptions(node.dataset.path || "");
  }

  function saveOpenSettings() {
    if (!openSettingsNode || !world.contains(openSettingsNode)) {
      closeOpenSettings();
      return Promise.resolve(false);
    }
    const node = openSettingsNode;
    const path = referenceDraft(openPathField) || "";
    return (async () => {
      if (typeof window.YAAM?.configureFilePath !== "function") {
        setNameError(t("Could not configure file path."), openSettingsError);
        return false;
      }
      const result = await configureFilePath({ path }, node.dataset.name);
      if (!world.contains(node)) return false;
      if (!result?.ok || !result.config?.path) {
        setNameError(filePathError(result), openSettingsError);
        return false;
      }
      if ((node.dataset.path || "") !== result.config.path) {
        node.dataset.path = result.config.path;
        setDirty(true);
      }
      setNameError("", openSettingsError);
      return true;
    })();
  }

  function evaluateError(result) {
    return (result?.errors?.length ? result.errors : [{ key: "Could not configure Evaluate expression." }])
      .map((error) => {
        const vars = { ...(error.vars || {}) };
        if (vars.type) vars.type = t(vars.type);
        return t(error.key, vars);
      }).join("\n");
  }

  async function configureEvaluate(config, nodeName) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const workflow = collectWorkflow(), snapshot = JSON.stringify(workflow);
      let result;
      try { result = await window.YAAM?.configureEvaluate?.(workflow, config, nodeName); }
      catch {
        result = { ok: false, types: [], options: [], operators: [], errors: [{ key: "Could not configure Evaluate expression." }] };
      }
      if (snapshot === JSON.stringify(collectWorkflow())) return result;
    }
    return { ok: false, types: [], options: [], operators: [], errors: [{ key: "Could not configure Evaluate expression." }] };
  }

  function fillEvaluateOperators(select, result, selected) {
    select.removeAttribute("aria-busy");
    select.replaceChildren();
    for (const item of result?.operators || []) {
      if (item?.disabled) continue;
      const option = document.createElement("option");
      option.value = item.value;
      option.textContent = item.label;
      option.classList.toggle("text-output-option", TEXT_OUT_REF.test(String(item.value || "").trim()));
      select.append(option);
    }
    if (selected !== undefined) {
      const reference = typeof selected === "string" && /^\s*\{\{.+\}\}\s*$/.test(selected);
      const option = [...select.options].find((item) => reference
        ? item.value.toLowerCase() === selected.trim().toLowerCase() : item.value === selected);
      select.value = option ? option.value : "";
    }
    select.disabled = !select.options.length;
  }

  function evaluateSelection() {
    return {
      valueType: evaluateTypeField.value || "number",
      left: referenceDraft(evaluateLeftField) || "",
      operator: referenceDraft(evaluateOperatorField) || "",
      right: referenceDraft(evaluateRightField) || "",
    };
  }

  async function loadEvaluateOptions(selected) {
    const node = evaluateSettingsNode, request = ++evaluateSettingsRequest;
    if (!node) return false;
    const current = selected && typeof selected === "object" ? selected : {
      valueType: evaluateTypeField.value || node.dataset.valueType || "number",
      left: referenceDraft(evaluateLeftField) || node.dataset.left || "",
      operator: referenceDraft(evaluateOperatorField) || node.dataset.operator || "",
      right: referenceDraft(evaluateRightField) || node.dataset.right || "",
    };
    if (!["number", "text", "boolean", "color"].includes(current.valueType)) current.valueType = "number";
    evaluateTypeField.value = current.valueType;
    setPrintLoading(evaluateLeftField, current.left);
    setPrintLoading(evaluateOperatorField, current.operator);
    setPrintLoading(evaluateRightField, current.right);
    evaluateSettingsSave.disabled = true;
    const result = typeof window.YAAM?.configureEvaluate === "function"
      ? await configureEvaluate(current, node.dataset.name)
      : null;
    if (request !== evaluateSettingsRequest || node !== evaluateSettingsNode || !world.contains(node)) return false;
    if (!result) {
      fillPrintSourceSelect(evaluateLeftField, { options: [] }, current.left);
      fillEvaluateOperators(evaluateOperatorField, { operators: [] }, current.operator);
      fillPrintSourceSelect(evaluateRightField, { options: [] }, current.right);
      evaluateSettingsSave.disabled = true;
      setNameError(t("Could not configure Evaluate expression."), evaluateSettingsError);
      return false;
    }
    const canonical = result.ok ? result.config || current : current;
    evaluateTypeField.value = result.valueType || current.valueType;
    fillPrintSourceSelect(evaluateLeftField, result, canonical.left);
    fillEvaluateOperators(evaluateOperatorField, result, canonical.operator);
    fillPrintSourceSelect(evaluateRightField, result, canonical.right);
    const valid = result.ok && Boolean(evaluateLeftField.value) && Boolean(evaluateOperatorField.value) && Boolean(evaluateRightField.value);
    evaluateSettingsSave.disabled = !valid;
    if (!result.ok) setNameError(evaluateError(result), evaluateSettingsError);
    else if (!valid) setNameError(t(result.options?.length ? "Select a {type} output for the left value." : "No output references are available before this module.", { type: t({ number: "Number", text: "Text", boolean: "Boolean", color: "Color" }[evaluateTypeField.value] || "Number") }), evaluateSettingsError);
    else setNameError("", evaluateSettingsError);
    return valid;
  }

  function openEvaluateSettings(node) {
    closeAgentSettings();
    closeShellSettings();
    closeTextSettings();
    closeWriteSettings();
    closePrintSettings();
    closeComputeSettings();
    closeOpenSettings();
    closeNumberSettings();
    closeBooleanSettings();
    closeColorSettings();
    closeParallelSettings();
    closeIfSettings();
    evaluateSettingsNode = node;
    evaluateTypeField.value = ["number", "text", "boolean", "color"].includes(node.dataset.valueType) ? node.dataset.valueType : "number";
    refreshEvaluateOutputRef(node);
    setNameError("", evaluateSettingsError);
    void loadEvaluateOptions({
      valueType: evaluateTypeField.value,
      left: node.dataset.left || "",
      operator: node.dataset.operator || "",
      right: node.dataset.right || "",
    });
    evaluateSettings.classList.remove("hidden");
    evaluateSettings.classList.add("flex");
    evaluateSettingsDivider.classList.remove("hidden");
  }

  function saveEvaluateSettings() {
    if (!evaluateSettingsNode || !world.contains(evaluateSettingsNode)) {
      closeEvaluateSettings();
      return Promise.resolve(false);
    }
    const node = evaluateSettingsNode;
    const config = evaluateSelection();
    return (async () => {
      if (typeof window.YAAM?.configureEvaluate !== "function") {
        setNameError(t("Could not configure Evaluate expression."), evaluateSettingsError);
        return false;
      }
      const result = await configureEvaluate(config, node.dataset.name);
      if (!world.contains(node)) return false;
      if (!result?.ok || !result.config?.left || !result.config?.operator || !result.config?.right) {
        setNameError(evaluateError(result), evaluateSettingsError);
        return false;
      }
      let changed = false;
      if ((node.dataset.valueType || "number") !== result.config.valueType) {
        node.dataset.valueType = result.config.valueType;
        changed = true;
      }
      for (const field of ["left", "operator", "right"]) {
        if ((node.dataset[field] || "") !== result.config[field]) {
          node.dataset[field] = result.config[field];
          changed = true;
        }
      }
      if (changed) setDirty(true);
      setNameError("", evaluateSettingsError);
      return true;
    })();
  }

  function openNumberSettings(node) {
    closeAgentSettings();
    closeShellSettings();
    closeTextSettings();
    closeWriteSettings();
    closePrintSettings();
    closeComputeSettings();
    closeOpenSettings();
    closeEvaluateSettings();
    closeParallelSettings();
    closeIfSettings();
    closeBooleanSettings();
    closeColorSettings();
    numberSettingsNode = node;
    numberValueField.value = node.dataset.value || "";
    setNameError("", numberSettingsError);
    paintOutRefEditor(numberValueField);
    refreshNumberOutputRef(node);
    numberSettings.classList.remove("hidden");
    numberSettings.classList.add("flex");
    numberSettingsDivider.classList.remove("hidden");
  }

  function openBooleanSettings(node) {
    closeAgentSettings();
    closeShellSettings();
    closeTextSettings();
    closeWriteSettings();
    closePrintSettings();
    closeComputeSettings();
    closeOpenSettings();
    closeEvaluateSettings();
    closeParallelSettings();
    closeIfSettings();
    closeNumberSettings();
    closeColorSettings();
    booleanSettingsNode = node;
    booleanValueField.value = node.dataset.value || "";
    setNameError("", booleanSettingsError);
    paintOutRefEditor(booleanValueField);
    refreshBooleanOutputRef(node);
    booleanSettings.classList.remove("hidden");
    booleanSettings.classList.add("flex");
    booleanSettingsDivider.classList.remove("hidden");
  }

  function previewHexFromColorText(text) {
    const candidate = String(text || "").trim();
    const rgb = candidate.match(/^rgb\(\s*([0-9]+)\s*,\s*([0-9]+)\s*,\s*([0-9]+)\s*\)$/i);
    if (rgb) {
      const channels = rgb.slice(1).map((part) => part.replace(/^0+(?=\d)/, "") || "0");
      if (channels.every((part) => part.length <= 3 && Number(part) <= 255)) {
        return `#${channels.map((part) => Number(part).toString(16).padStart(2, "0")).join("")}`;
      }
      return null;
    }
    const hex = candidate.match(/^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i);
    if (!hex) return null;
    const body = hex[1];
    if (body.length === 3 || body.length === 4) {
      return `#${[body[0], body[1], body[2]].map((ch) => ch + ch).join("")}`.toLowerCase();
    }
    return `#${body.slice(0, 6)}`.toLowerCase();
  }

  function syncColorPickerFromField() {
    if (!colorPicker || !colorPickerWrap) return;
    const hex = previewHexFromColorText(colorValueField.value);
    colorPickerWrap.classList.toggle("is-unknown", !hex);
    if (hex) {
      if (colorPicker.value !== hex) colorPicker.value = hex;
      if (colorPickerSwatch) colorPickerSwatch.style.background = hex;
    } else if (colorPickerSwatch) {
      colorPickerSwatch.style.background = "";
    }
  }

  function openColorSettings(node) {
    closeAgentSettings();
    closeShellSettings();
    closeTextSettings();
    closeWriteSettings();
    closePrintSettings();
    closeComputeSettings();
    closeOpenSettings();
    closeEvaluateSettings();
    closeParallelSettings();
    closeIfSettings();
    closeNumberSettings();
    closeBooleanSettings();
    colorSettingsNode = node;
    colorValueField.value = node.dataset.value || "";
    setNameError("", colorSettingsError);
    paintOutRefEditor(colorValueField);
    syncColorPickerFromField();
    refreshColorOutputRef(node);
    colorSettings.classList.remove("hidden");
    colorSettings.classList.add("flex");
    colorSettingsDivider.classList.remove("hidden");
  }

  function saveNumberSettings() {
    if (!numberSettingsNode || !world.contains(numberSettingsNode)) {
      closeNumberSettings();
      return Promise.resolve(false);
    }
    const node = numberSettingsNode;
    const value = numberValueField.value;
    return saveTemplateFieldSettings(node, numberSettingsError, { value }, (fields) => {
      if ((node.dataset.value || "") !== fields.value) {
        node.dataset.value = fields.value;
        setDirty(true);
      }
    });
  }

  function saveBooleanSettings() {
    if (!booleanSettingsNode || !world.contains(booleanSettingsNode)) {
      closeBooleanSettings();
      return Promise.resolve(false);
    }
    const node = booleanSettingsNode;
    const value = booleanValueField.value;
    return saveTemplateFieldSettings(node, booleanSettingsError, { value }, (fields) => {
      if ((node.dataset.value || "") !== fields.value) {
        node.dataset.value = fields.value;
        setDirty(true);
      }
    });
  }

  function saveColorSettings() {
    if (!colorSettingsNode || !world.contains(colorSettingsNode)) {
      closeColorSettings();
      return Promise.resolve(false);
    }
    const node = colorSettingsNode;
    const value = colorValueField.value;
    return saveTemplateFieldSettings(node, colorSettingsError, { value }, (fields) => {
      if ((node.dataset.value || "") !== fields.value) {
        node.dataset.value = fields.value;
        setDirty(true);
      }
    });
  }

  function saveWriteSettings() {
    const node = writeSettingsNode, panelRequest = writeSettingsRequest;
    if (!node || !world.contains(node)) return Promise.resolve(false);
    const path = referenceDraft(writePathField) || "", source = referenceDraft(writeSourceSelect);
    const previous = writeNodeTasks.get(node);
    if (previous?.path === path && previous.source === source) return previous.promise;
    const request = (writeNodeRequests.get(node) || 0) + 1;
    writeNodeRequests.set(node, request);
    writeSettingsSave.disabled = true;
    const task = (async () => {
      const result = await loadReferenceOptions(node.dataset.name);
      if (!world.contains(node) || writeNodeRequests.get(node) !== request) return true;
      const active = node === writeSettingsNode && panelRequest === writeSettingsRequest;
      const choice = result?.ok && result.options?.find(item => item.value.toLowerCase() === source.trim().toLowerCase());
      if (!choice) {
        if (active) setNameError(outputOptionsError(result, source), writeSettingsError);
        return false;
      }
      const pathResult = await configureFilePath({ path }, node.dataset.name);
      if (!world.contains(node) || writeNodeRequests.get(node) !== request) return true;
      if (!pathResult?.ok || !pathResult.config?.path) {
        if (active) setNameError(filePathError(pathResult), writeSettingsError);
        return false;
      }
      if ((node.dataset.path || "") !== pathResult.config.path || node.dataset.source !== choice.value) {
        node.dataset.path = pathResult.config.path; node.dataset.source = choice.value; setDirty(true);
      }
      if (active) setNameError("", writeSettingsError);
      return true;
    })();
    writePending.add(task); writeNodeTasks.set(node, {path,source,promise:task});
    void task.finally(() => {
      writePending.delete(task);
      if (writeNodeTasks.get(node)?.promise === task) writeNodeTasks.delete(node);
      if (node === writeSettingsNode && panelRequest === writeSettingsRequest && writeNodeRequests.get(node) === request) writeSettingsSave.disabled = !writeSourceSelect.value;
    });
    return task;
  }

  async function savePrintSettings() {
    const node = printSettingsNode;
    const panelRequest = printSettingsRequest;
    if (!node || !world.contains(node)) return false;
    if ((printSourceSelect.disabled || printAsyncSelect.disabled) && printSettingsLoading) await printSettingsLoading;
    if (node !== printSettingsNode || panelRequest !== printSettingsRequest) return false;
    const source = printSourceSelect.value;
    const asyncPrint = printAsyncSelect.value;
    const previous = printNodeTasks.get(node);
    if (previous?.source === source && previous.asyncPrint === asyncPrint) return previous.promise;
    const request = (printNodeRequests.get(node) || 0) + 1;
    printNodeRequests.set(node, request);
    printSettingsSave.disabled = true;
    hideSaveFeedback(document.getElementById("print-settings-saved"));
    const pending = (async () => {
      const result = await configurePrint(source, true, asyncPrint, node.dataset.name);
      if (!world.contains(node) || printNodeRequests.get(node) !== request) return true;
      const active = node === printSettingsNode && panelRequest === printSettingsRequest;
      if (!result?.ok || !result.source) {
        if (active) setNameError(printError(result), printSettingsError);
        return false;
      }
      if ((node.dataset.source || "") !== result.source || (node.dataset.asyncPrint ?? "false") !== result.asyncPrint) {
        node.dataset.source = result.source;
        node.dataset.asyncPrint = result.asyncPrint;
        setDirty(true);
      }
      if (active) setNameError("", printSettingsError);
      return true;
    })();
    printPending.add(pending);
    printNodeTasks.set(node, { source, asyncPrint, promise: pending });
    try { return await pending; }
    finally {
      printPending.delete(pending);
      if (printNodeTasks.get(node)?.promise === pending) printNodeTasks.delete(node);
      if (node === printSettingsNode && panelRequest === printSettingsRequest && printNodeRequests.get(node) === request) {
        printSettingsSave.disabled = !printSourceSelect.value || !printAsyncSelect.value;
      }
    }
  }

  printSourceSelect.addEventListener("change", () => { void savePrintSettings(); });
  printAsyncSelect.addEventListener("change", () => { void savePrintSettings(); });

  const saveFeedbackTimers = new WeakMap();

  function showSaveFeedback(note) {
    if (!note) return;
    note.textContent = t("Saved.");
    note.classList.add("is-visible");
    clearTimeout(saveFeedbackTimers.get(note));
    const timer = setTimeout(() => {
      note.classList.remove("is-visible");
    }, 2000);
    saveFeedbackTimers.set(note, timer);
  }

  function hideSaveFeedback(note) {
    if (!note) return;
    note.classList.remove("is-visible");
    clearTimeout(saveFeedbackTimers.get(note));
  }

  shellSettingsSave.addEventListener("click", async () => {
    const node = shellSettingsNode;
    const saved = await saveShellSettings();
    if (node !== shellSettingsNode) return;
    const note = document.getElementById("shell-settings-saved");
    if (saved) showSaveFeedback(note);
    else hideSaveFeedback(note);
  });

  textSettingsSave.addEventListener("click", async () => {
    const node = textSettingsNode;
    const saved = await saveTextSettings();
    if (node !== textSettingsNode) return;
    const note = document.getElementById("text-settings-saved");
    if (saved) showSaveFeedback(note);
    else hideSaveFeedback(note);
  });

  writeSettingsSave.addEventListener("click", async () => {
    const node = writeSettingsNode, request = writeSettingsRequest;
    const saved = await saveWriteSettings();
    if (node !== writeSettingsNode || request !== writeSettingsRequest) return;
    const note = document.getElementById("write-settings-saved");
    if (saved) showSaveFeedback(note); else hideSaveFeedback(note);
  });
  writeSourceSelect.addEventListener("change", () => {
    setNameError("", writeSettingsError);
    writeSettingsSave.disabled = !writeSourceSelect.value || !writePathField.value;
  });

  printSettingsSave.addEventListener("click", async () => {
    const node = printSettingsNode;
    const request = printSettingsRequest;
    const note = document.getElementById("print-settings-saved");
    const saved = await savePrintSettings();
    if (node !== printSettingsNode || request !== printSettingsRequest) return;
    if (saved) showSaveFeedback(note);
    else hideSaveFeedback(note);
  });

  openSettingsSave.addEventListener("click", async () => {
    const node = openSettingsNode;
    const saved = await saveOpenSettings();
    if (node !== openSettingsNode) return;
    const note = document.getElementById("open-settings-saved");
    if (saved) showSaveFeedback(note);
    else hideSaveFeedback(note);
  });

  evaluateSettingsSave.addEventListener("click", async () => {
    const node = evaluateSettingsNode;
    const saved = await saveEvaluateSettings();
    if (node !== evaluateSettingsNode) return;
    const note = document.getElementById("evaluate-settings-saved");
    if (saved) showSaveFeedback(note);
    else hideSaveFeedback(note);
  });

  numberSettingsSave.addEventListener("click", async () => {
    const node = numberSettingsNode;
    const saved = await saveNumberSettings();
    if (node !== numberSettingsNode) return;
    const note = document.getElementById("number-settings-saved");
    if (saved) showSaveFeedback(note);
    else hideSaveFeedback(note);
  });

  booleanSettingsSave.addEventListener("click", async () => {
    const node = booleanSettingsNode;
    const saved = await saveBooleanSettings();
    if (node !== booleanSettingsNode) return;
    const note = document.getElementById("boolean-settings-saved");
    if (saved) showSaveFeedback(note);
    else hideSaveFeedback(note);
  });

  colorSettingsSave.addEventListener("click", async () => {
    const node = colorSettingsNode;
    const saved = await saveColorSettings();
    if (node !== colorSettingsNode) return;
    const note = document.getElementById("color-settings-saved");
    if (saved) showSaveFeedback(note);
    else hideSaveFeedback(note);
  });

  parallelSettingsSave.addEventListener("click", () => {
    const note = document.getElementById("parallel-settings-saved");
    if (saveParallelSettings()) showSaveFeedback(note);
    else hideSaveFeedback(note);
  });

  ifSettingsSave.addEventListener("click", async () => {
    const node = ifSettingsNode;
    const saved = await saveIfSettings();
    if (node !== ifSettingsNode) return;
    const note = document.getElementById("if-settings-saved");
    if (saved) showSaveFeedback(note);
    else hideSaveFeedback(note);
  });
  ifSourceField.addEventListener("change", () => {
    setNameError("", ifSettingsError);
    hideSaveFeedback(document.getElementById("if-settings-saved"));
    ifSettingsSave.disabled = !ifSourceField.value;
  });

  function choosePathIntoSelect(select, chosen) {
    if (!select || !chosen) return;
    if (![...select.options].some((item) => item.value === chosen)) {
      const option = document.createElement("option");
      option.value = chosen;
      option.textContent = chosen;
      select.append(option);
    }
    select.value = chosen;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  }

  document.getElementById("write-settings-browse")?.addEventListener("click", async () => {
    const current = (referenceDraft(writePathField) || "").trim();
    const suggested = current.includes("{{") ? "" : current;
    const chosen = await window.YAAM?.chooseSavePath?.(suggested);
    if (!chosen) return;
    choosePathIntoSelect(writePathField, chosen);
  });

  document.getElementById("open-settings-browse")?.addEventListener("click", async () => {
    const current = (referenceDraft(openPathField) || "").trim();
    const suggested = current.includes("{{") ? "" : current;
    const chosen = await window.YAAM?.chooseOpenPath?.(suggested);
    if (!chosen) return;
    choosePathIntoSelect(openPathField, chosen);
  });

  const agentKbList = document.getElementById("agent-kb-list");
  const agentKbAdd = document.getElementById("agent-kb-add");
  const kbPickDialog = document.getElementById("kb-pick-dialog");
  const kbPickList = document.getElementById("kb-pick-list");
  const kbPickAll = document.getElementById("kb-pick-all");
  const kbPickEmpty = document.getElementById("kb-pick-empty");
  const kbPickSelected = new Set();
  let kbPickRefs = new Map();
  let kbPickLocked = new Set();
  let kbPickOnConfirm = null;

  function renderAgentKbList() {
    if (!agentKbList) return;
    agentKbList.replaceChildren();
    for (const item of pendingKb) {
      const row = document.createElement("div");
      row.className = "agent-kb-item";
      const icon = document.createElement("span");
      icon.className = `kb-row-icon ${kbIconClass(item.kind, item)}`;
      icon.setAttribute("aria-hidden", "true");
      const name = document.createElement("span");
      name.className = "agent-kb-item-name";
      name.textContent = kbDisplayName(item);
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className =
        "hover-relief inline-flex items-center justify-center text-base-content";
      remove.setAttribute("aria-label", t("Delete"));
      const close = document.createElement("span");
      close.className = "home-icon-close";
      close.setAttribute("aria-hidden", "true");
      remove.append(close);
      remove.addEventListener("click", () => {
        const id = kbItemId(item);
        pendingKb = pendingKb.filter((entry) => kbItemId(entry) !== id);
        renderAgentKbList();
      });
      row.append(icon, name, remove);
      agentKbList.append(row);
    }
  }

  function syncKbPickAll() {
    if (!kbPickAll) return;
    const total = kbPickRefs.size;
    const count = [...kbPickSelected].filter(id => kbPickRefs.has(id)).length;
    kbPickAll.checked = total > 0 && count === total;
    kbPickAll.indeterminate = count > 0 && count < total;
    kbPickAll.disabled = total === 0;
  }

  async function openKbPicker(selectedItems, onConfirm, options = {}) {
    if (!kbPickDialog || !kbPickList) return;
    kbPickOnConfirm = typeof onConfirm === "function" ? onConfirm : null;
    const chosen = Array.isArray(selectedItems) ? selectedItems : pendingKb;
    const result = await window.YAAM?.listKnowledgeBase?.(options.context === "chat" ? "chat" : "workflow");
    const listed = result?.ok && Array.isArray(result.resources) ? result.resources : [];
    const resources = options.context === "chat" ? listed : listed.map(item =>
      item.kind === "folder" && item.name === "MCP"
        ? { ...item, children: item.children.filter(child => !child.chatOnly) } : item);
    const systemItems = kbFlattenItems(resources).filter(item => item.kind === "mcp" && item.system === true);
    const systemIds = new Set(systemItems.map(kbItemId));
    const alwaysIds = new Set(systemItems.filter(item => item.always === true).map(kbItemId));
    kbPickLocked = options.context === "chat" ? new Set(systemIds) : new Set(alwaysIds);
    kbPickSelected.clear();
    for (const item of chosen) {
      const id = kbItemId(item);
      if (id && !systemIds.has(id)) kbPickSelected.add(id);
    }
    const items = renderKbExplorer(kbPickList, {
      resources,
      mode: "pick",
      selected: kbPickSelected,
      lockedSelected: kbPickLocked,
      disabledIds: systemIds,
      onChange: syncKbPickAll,
    });
    // System tools are already supplied by the runtime. They are visual
    // selections, never user KB references or persisted workflow settings.
    kbPickRefs = new Map();
    for (const item of items) {
      const id = kbItemId(item);
      if (!id || systemIds.has(id)) continue;
      const reference = options.context === "chat" && item.path
        ? { kind: item.kind, name: item.name, path: item.path }
        : kbParseItemId(id);
      kbPickRefs.set(id, reference);
    }
    const hasItems = items.length > 0;
    kbPickEmpty?.classList.toggle("hidden", hasItems);
    kbPickList.classList.toggle("hidden", !hasItems);
    syncKbPickAll();
    if (typeof applyI18n === "function") applyI18n();
    if (!kbPickDialog.open) kbPickDialog.showModal();
  }

  agentKbAdd?.addEventListener("click", () => {
    openKbPicker(pendingKb, (items) => {
      pendingKb = items;
      renderAgentKbList();
    });
  });
  kbPickAll?.addEventListener("change", () => {
    kbPickSelected.clear();
    if (kbPickAll.checked) {
      for (const id of kbPickRefs.keys()) kbPickSelected.add(id);
    }
    for (const id of kbPickLocked) kbPickSelected.add(id);
    kbSyncSelection(kbPickList, kbPickSelected);
    syncKbPickAll();
  });
  document.getElementById("kb-pick-cancel")?.addEventListener("click", () => {
    kbPickOnConfirm = null;
    kbPickDialog?.close();
  });
  document.getElementById("kb-pick-confirm")?.addEventListener("click", () => {
    const items = [...kbPickSelected]
      .map((id) => kbPickRefs.get(id))
      .filter(Boolean);
    if (typeof kbPickOnConfirm === "function") kbPickOnConfirm(items);
    else {
      pendingKb = items;
      renderAgentKbList();
    }
    kbPickOnConfirm = null;
    kbPickDialog?.close();
  });

  function saveAgentSettings() {
    const node = settingsNode, panelRequest = roleSettingsRequest;
    if (!node || !world.contains(node)) return Promise.resolve(false);
    const loading = pendingRole === "Dynamic" || variableProvider(pendingProvider) ? roleSettingsLoading : null;
    const name = agentSettingsName.value.trim();
    if (!NAME_PATTERN.test(name)) {
      setNameError(t("The name can only contain letters and numbers (max 50 characters)."), agentSettingsError);
      return Promise.resolve(false);
    }
    if ([...world.querySelectorAll(".workflow-node")].some(other => other !== node && (other.dataset.name || "").toLowerCase() === name.toLowerCase())) {
      setNameError(t("An agent with this name already exists."), agentSettingsError);
      return Promise.resolve(false);
    }
    if (includeFlagOn(pendingIncludeName) || includeFlagOn(pendingIncludeRole)) enforcePreamblePrefix();
    if (variableProvider(pendingProvider)) {
      pendingProviderValue = referenceDraft(agentProviderSource) || pendingProviderValue;
      pendingModel = referenceDraft(agentModelSource) || pendingModel;
      pendingEffort = referenceDraft(agentEffortSource) || pendingEffort;
    }
    pendingTimeout = timeoutFlagValue(referenceDraft(agentTimeout) || pendingTimeout);
    const config = {
      ...selectedRoleConfig(),
      includeName: includeFlagValue(referenceDraft(agentIncludeName) || pendingIncludeName),
      includeRole: includeFlagValue(referenceDraft(agentIncludeRole) || pendingIncludeRole),
      timeout: pendingTimeout,
      ...(variableProvider(pendingProvider)
        ? { provider: "Dynamic", providerValue: pendingProviderValue, model: pendingModel, effort: pendingEffort }
        : {}),
    };
    const snapshot = {
      name, config, provider: pendingProvider, providerValue: pendingProviderValue,
      model: pendingModel, effort: pendingEffort,
      preamble: variableRole(config.role) ? preambleEditorBody() : agentPreamble.value,
      includeName: config.includeName, includeRole: config.includeRole,
      timeout: pendingTimeout, kb: JSON.parse(JSON.stringify(pendingKb)),
    };
    const key = JSON.stringify(snapshot), previousTask = roleNodeTasks.get(node);
    if (previousTask?.key === key) return previousTask.promise;
    const request = (roleNodeRequests.get(node) || 0) + 1;
    roleNodeRequests.set(node, request);
    hideSaveFeedback(document.getElementById("agent-settings-saved"));
    const task = (async () => {
      if (loading && ((pendingRole === "Dynamic" && (!config.roleValue || !config.roleColor))
          || (variableProvider(pendingProvider) && (!config.providerValue || !config.model || !config.effort)))) {
        await loading;
        if (node !== settingsNode || panelRequest !== roleSettingsRequest) return false;
        Object.assign(config, selectedRoleConfig());
        if (variableProvider(pendingProvider)) {
          pendingProviderValue = referenceDraft(agentProviderSource) || pendingProviderValue;
          pendingModel = referenceDraft(agentModelSource) || pendingModel;
          pendingEffort = referenceDraft(agentEffortSource) || pendingEffort;
          Object.assign(config, { provider: "Dynamic", providerValue: pendingProviderValue, model: pendingModel, effort: pendingEffort });
        }
      }
      // Python is the authority for role appearance, include flags and Dynamic provider refs.
      const result = await configureRole(config, node.dataset.name);
      if (!world.contains(node) || roleNodeRequests.get(node) !== request) return true;
      const active = node === settingsNode && panelRequest === roleSettingsRequest;
      if (!result?.ok || !result.config) {
        if (active) {
          const providerError = variableProvider(pendingProvider)
            && (result?.errors || []).some(error => String(error.key || "").toLowerCase().includes("provider")
              || String(error.key || "").toLowerCase().includes("dynamic model")
              || String(error.key || "").toLowerCase().includes("dynamic effort")
              || String(error.key || "").includes("Text module"));
          setNameError(roleError(result), providerError ? agentLlmDynamicError : agentRoleError);
        }
        return false;
      }
      const refsResult = await configureTemplateRefs(node.dataset.name, { preamble: snapshot.preamble });
      if (!world.contains(node) || roleNodeRequests.get(node) !== request) return true;
      if (!refsResult?.ok) {
        if (node === settingsNode && panelRequest === roleSettingsRequest) {
          setNameError(templateRefsError(refsResult), agentSettingsError);
        }
        return false;
      }
      if ([...world.querySelectorAll(".workflow-node")].some(other => other !== node && (other.dataset.name || "").toLowerCase() === name.toLowerCase())) {
        if (active) setNameError(t("An agent with this name already exists."), agentSettingsError);
        return false;
      }
      const nextRole = {
        role: result.config.role,
        ...(variableRole(result.config.role)
          ? { roleValue: result.config.roleValue, roleColor: result.config.roleColor }
          : {}),
      };
      const roleChanged = JSON.stringify(savedRoleConfig(node)) !== JSON.stringify(nextRole);
      const includeName = includeFlagValue(result.config.includeName ?? snapshot.includeName);
      const includeRole = includeFlagValue(result.config.includeRole ?? snapshot.includeRole);
      const timeout = timeoutFlagValue(result.config.timeout ?? snapshot.timeout);
      const provider = result.config.provider ?? snapshot.provider;
      const providerValue = result.config.providerValue ?? snapshot.providerValue;
      const model = result.config.model ?? snapshot.model;
      const effort = result.config.effort ?? snapshot.effort;
      const nameChanged = node.dataset.name !== name;
      const llmChanged = (node.dataset.provider || "") !== provider ||
        (node.dataset.providerValue || "") !== (providerValue || "") ||
        (node.dataset.model || "") !== model || (node.dataset.effort || "") !== effort ||
        (node.dataset.preamble || "") !== snapshot.preamble ||
        includeFlagValue(node.dataset.includeName) !== includeName ||
        includeFlagValue(node.dataset.includeRole) !== includeRole ||
        timeoutFlagValue(node.dataset.timeout) !== timeout ||
        kbKey(node.dataset.kb || node.dataset.mcps) !== kbKey(snapshot.kb);
      if (nameChanged) {
        const previous = node.dataset.name;
        node.dataset.name = name;
        for (const edge of edges) {
          if (edge.fromName === previous) edge.fromName = name;
          if (edge.toName === previous) edge.toName = name;
        }
        const oldOutput = `{{${previous}_out}}`.toLowerCase();
        for (const consumer of world.querySelectorAll('.workflow-node[data-type="print"]')) {
          if ((consumer.dataset.source || "").toLowerCase() === oldOutput) consumer.dataset.source = `{{${name}_out}}`;
        }
      }
      if (roleChanged) setAgentRole(node, result.config.role, result.config);
      else if (nameChanged) refreshAgentNameLabel(node);
      if (llmChanged) {
        setAgentLlm(node, provider, model, effort, snapshot.preamble,
          includeName, timeout, includeRole, providerValue);
        setAgentKb(node, snapshot.kb);
      }
      if (nameChanged || roleChanged || llmChanged) { setDirty(true); renderEdges(); }
      if (active) { setNameError("", agentSettingsError); setNameError("", agentRoleError); }
      return true;
    })();
    rolePending.add(task); roleNodeTasks.set(node, { key, promise: task });
    void task.finally(() => {
      rolePending.delete(task);
      if (roleNodeTasks.get(node)?.promise === task) roleNodeTasks.delete(node);
    });
    return task;
  }

  agentProvider.addEventListener("change", () => {
    const next = agentProvider.value;
    if (variableProvider(pendingProvider) !== variableProvider(next)) {
      pendingProviderValue = "";
      pendingModel = "";
      pendingEffort = "";
    }
    pendingProvider = next;
    if (!variableProvider(next)) {
      pendingModel = "";
      pendingEffort = "";
    }
    syncLlmOptions();
    if (variableProvider(pendingProvider)) void loadRoleOptions();
  });

  agentModel.addEventListener("change", () => {
    pendingModel = agentModel.value;
    fillEffortSlider();
  });

  for (const [select, assign] of [
    [agentProviderSource, value => { pendingProviderValue = value; }],
    [agentModelSource, value => { pendingModel = value; }],
    [agentEffortSource, value => { pendingEffort = value; }],
  ]) {
    select.addEventListener("change", () => {
      assign(select.value);
      setNameError("", agentLlmDynamicError);
      hideSaveFeedback(document.getElementById("agent-settings-saved"));
    });
  }

  agentEffort.addEventListener("input", () => {
    const efforts = currentEfforts();
    const index = Number(agentEffort.value);
    pendingEffort = efforts[index] || "";
    agentEffortValue.textContent = pendingEffort === "default" ? t("Provider default") : pendingEffort;
  });

  for (const field of [agentRoleValue, agentRoleColor, agentRoleTextSource, agentRoleColorSource]) {
    field.addEventListener(field.tagName === "SELECT" ? "change" : "input", () => {
      setNameError("", agentRoleError);
      if (pendingRole === "Custom") agentRoleLight.style.background = agentRoleColor.value;
      renderPreambleBody(preambleEditorBody());
      hideSaveFeedback(document.getElementById("agent-settings-saved"));
    });
  }

  agentSettingsSave.addEventListener("click", async () => {
    const node = settingsNode, request = roleSettingsRequest;
    const saved = await saveAgentSettings();
    if (node !== settingsNode || request !== roleSettingsRequest) return;
    const note = document.getElementById("agent-settings-saved");
    const matches = agentSettingsName.value.trim() === node.dataset.name &&
      JSON.stringify(selectedRoleConfig()) === JSON.stringify(savedRoleConfig(node)) &&
      (variableRole(pendingRole) ? preambleEditorBody() : agentPreamble.value) === node.dataset.preamble &&
      pendingProvider === node.dataset.provider && (node.dataset.providerValue || "") === (pendingProviderValue || "") && pendingModel === node.dataset.model && pendingEffort === node.dataset.effort &&
      includeFlagValue(pendingIncludeName) === includeFlagValue(node.dataset.includeName) && includeFlagValue(pendingIncludeRole) === includeFlagValue(node.dataset.includeRole) &&
      timeoutFlagValue(pendingTimeout) === timeoutFlagValue(node.dataset.timeout) && kbKey(pendingKb) === kbKey(node.dataset.kb || node.dataset.mcps);
    if (saved && matches) showSaveFeedback(note); else hideSaveFeedback(note);
  });

  function applyPreambleFlags() {
    const name = currentAgentName();
    const role = currentRole();
    renderPreambleBody(preambleEditorBody());
    if (includeFlagOn(pendingIncludeName) || includeFlagOn(pendingIncludeRole)) {
      const min = lockedPrefix(
        name,
        role,
        pendingIncludeName,
        pendingIncludeRole
      ).length;
      const pos = Math.max(min, agentPreamble.value.length);
      agentPreamble.setSelectionRange(pos, pos);
    }
  }

  agentIncludeName.addEventListener("change", () => {
    pendingIncludeName = includeFlagValue(agentIncludeName.value);
    applyPreambleFlags();
  });

  agentIncludeRole.addEventListener("change", () => {
    pendingIncludeRole = includeFlagValue(agentIncludeRole.value);
    applyPreambleFlags();
  });

  agentPreamble.addEventListener("input", () => {
    setNameError("", agentSettingsError);
    if (!includeFlagOn(pendingIncludeName) && !includeFlagOn(pendingIncludeRole)) return;
    const start = agentPreamble.selectionStart;
    enforcePreamblePrefix();
    lockPreambleCaret();
    const min = lockedPrefix(
      currentAgentName(),
      currentRole(),
      pendingIncludeName,
      pendingIncludeRole
    ).length;
    if (start < min) lockPreambleCaret();
  });

  agentPreamble.addEventListener("keydown", (event) => {
    if (!includeFlagOn(pendingIncludeName) && !includeFlagOn(pendingIncludeRole)) return;
    const min = lockedPrefix(
      currentAgentName(),
      currentRole(),
      pendingIncludeName,
      pendingIncludeRole
    ).length;
    const start = agentPreamble.selectionStart;
    const end = agentPreamble.selectionEnd;
    if (event.key === "Backspace" && start <= min && end <= min) {
      event.preventDefault();
    }
    if (event.key === "ArrowLeft" && start <= min) {
      event.preventDefault();
      agentPreamble.setSelectionRange(min, min);
    }
    if (event.key === "Home" || (event.key === "a" && (event.metaKey || event.ctrlKey))) {
      requestAnimationFrame(lockPreambleCaret);
    }
  });

  agentPreamble.addEventListener("click", lockPreambleCaret);
  agentPreamble.addEventListener("keyup", lockPreambleCaret);
  agentPreamble.addEventListener("select", lockPreambleCaret);

  function bindTimeoutInput(input) {
    if (!input) return;
    input.addEventListener("keydown", (event) => {
      if (event.key === "-" || event.key === "+" || event.key === "e" || event.key === "E") {
        event.preventDefault();
      }
    });
    input.addEventListener("input", () => {
      if (input.value === "") return;
      if (Number(input.value) < 0 || !Number.isFinite(Number(input.value))) {
        input.value = "0";
      }
    });
    input.addEventListener("blur", () => {
      input.value = String(parseTimeout(input.value));
    });
  }

  agentTimeout.addEventListener("change", () => {
    pendingTimeout = timeoutFlagValue(agentTimeout.value);
    hideSaveFeedback(document.getElementById("agent-settings-saved"));
  });
  bindOutRefEditor(agentPreamble);
  bindOutRefEditor(textField);

  bindOutRefEditor(numberValueField);
  bindOutRefEditor(booleanValueField);
  bindOutRefEditor(colorValueField);
  textField.addEventListener("input", () => setNameError("", textSettingsError));
  numberValueField.addEventListener("input", () => setNameError("", numberSettingsError));
  booleanValueField.addEventListener("input", () => setNameError("", booleanSettingsError));
  colorValueField.addEventListener("input", () => {
    setNameError("", colorSettingsError);
    syncColorPickerFromField();
  });
  colorPicker.addEventListener("input", () => {
    const hex = String(colorPicker.value || "").toLowerCase();
    if (colorValueField.value !== hex) {
      colorValueField.value = hex;
      colorValueField.dispatchEvent(new Event("input", { bubbles: true }));
    } else {
      syncColorPickerFromField();
    }
  });
  shellKind.addEventListener("change", () => {
    setNameError("", shellSettingsError);
    hideSaveFeedback(document.getElementById("shell-settings-saved"));
  });
  shellCommand.addEventListener("change", () => {
    setNameError("", shellSettingsError);
    hideSaveFeedback(document.getElementById("shell-settings-saved"));
    shellSettingsSave.disabled = !shellCommand.value;
  });
  shellTimeout.addEventListener("change", () => {
    setNameError("", shellSettingsError);
    hideSaveFeedback(document.getElementById("shell-settings-saved"));
  });
  openPathField.addEventListener("change", () => {
    setNameError("", openSettingsError);
    hideSaveFeedback(document.getElementById("open-settings-saved"));
    openSettingsSave.disabled = !openPathField.value;
  });
  writePathField.addEventListener("change", () => {
    setNameError("", writeSettingsError);
    hideSaveFeedback(document.getElementById("write-settings-saved"));
    writeSettingsSave.disabled = !writePathField.value || !writeSourceSelect.value;
  });
  evaluateTypeField.addEventListener("change", () => {
    setNameError("", evaluateSettingsError);
    hideSaveFeedback(document.getElementById("evaluate-settings-saved"));
    void loadEvaluateOptions({
      ...evaluateSelection(),
      valueType: evaluateTypeField.value || "number",
      left: "",
      right: "",
    });
  });
  for (const field of [evaluateLeftField, evaluateOperatorField, evaluateRightField]) {
    field.addEventListener("change", () => {
      setNameError("", evaluateSettingsError);
      hideSaveFeedback(document.getElementById("evaluate-settings-saved"));
      evaluateSettingsSave.disabled = !evaluateLeftField.value || !evaluateOperatorField.value || !evaluateRightField.value;
    });
  }

  agentSettingsName.addEventListener("input", () => {
    setNameError("", agentSettingsError);
    refreshOutputRefLabel();
    if (includeFlagOn(pendingIncludeName) || includeFlagOn(pendingIncludeRole)) enforcePreamblePrefix();
  });

  agentSettingsName.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      saveAgentSettings();
    }
  });

  document.getElementById("agent-name-cancel").addEventListener("click", () => {
    dialog.close();
  });

  agentCreateConfirm.addEventListener("click", confirmAgentCreate);

  nameInput.addEventListener("input", () => {
    invalidateAgentCreation();
    if (nameInput.value.trim()) setNameError(agentNameError(nameInput.value.trim()));
    syncAgentCreateButton();
  });

  nameInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      document.getElementById("agent-name-confirm").click();
    }
  });

  document.addEventListener("keydown", (event) => {
    if (
      event.key === "Backspace" && (event.ctrlKey || event.metaKey) &&
      !event.altKey && !event.shiftKey && !event.isComposing && event.keyCode !== 229 && !event.defaultPrevented
    ) {
      if (!window.YAAMProjectSections.ownsKeys("workflow") || !canvas.checkVisibility() || document.querySelector("dialog[open]")) return;
      if (wiring || movingNode || selecting || panning) return;
      const inCanvas = element => {
        if (!(element instanceof Element)) return true;
        if (element.isContentEditable || element.closest("input, textarea, select, [role='textbox']")) return false;
        return element === document.body || element === document.documentElement ||
          element.closest("#workflow-view") || agentMenu.contains(element) ||
          edgeMenu.contains(element) || selectionMenu.contains(element) || menu.contains(element);
      };
      if (!inCanvas(event.target) || !inCanvas(document.activeElement)) return;
      const nodes = selectedAgents();
      const edgeList = [...selectedEdges];
      if (!nodes.length && !edgeList.length) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat) return;
      hideMenus();
      void deleteWorkflowItems(nodes, edgeList);
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
      event.preventDefault();
      if (window.YAAMProjectSections.ownsKeys("kb") && kbEditor?.checkVisibility() && kbEditorPath) {
        if (kbEditorMode === "edit") saveKbEditor();
        return;
      }
      if (window.YAAMProjectSections.ownsKeys("workflow")) saveProjectShortcut();
    }
  });

  applyView();

  (async () => {
    const project = await window.YAAM?.getProject?.();
    if (!project?.root) {
      location.replace("index.html");
      return;
    }
    projectName = project.root.split(/[/\\]/).filter(Boolean).pop() || "YAAM";
    for (const agent of project.workflow?.agents || []) mountWorkflowAgent(agent);
    edges = (project.workflow?.edges || []).map((edge) => ({
      fromName: edge.from.name,
      fromPin: edge.from.pin || PIN_OUT,
      toName: edge.to.name,
      toPin: edge.to.pin || PIN_IN,
    }));
    if (project.workflow?.startPoint) {
      addStartPoint(
        project.workflow.startPoint.x,
        project.workflow.startPoint.y,
        false
      );
    }
    if (project.workflow?.stopPoint) {
      addStopPoint(
        project.workflow.stopPoint.x,
        project.workflow.stopPoint.y,
        false
      );
    }
    renderEdges();
    workflowSnapshot = { root: project.root, expectedRevision: project.revision };
    startRunPolling();
    setDirty(false);
  })();

  function dateLocale() {
    const id = window.YAAM?.getI18nSync?.()?.language || "";
    if (!id) return undefined;
    try {
      return Intl.DateTimeFormat.supportedLocalesOf(id)[0];
    } catch {
      return undefined;
    }
  }

  function formatReset(bar) {
    if (bar.resetsAt) {
      const date = new Date(bar.resetsAt);
      if (!Number.isNaN(date.getTime())) {
        const when = date.toLocaleString(dateLocale(), {
          month: "short",
          day: "numeric",
          hour: "2-digit",
          minute: "2-digit",
        });
        return t("Resets {when}", { when });
      }
    }
    if (bar.resetsText) return t("Resets {when}", { when: bar.resetsText });
    if (bar.kind === "session") return t("Resets every 5 hours");
    return "";
  }

  // Usage page. Each connected provider has its own block: the last known
  // report is shown at once, and every provider refreshes independently, so a
  // slow CLI never holds back the others. The main process answers within its
  // own deadline and runs one query per provider, whichever window asks.
  const USAGE_STALE_MS = 60000;
  const USAGE_POLL_MS = 15000;
  const usageEntries = new Map();
  const usageLoads = new Map();
  let usageSnapshot = null;
  let usageForceQueued = false;
  let usageMaxAge = USAGE_STALE_MS;

  function usageElement(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  }

  function usageNumber(value) {
    try {
      return new Intl.NumberFormat(dateLocale()).format(value);
    } catch {
      return String(value);
    }
  }

  function usageTime(milliseconds) {
    return new Date(milliseconds).toLocaleTimeString(dateLocale(), { hour: "2-digit", minute: "2-digit" });
  }

  function usagePlanText(provider) {
    const plan = provider.plan && typeof provider.plan === "object" && !Array.isArray(provider.plan)
      ? provider.plan : null;
    const raw = typeof plan?.label === "string" ? plan.label.trim() : "";
    const label = raw.length <= 160
      ? raw.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim() : "";
    if (!label) return t("Plan unavailable");
    if (plan.configured === true) return t("Configured plan: {name}", { name: label });
    return t(plan.cached === true ? "Last detected plan: {name}" : "Plan: {name}", { name: label });
  }

  function usageBarLabel(bar) {
    if (typeof bar.label === "string" && bar.label.trim()) return bar.label.trim();
    if (bar.kind === "session") return t("5-hour limit");
    if (bar.kind === "weekly") {
      return typeof bar.scope === "string" && bar.scope.trim()
        ? t("Weekly limit ({scope})", { scope: bar.scope.trim() }) : t("Weekly limit");
    }
    if (bar.kind === "spend") return t("Spend limit");
    const minutes = bar.windowMinutes;
    if (bar.kind === "window" && Number.isSafeInteger(minutes) && minutes > 0) {
      if (minutes % 1440 === 0 && minutes > 1440) return t("{days}-day limit", { days: minutes / 1440 });
      if (minutes % 60 === 0) return t("{hours}-hour limit", { hours: minutes / 60 });
      return t("{minutes}-minute limit", { minutes });
    }
    return "";
  }

  function usageStatText(stat) {
    if (stat.kind === "tokens-today" || stat.kind === "tokens-month") {
      if (!Number.isSafeInteger(stat.tokens) || !Number.isSafeInteger(stat.requests)) return "";
      const vars = { tokens: usageNumber(stat.tokens), requests: usageNumber(stat.requests) };
      return t(stat.kind === "tokens-today" ? "Today: {tokens} tokens · {requests} requests"
        : "This month: {tokens} tokens · {requests} requests", vars);
    }
    if (stat.kind === "credits") {
      if (stat.unlimited === true) return t("Credits: unlimited");
      return Number.isFinite(stat.value) && stat.value >= 0 ? t("Credits: {value}", { value: usageNumber(stat.value) }) : "";
    }
    if (stat.kind === "resets" && Number.isSafeInteger(stat.value) && stat.value >= 0) {
      return t("Usage limit resets available: {count}", { count: usageNumber(stat.value) });
    }
    return "";
  }

  function usageMeter(bar) {
    const row = usageElement("div", "usage-limit flex flex-col gap-1");
    const label = usageBarLabel(bar);
    if (label) row.append(usageElement("p", "text-xs text-base-content/70", label));
    const used = Math.max(0, Math.round(bar.percent));
    const meter = usageElement("div", "flex items-center gap-2");
    const track = usageElement("div", "usage-bar");
    track.setAttribute("role", "progressbar");
    track.setAttribute("aria-valuemin", "0");
    track.setAttribute("aria-valuemax", "100");
    track.setAttribute("aria-valuenow", String(Math.min(100, used)));
    if (label) track.setAttribute("aria-label", label);
    const fill = usageElement("div", "usage-bar-fill");
    if (bar.percent >= 90) fill.classList.add("is-full");
    else if (bar.percent >= 70) fill.classList.add("is-warn");
    fill.style.width = `${Math.max(0, Math.min(100, bar.percent))}%`;
    track.append(fill);
    // Some dashboards show what is used, others what is left: show both.
    const text = [t("{percent}% used", { percent: used }), t("{percent}% left", { percent: Math.max(0, 100 - used) }),
      formatReset(bar)].filter(Boolean).join(" · ");
    meter.append(track, usageElement("span", "usage-meta shrink-0 text-xs text-base-content/70", text));
    row.append(meter);
    return row;
  }

  function usageBars(provider) {
    const order = { session: 0, window: 1, weekly: 2, spend: 3 };
    const groups = new Map();
    for (const bar of provider.bars || []) {
      if (!bar || typeof bar.percent !== "number" || !Number.isFinite(bar.percent)) continue;
      const group = typeof bar.group === "string" ? bar.group.trim() : "";
      if (!groups.has(group)) groups.set(group, []);
      groups.get(group).push(bar);
    }
    const rows = [];
    for (const [group, bars] of groups) {
      if (group) rows.push(usageElement("p", "usage-group text-xs font-medium", group));
      bars.map((bar, index) => ({ bar, index }))
        .sort((a, b) => (order[a.bar.kind] ?? 1) - (order[b.bar.kind] ?? 1) || a.index - b.index)
        .forEach(({ bar }) => rows.push(usageMeter(bar)));
    }
    return rows;
  }

  function renderUsageBlock(block, provider) {
    const loading = usageLoads.has(provider.id);
    block.setAttribute("aria-busy", loading ? "true" : "false");
    const head = usageElement("div", "usage-provider-head flex items-center gap-2");
    head.append(usageElement("p", "text-sm font-medium", providerLabel(provider.id)));
    const spinner = usageElement("span", "loading loading-spinner loading-xs usage-provider-spinner");
    spinner.setAttribute("aria-hidden", "true");
    spinner.classList.toggle("hidden", !loading);
    head.append(spinner);
    if (Number.isFinite(provider.fetchedAt)) {
      head.append(usageElement("span", "usage-updated text-xs", t("Updated {time}", { time: usageTime(provider.fetchedAt) })));
    }
    const parts = [head];
    if (provider.pending) {
      parts.push(usageElement("p", "text-xs text-base-content/70", t("Loading...")));
      block.replaceChildren(...parts);
      return;
    }
    parts.push(usageElement("p", "usage-plan text-xs text-base-content/70", usagePlanText(provider)));
    const bars = usageBars(provider);
    const stats = (Array.isArray(provider.stats) ? provider.stats : [])
      .map(stat => (stat && typeof stat === "object" ? usageStatText(stat) : "")).filter(Boolean);
    if (!provider.ok || (!bars.length && !stats.length)) {
      const failed = !provider.ok && !provider.unavailable;
      const vars = provider.vars && typeof provider.vars === "object" ? provider.vars : {};
      parts.push(usageElement("p", failed ? "text-xs text-error" : "text-xs text-base-content/70",
        t(provider.errorKey || (provider.ok ? "Usage data is not available from this CLI." : "Could not load usage."), vars)));
    }
    if (provider.detail) {
      parts.push(usageElement("p", "text-xs text-base-content/70 whitespace-pre-wrap break-words", t(provider.detail)));
    }
    if (Array.isArray(provider.notices) && provider.notices.includes("overage")) {
      parts.push(usageElement("p", "text-xs text-warning", t("Using extra usage beyond the plan's limits.")));
    }
    for (const stat of stats) parts.push(usageElement("p", "usage-stat text-xs text-base-content/80", stat));
    parts.push(...bars);
    block.replaceChildren(...parts);
  }

  function usageBlock(id) {
    return [...(document.getElementById("usage-list")?.children || [])]
      .find(child => child.dataset.usageProvider === id) || null;
  }

  function setUsageBlockLoading(id, loading) {
    const block = usageBlock(id);
    if (!block) return;
    block.setAttribute("aria-busy", loading ? "true" : "false");
    block.querySelector(".usage-provider-spinner")?.classList.toggle("hidden", !loading);
  }

  function syncUsageBlocks(ids) {
    const list = document.getElementById("usage-list");
    if (!list) return;
    for (const child of [...list.children]) {
      if (!ids.includes(child.dataset.usageProvider)) child.remove();
    }
    for (const id of [...usageEntries.keys()]) if (!ids.includes(id)) usageEntries.delete(id);
    let previous = null;
    for (const id of ids) {
      let block = usageBlock(id);
      if (!block) {
        block = usageElement("div", "usage-provider flex flex-col gap-2");
        block.dataset.usageProvider = id;
      }
      renderUsageBlock(block, usageEntries.get(id) || { id, pending: true });
      if (previous ? previous.nextElementSibling !== block : list.firstElementChild !== block) {
        if (previous) previous.after(block);
        else list.prepend(block);
      }
      previous = block;
    }
    const empty = document.getElementById("usage-empty");
    empty?.classList.toggle("hidden", ids.length > 0);
  }

  function setUsageLoading(on) {
    const loading = document.getElementById("usage-loading");
    if (loading) {
      loading.classList.toggle("hidden", !on);
      loading.setAttribute("aria-busy", on ? "true" : "false");
    }
  }

  function updateUsageRefresh() {
    const busy = usageLoads.size > 0 || usageSnapshot !== null;
    const button = document.getElementById("usage-refresh");
    button?.setAttribute("aria-busy", busy ? "true" : "false");
    button?.querySelector(".usage-refresh-spinner")?.classList.toggle("hidden", !busy);
  }

  function showUsageFailure() {
    usageEntries.clear();
    const list = document.getElementById("usage-list");
    list?.replaceChildren(usageElement("p", "text-xs text-error", t("Could not load usage.")));
    document.getElementById("usage-empty")?.classList.add("hidden");
  }

  function loadUsageProvider(id, force) {
    if (usageLoads.has(id)) return usageLoads.get(id);
    const load = (async () => {
      try {
        const result = await window.YAAM?.getUsage?.({ provider: id, force });
        if (result?.ok && Array.isArray(result.providers)) {
          // No entry: the provider was disconnected meanwhile.
          return result.providers.find(item => item?.id === id) || null;
        }
      } catch {
        // Shown below as this provider's error; the others are unaffected.
      }
      return { id, ok: false, errorKey: "Could not load usage.", fetchedAt: Date.now() };
    })().then(entry => {
      usageLoads.delete(id);
      if (entry) {
        usageEntries.set(id, Number.isFinite(entry.fetchedAt) ? entry : { ...entry, fetchedAt: Date.now() });
        const block = usageBlock(id);
        if (block) renderUsageBlock(block, usageEntries.get(id));
      } else {
        usageEntries.delete(id);
        usageBlock(id)?.remove();
      }
      updateUsageRefresh();
      return entry;
    });
    usageLoads.set(id, load);
    setUsageBlockLoading(id, true);
    updateUsageRefresh();
    return load;
  }

  // Shows what is known at once, then refreshes the providers whose report is
  // older than a minute (all of them when forced). A provider that is already
  // refreshing keeps its query: its answer is the fresh one.
  function refreshUsage(force = false) {
    if (usageSnapshot) {
      if (force) usageForceQueued = true;
      return usageSnapshot;
    }
    const run = (async () => {
      const list = document.getElementById("usage-list");
      const spinner = setTimeout(() => {
        if (!list?.querySelector("[data-usage-provider]")) setUsageLoading(true);
      }, 250);
      let snapshot = null;
      try {
        snapshot = await window.YAAM?.getUsage?.({ snapshot: true });
      } catch {
        snapshot = null;
      } finally {
        clearTimeout(spinner);
        setUsageLoading(false);
      }
      if (!snapshot?.ok || !Array.isArray(snapshot.providers)) {
        showUsageFailure();
        return;
      }
      const providers = snapshot.providers.filter(item => item && typeof item.id === "string");
      const ids = providers.map(item => item.id);
      if (snapshot.snapshot !== true) {
        // An older main process answered with every provider's fresh report.
        const now = Date.now();
        for (const item of providers) usageEntries.set(item.id, { ...item, fetchedAt: now });
        syncUsageBlocks(ids);
        return;
      }
      if (Number.isFinite(snapshot.maxAgeMs) && snapshot.maxAgeMs > 0) usageMaxAge = snapshot.maxAgeMs;
      for (const item of providers) {
        const shown = usageEntries.get(item.id);
        if (!item.pending && Number.isFinite(item.fetchedAt) && !(shown?.fetchedAt > item.fetchedAt)) {
          usageEntries.set(item.id, item);
        }
      }
      syncUsageBlocks(ids);
      const forced = force || usageForceQueued;
      usageForceQueued = false;
      const now = Date.now();
      for (const item of providers) {
        const shown = usageEntries.get(item.id);
        const stale = !shown || !Number.isFinite(shown.fetchedAt) || now - shown.fetchedAt >= usageMaxAge;
        if (forced || stale || item.loading) loadUsageProvider(item.id, forced);
      }
    })().finally(() => {
      usageSnapshot = null;
      updateUsageRefresh();
      if (usageForceQueued) refreshUsage(true);
    });
    usageSnapshot = run;
    updateUsageRefresh();
    return run;
  }

  function usageVisible() {
    const view = document.getElementById("usage-view");
    return Boolean(view && !view.classList.contains("hidden") && document.visibilityState !== "hidden");
  }

  function usageDue() {
    const now = Date.now();
    if (!usageEntries.size) return true;
    return [...usageEntries.values()].some(entry => !usageLoads.has(entry.id) &&
      (!Number.isFinite(entry.fetchedAt) || now - entry.fetchedAt >= usageMaxAge));
  }

  const kbView = document.getElementById("kb-view");
  window.YAAMProjectSections.create({
    onFocus: updateTitle,
    onVisibility(name, visible) {
      if (name === "chat") {
        if (visible) window.YAAMChat?.show();
        else window.YAAMChat?.hide();
      }
      if (name === "code") {
        if (visible) void window.YAAMCode?.show();
        else window.YAAMCode?.hide();
      }
      if (name === "connections") window.YAAMConnections?.setVisible(visible);
      if (name === "usage" && visible) refreshUsage();
      if (name === "kb" && visible) renderKnowledgeBase();
      if (name === "workflow") {
        if (visible) {
          applyView();
          if (edgesNeedRender) renderEdges();
        } else hideMenus();
      }
    },
  });
  // Close the project and return to the home page. The main process runs
  // the same steps as File › Close project: it asks about unsaved workflow
  // changes and code files, stops the chats, then loads the home page.
  const navCloseProject = document.getElementById("nav-close-project");
  if (navCloseProject) navCloseProject.title = t("Close project");
  navCloseProject?.addEventListener("click", (event) => {
    event.preventDefault();
    void window.YAAM?.closeProject?.();
  });
  let kbToken = 0;

  async function renderKnowledgeBase() {
    const list = document.getElementById("kb-list");
    const empty = document.getElementById("kb-empty");
    const error = document.getElementById("kb-error");
    if (!list) return;
    const token = ++kbToken;
    const result = await window.YAAM?.listKnowledgeBase?.();
    if (token !== kbToken) return;
    const resources = (Array.isArray(result?.resources) ? result.resources : [])
      .filter((item) => item?.source !== "codebase");
    const failed = !result?.ok;
    error?.classList.toggle("hidden", !failed);
    if (error) {
      error.textContent = failed ? t("Could not load the knowledge base.") : "";
    }
    const hasItems = !failed && resources.length > 0;
    empty?.classList.toggle("hidden", hasItems || failed);
    const layout = list.parentElement;
    if (layout?.classList.contains("kb-explorer-layout")) {
      layout.classList.toggle("hidden", !hasItems);
    }
    list.classList.toggle("hidden", !hasItems);
    if (!hasItems) {
      list.replaceChildren();
      layout?.querySelectorAll(".kb-explorer-add").forEach((el) => el.remove());
      return;
    }
    renderKbExplorer(list, {
      resources,
      mode: "browse",
      onAdd: () => openKbTypeDialog(),
      onFolderMenu: (event, item) => showKbFolderMenu(event, item),
      onMoveFile: (from, toDir, kind) => moveKbItem(from, toDir, kind),
      onOpenFile: (item) => {
        if (isKbMarkdownFile(item)) openKbEditor(item, "preview");
        else if (isKbExternalFile(item)) void openKbFileExternally(item);
      },
      onFindSkills: () => { void openSkillSearchDialog(); },
    });
    markKbOpenRow(kbEditorPath);
  }

  function markKbOpenRow(rel) {
    document.querySelectorAll(".kb-explorer-row.is-disk-file").forEach((row) => {
      row.classList.toggle("is-kb-open", Boolean(rel) && row.dataset.kbPath === rel);
    });
  }

  function closeKbEditor() {
    ++kbEditorRequest;
    ++kbEditorSaveRequest;
    kbEditorPath = "";
    kbEditorOriginal = "";
    kbEditorWriting = false;
    updateKbEditorSaveButton();
    if (kbEditorText) kbEditorText.value = "";
    kbEditorPreview?.replaceChildren();
    kbEditor?.classList.add("hidden");
    kbEditor?.classList.remove("flex");
    kbEditorDivider?.classList.add("hidden");
    markKbOpenRow("");
    hideSaveFeedback(kbEditorSaved);
  }

  function isKbMarkdownFile(item) {
    return item?.kind === "file" && /\.md$/i.test(String(item.path || item.name || ""));
  }

  // An imported PDF or audio file: opened with the system application.
  function isKbExternalFile(item) {
    return item?.kind === "file" && typeof kbFileType === "function" && ["pdf", "audio"].includes(kbFileType(item));
  }

  function setKbEditorMode(mode, { focus = true } = {}) {
    if (!kbEditorPath || !["preview", "edit"].includes(mode)) return;
    kbEditorMode = mode;
    const preview = mode === "preview";
    kbEditor.dataset.mode = mode;
    kbEditorText?.classList.toggle("hidden", preview);
    kbEditorActions?.classList.toggle("hidden", preview);
    kbEditorPreview?.classList.toggle("hidden", !preview);
    kbEditorModePreview?.setAttribute("aria-pressed", String(preview));
    kbEditorModeEdit?.setAttribute("aria-pressed", String(!preview));
    if (preview && kbEditorPreview) {
      // Preview the current buffer; switching modes never writes to disk or
      // discards edits. Markdown, highlighting and math share the chat renderer.
      kbEditorPreview.innerHTML = renderMarkdown(kbEditorText?.value || "", { hideFrontmatter: true });
      // Native output bridges resolve relative paths from the project root.
      // Markdown links instead start beside this document in the KB folder.
      const directory = kbEditorPath.replace(/\\/g, "/").split("/").slice(0, -1).join("/");
      for (const attribute of ["data-output-link", "data-output-path", "data-preview-path"]) {
        for (const node of kbEditorPreview.querySelectorAll(`[${attribute}]`)) {
          const target = node.getAttribute(attribute);
          if (target && !/^(?:[a-z][a-z0-9+.-]*:|[\\/]|~[\\/])/i.test(target)) {
            node.setAttribute(attribute, `kb/${directory ? `${directory}/` : ""}${target.replace(/\\/g, "/")}`);
          }
        }
      }
    }
    if (focus) (preview ? kbEditorPreview : kbEditorText)?.focus({ preventScroll: true });
  }

  async function openKbEditor(item, mode = "preview") {
    const rel = String(item?.path || item?.name || "").trim();
    if (!isKbMarkdownFile(item)) return;
    const request = ++kbEditorRequest;
    // Reuse an open document, including its unsaved buffer. A second read could
    // otherwise overwrite edits typed while that read is in flight.
    if (rel === kbEditorPath) {
      setKbEditorMode(mode);
      return;
    }
    let result;
    try { result = await window.YAAM?.readKbFile?.(rel); }
    catch { result = { ok: false, errorKey: "Could not open the file." }; }
    if (request !== kbEditorRequest) return;
    if (!result?.ok) {
      await window.YAAM?.showError?.(
        "Knowledge Base",
        result?.errorKey || "Could not open the file."
      );
      return;
    }
    kbEditorPath = result.path || rel;
    ++kbEditorSaveRequest;
    kbEditorWriting = false;
    updateKbEditorSaveButton();
    if (kbEditorTitle) kbEditorTitle.textContent = kbEditorPath.split("/").pop() || kbEditorPath;
    kbEditorOriginal = typeof result.content === "string" ? result.content : "";
    if (kbEditorText) kbEditorText.value = kbEditorOriginal;
    hideSaveFeedback(kbEditorSaved);
    kbEditor?.classList.remove("hidden");
    kbEditor?.classList.add("flex");
    kbEditorDivider?.classList.remove("hidden");
    markKbOpenRow(kbEditorPath);
    setKbEditorMode(mode);
    if (kbEditorPreview) kbEditorPreview.scrollTop = 0;
  }

  async function saveKbEditor() {
    if (!kbEditorPath || !kbEditorText || kbEditorMode !== "edit" || kbEditorWriting || kbEditorMutations) return false;
    const path = kbEditorPath, content = kbEditorText.value;
    const request = ++kbEditorSaveRequest;
    kbEditorWriting = true;
    updateKbEditorSaveButton();
    hideSaveFeedback(kbEditorSaved);
    let result;
    try { result = await queueKbFileOperation(() => window.YAAM?.writeKbFile?.(path, content)); }
    catch { result = { ok: false, errorKey: "Could not write the file." }; }
    if (request !== kbEditorSaveRequest || path !== kbEditorPath) return Boolean(result?.ok);
    kbEditorWriting = false;
    updateKbEditorSaveButton();
    if (!result?.ok) {
      await window.YAAM?.showError?.(
        "Knowledge Base",
        result?.errorKey || "Could not write the file."
      );
      return false;
    }
    kbEditorOriginal = content;
    if (kbEditorText.value === content) showSaveFeedback(kbEditorSaved);
    return true;
  }

  let kbFolderTarget = null;
  let kbFolderNameMode = "create";
  let kbFolderRenameFrom = "";

  function queueKbFileOperation(operation) {
    // A save must finish before a rename/move/delete reaches the filesystem;
    // otherwise a delayed write could recreate the old file after the move.
    const pending = kbFileOperations.catch(() => {}).then(operation);
    kbFileOperations = pending;
    return pending;
  }

  function updateKbEditorSaveButton() {
    if (kbEditorSave) kbEditorSave.disabled = kbEditorWriting || kbEditorMutations > 0;
  }

  async function mutateKbFile(operation) {
    ++kbEditorMutations;
    updateKbEditorSaveButton();
    try { return await queueKbFileOperation(operation); }
    finally {
      --kbEditorMutations;
      updateKbEditorSaveButton();
    }
  }

  function retargetKbEditorPath(from, to) {
    ++kbEditorRequest;
    if (!kbEditorPath || !to || (kbEditorPath !== from && !kbEditorPath.startsWith(`${from}/`))) return;
    ++kbEditorSaveRequest;
    kbEditorWriting = false;
    updateKbEditorSaveButton();
    kbEditorPath = `${to}${kbEditorPath.slice(from.length)}`;
    if (kbEditorTitle) kbEditorTitle.textContent = kbEditorPath.split("/").pop() || kbEditorPath;
    hideSaveFeedback(kbEditorSaved);
    setKbEditorMode(kbEditorMode, { focus: false });
    markKbOpenRow(kbEditorPath);
  }

  async function moveKbItem(from, toDir, kind = "file") {
    const isFolder = kind === "folder";
    if (toDir === "__mcp__") {
      await window.YAAM?.showError?.(
        "Knowledge Base",
        isFolder ? "Cannot move folders into MCP." : "Cannot move files into MCP."
      );
      return;
    }
    if (toDir === "__self__") {
      await window.YAAM?.showError?.(
        "Knowledge Base",
        "Cannot move a folder into itself."
      );
      return;
    }
    const result = await mutateKbFile(() => isFolder
      ? window.YAAM?.moveKbFolder?.(from, toDir)
      : window.YAAM?.moveKbFile?.(from, toDir));
    if (!result?.ok) {
      await window.YAAM?.showError?.(
        "Knowledge Base",
        result?.errorKey ||
          (isFolder ? "Could not move the folder." : "Could not move the file.")
      );
      return;
    }
    retargetKbEditorPath(from, result.path);
    await renderKnowledgeBase();
  }

  let skillSearchRequest = 0;

  function fillSkillSearchList(paths) {
    const list = document.getElementById("kb-skills-list");
    if (!list) return;
    list.replaceChildren();
    for (const filePath of paths) {
      const row = document.createElement("li");
      row.className = "kb-skills-item";
      const pathEl = document.createElement("span");
      pathEl.className = "kb-skills-path";
      pathEl.textContent = filePath;
      const show = document.createElement("button");
      show.type = "button";
      show.className = "hover-relief font-medium kb-skills-show";
      show.setAttribute("data-i18n", "Show");
      show.textContent = t("Show");
      show.addEventListener("click", async () => {
        const shown = await window.YAAM?.showSkillFile?.(filePath);
        if (!shown?.ok) {
          await window.YAAM?.showError?.(
            "SKILLS",
            shown?.errorKey || "Could not show the file."
          );
        }
      });
      row.append(pathEl, show);
      list.append(row);
    }
  }

  async function openSkillSearchDialog() {
    const dialog = document.getElementById("kb-skills-dialog");
    const empty = document.getElementById("kb-skills-empty");
    const status = document.getElementById("kb-skills-status");
    const list = document.getElementById("kb-skills-list");
    if (!dialog || !list) return;
    const request = ++skillSearchRequest;
    list.replaceChildren();
    empty?.classList.add("hidden");
    if (status) {
      status.textContent = t("Searching for SKILL.md files...");
      status.classList.remove("hidden");
    }
    if (!dialog.open) dialog.showModal();
    if (typeof applyI18n === "function") applyI18n();
    let result;
    try { result = await window.YAAM?.findSkillFiles?.(); }
    catch { result = { ok: false, paths: [], errorKey: "Could not search for SKILL.md files." }; }
    if (request !== skillSearchRequest || !dialog.open) return;
    const paths = Array.isArray(result?.paths) ? result.paths : [];
    if (!result?.ok) {
      if (status) {
        status.textContent = t(result?.errorKey || "Could not search for SKILL.md files.");
        status.classList.remove("hidden");
      }
      empty?.classList.add("hidden");
      return;
    }
    status?.classList.add("hidden");
    if (!paths.length) {
      empty?.classList.remove("hidden");
      fillSkillSearchList([]);
      return;
    }
    empty?.classList.add("hidden");
    fillSkillSearchList(paths);
    if (typeof applyI18n === "function") applyI18n();
  }

  document.getElementById("kb-skills-close")?.addEventListener("click", () => {
    skillSearchRequest += 1;
    document.getElementById("kb-skills-dialog")?.close();
  });
  document.getElementById("kb-skills-dialog")?.addEventListener("close", () => {
    skillSearchRequest += 1;
  });

  function showKbFolderMenu(event, item) {
    kbFolderTarget = item;
    hideMenus();
    const el = document.getElementById("kb-folder-menu");
    if (!el) return;
    const markdown = isKbMarkdownFile(item);
    const locked = typeof kbIsSkillsFolder === "function" && kbIsSkillsFolder(item);
    document.getElementById("kb-file-view")?.classList.toggle("hidden", !markdown);
    document.getElementById("kb-file-edit")?.classList.toggle("hidden", !markdown);
    document.getElementById("kb-file-open")?.classList.toggle("hidden", !isKbExternalFile(item));
    document.getElementById("kb-folder-rename")?.classList.toggle("hidden", locked);
    document.getElementById("kb-folder-delete")?.classList.toggle("hidden", locked);
    if (locked && !markdown) return;
    placeMenu(el, event);
  }

  for (const [id, mode] of [["kb-file-view", "preview"], ["kb-file-edit", "edit"]]) {
    document.getElementById(id)?.addEventListener("click", event => {
      event.preventDefault();
      hideMenus();
      const item = kbFolderTarget;
      kbFolderTarget = null;
      if (isKbMarkdownFile(item)) openKbEditor(item, mode);
    });
  }

  document.getElementById("kb-file-open")?.addEventListener("click", (event) => {
    event.preventDefault();
    hideMenus();
    const item = kbFolderTarget;
    kbFolderTarget = null;
    if (isKbExternalFile(item)) void openKbFileExternally(item);
  });

  function openKbTypeDialog() {
    const dialog = document.getElementById("kb-type-dialog");
    if (!dialog) return;
    dialog.showModal();
    if (typeof applyI18n === "function") applyI18n();
  }

  function setKbFolderNameError(message) {
    const error = document.getElementById("kb-folder-name-error");
    if (!error) return;
    if (!message) {
      error.textContent = "";
      error.classList.add("hidden");
      return;
    }
    error.textContent = message;
    error.classList.remove("hidden");
  }

  function setKbFolderNameConfirmLabel(key) {
    const btn = document.getElementById("kb-folder-name-confirm");
    if (!btn) return;
    btn.setAttribute("data-i18n", key);
    btn.textContent = t(key);
  }

  function openKbFolderNameDialog() {
    const dialog = document.getElementById("kb-folder-name-dialog");
    const input = document.getElementById("kb-folder-name-input");
    if (!dialog || !input) return;
    document.getElementById("kb-type-dialog")?.close();
    kbFolderNameMode = "create";
    kbFolderRenameFrom = "";
    setKbFolderNameConfirmLabel("Create");
    input.value = "";
    setKbFolderNameError("");
    dialog.showModal();
    input.focus();
    input.select();
    if (typeof applyI18n === "function") applyI18n();
  }

  function openKbFolderRenameDialog(name, mode = "rename") {
    const dialog = document.getElementById("kb-folder-name-dialog");
    const input = document.getElementById("kb-folder-name-input");
    if (!dialog || !input) return;
    kbFolderNameMode = mode;
    kbFolderRenameFrom = name;
    setKbFolderNameConfirmLabel("Rename");
    const base = name.split("/").pop() || name;
    const shown =
      mode === "rename-file" && base.toLowerCase().endsWith(".md")
        ? base.slice(0, -3)
        : base;
    input.value = shown;
    setKbFolderNameError("");
    dialog.showModal();
    input.focus();
    input.select();
    if (typeof applyI18n === "function") applyI18n();
  }

  function retargetAgentKbFolder(from, to) {
    for (const node of world.querySelectorAll(".workflow-node")) {
      const items = parseAgentKb(node.dataset.kb || node.dataset.mcps);
      let changed = false;
      for (const item of items) {
        if (item.kind === "folder" && item.name === from) {
          item.name = to;
          changed = true;
        }
      }
      if (changed) {
        setAgentKb(node, items);
        setDirty(true);
      }
    }
  }

  async function confirmKbFolderName() {
    const input = document.getElementById("kb-folder-name-input");
    const name = (input?.value || "").trim();
    if (!name) {
      setKbFolderNameError(t("The name is not a valid folder name."));
      input?.focus();
      return;
    }
    if (name.toLowerCase() === "mcp") {
      setKbFolderNameError(t("MCP cannot be used as a folder name."));
      input?.focus();
      return;
    }
    if (name.toLowerCase() === "skills") {
      setKbFolderNameError(t("SKILLS cannot be used as a folder name."));
      input?.focus();
      return;
    }
    let result;
    if (kbFolderNameMode === "rename" || kbFolderNameMode === "rename-file") {
      const from = kbFolderRenameFrom;
      if (!from) return;
      const isFile = kbFolderNameMode === "rename-file";
      result = await mutateKbFile(() => isFile
        ? window.YAAM?.renameKbFile?.(from, name)
        : window.YAAM?.renameKbFolder?.(from, name));
      if (!result?.ok) {
        setKbFolderNameError(
          t(
            result?.errorKey ||
              (isFile ? "Could not rename the file." : "Could not rename the folder.")
          )
        );
        input?.focus();
        return;
      }
      const fromName = from.split("/").pop() || from;
      const toName = result.name || name;
      retargetKbEditorPath(from, result.path);
      if (fromName !== toName) retargetAgentKbFolder(fromName, toName);
    } else {
      result = await window.YAAM?.createKbFolder?.(name);
      if (!result?.ok) {
        setKbFolderNameError(
          t(result?.errorKey || "Could not create the folder.")
        );
        input?.focus();
        return;
      }
    }
    document.getElementById("kb-folder-name-dialog")?.close();
    await renderKnowledgeBase();
  }

  document.getElementById("kb-folder-rename")?.addEventListener("click", (event) => {
    event.preventDefault();
    hideMenus();
    const item = kbFolderTarget;
    kbFolderTarget = null;
    const rel = item?.path || item?.name;
    if (!rel || String(item?.name).toLowerCase() === "mcp") return;
    if (typeof kbIsSkillsFolder === "function" && kbIsSkillsFolder(item)) return;
    if (item.kind === "file") {
      openKbFolderRenameDialog(rel, "rename-file");
      return;
    }
    openKbFolderRenameDialog(rel, "rename");
  });

  document.getElementById("kb-folder-delete")?.addEventListener("click", async (event) => {
    event.preventDefault();
    hideMenus();
    const item = kbFolderTarget;
    kbFolderTarget = null;
    const rel = item?.path || item?.name;
    if (!rel || String(item?.name).toLowerCase() === "mcp") return;
    if (typeof kbIsSkillsFolder === "function" && kbIsSkillsFolder(item)) return;
    const isFile = item.kind === "file";
    const label = isFile ? item.label || item.name : item.name;
    const ok = await window.YAAM?.confirm?.(
      "Delete",
      isFile
        ? t("Delete file {name}?", { name: label })
        : t("Delete folder {name} and its contents?", { name: label })
    );
    if (!ok) return;
    const result = await mutateKbFile(() => isFile
      ? window.YAAM?.deleteKbFile?.(rel)
      : window.YAAM?.deleteKbFolder?.(rel));
    if (!result?.ok) {
      await window.YAAM?.showError?.(
        "Delete",
        result?.errorKey ||
          (isFile ? "Could not delete the file." : "Could not delete the folder.")
      );
      return;
    }
    if (
      kbEditorPath &&
      (kbEditorPath === rel || kbEditorPath.startsWith(`${rel}/`))
    ) {
      closeKbEditor();
    } else ++kbEditorRequest;
    await renderKnowledgeBase();
  });

  window.YAAM?.onKbChanged?.(() => {
    if (!kbView?.classList.contains("hidden")) renderKnowledgeBase();
  });

  document.getElementById("kb-type-folder")?.addEventListener("click", (event) => {
    event.preventDefault();
    openKbFolderNameDialog();
  });
  document.getElementById("kb-type-markdown")?.addEventListener("click", (event) => {
    event.preventDefault();
    openKbFileDialog();
  });
  document.getElementById("kb-type-import")?.addEventListener("click", (event) => {
    event.preventDefault();
    void importKbFiles();
  });

  function setKbNotice(message) {
    const notice = document.getElementById("kb-notice");
    if (!notice) return;
    notice.textContent = message || "";
    notice.classList.toggle("hidden", !message);
  }

  // The native picker offers Markdown, PDF and M4A audio; the main process
  // copies the choice into the kb folder and names what it had to refuse.
  async function importKbFiles() {
    document.getElementById("kb-type-dialog")?.close();
    setKbNotice("");
    const result = await window.YAAM?.importKbFiles?.();
    if (!result || result.canceled) return;
    await renderKnowledgeBase();
    if (!result.ok) {
      setKbNotice(t(result.errorKey || "Could not import the files."));
      return;
    }
    const rejected = Array.isArray(result.rejected) ? result.rejected : [];
    if (rejected.length) {
      const names = rejected.map((item) => String(item?.name || "")).filter(Boolean).join(", ");
      setKbNotice(`${t("Some files were not imported: {names}", { names })} ${t("Only Markdown (.md), PDF (.pdf) and M4A audio (.m4a) files can be imported.")}`);
    }
  }

  // Imported PDF and audio files have no editor here: the system application opens them.
  async function openKbFileExternally(item) {
    const result = await window.YAAM?.openKbFile?.(item?.path || item?.name || "");
    if (result && !result.ok) setKbNotice(t(result.errorKey || "Could not open the file."));
  }

  let pendingKbDocType = DEFAULT_KB_DOC_TYPE;

  function closeKbFileKindMenu() {
    const menuEl = document.getElementById("kb-file-kind-menu");
    const button = document.getElementById("kb-file-kind-button");
    menuEl?.classList.add("hidden");
    button?.setAttribute("aria-expanded", "false");
  }

  function setKbFileKindPicker(kind) {
    pendingKbDocType = KB_DOC_TYPES.includes(kind) ? kind : DEFAULT_KB_DOC_TYPE;
    const light = document.getElementById("kb-file-kind-light");
    const label = document.getElementById("kb-file-kind-label");
    if (light) light.dataset.kind = pendingKbDocType;
    if (label) { label.dataset.i18n = pendingKbDocType; label.textContent = t(pendingKbDocType); }
    const menuEl = document.getElementById("kb-file-kind-menu");
    if (!menuEl) return;
    for (const option of menuEl.querySelectorAll(".agent-role-option")) {
      option.classList.toggle("is-current", option.dataset.kind === pendingKbDocType);
    }
  }

  function fillKbFileKindMenu() {
    const menuEl = document.getElementById("kb-file-kind-menu");
    if (!menuEl) return;
    menuEl.innerHTML = "";
    for (const kind of KB_DOC_TYPES) {
      const option = document.createElement("button");
      option.type = "button";
      option.className = "agent-role-option";
      option.dataset.kind = kind;
      option.setAttribute("role", "option");
      const light = document.createElement("span");
      light.className = "kb-kind-light";
      light.dataset.kind = kind;
      const label = document.createElement("span");
      label.textContent = t(kind);
      option.append(light, label);
      option.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        setKbFileKindPicker(kind);
        closeKbFileKindMenu();
      });
      menuEl.append(option);
    }
  }

  function setKbFileNameError(message) {
    const error = document.getElementById("kb-file-name-error");
    if (!error) return;
    if (!message) {
      error.textContent = "";
      error.classList.add("hidden");
      return;
    }
    error.textContent = message;
    error.classList.remove("hidden");
  }

  function openKbFileDialog() {
    const dialog = document.getElementById("kb-file-dialog");
    const input = document.getElementById("kb-file-name-input");
    if (!dialog || !input) return;
    document.getElementById("kb-type-dialog")?.close();
    input.value = "";
    setKbFileNameError("");
    fillKbFileKindMenu();
    setKbFileKindPicker(DEFAULT_KB_DOC_TYPE);
    closeKbFileKindMenu();
    dialog.showModal();
    input.focus();
    input.select();
    if (typeof applyI18n === "function") applyI18n();
  }

  async function confirmKbFile() {
    const input = document.getElementById("kb-file-name-input");
    const name = (input?.value || "").trim();
    if (!name) {
      setKbFileNameError(t("The name is not a valid file name."));
      input?.focus();
      return;
    }
    const result = await window.YAAM?.createKbFile?.(name, pendingKbDocType);
    if (!result?.ok) {
      setKbFileNameError(t(result?.errorKey || "Could not create the file."));
      input?.focus();
      return;
    }
    document.getElementById("kb-file-dialog")?.close();
    await renderKnowledgeBase();
  }

  document.getElementById("kb-file-kind-button")?.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    const menuEl = document.getElementById("kb-file-kind-menu");
    const button = document.getElementById("kb-file-kind-button");
    if (!menuEl || !button) return;
    const open = menuEl.classList.contains("hidden");
    if (open) {
      fillKbFileKindMenu();
      setKbFileKindPicker(pendingKbDocType);
      menuEl.classList.remove("hidden");
      button.setAttribute("aria-expanded", "true");
    } else {
      closeKbFileKindMenu();
    }
  });
  document.getElementById("kb-file-cancel")?.addEventListener("click", () => {
    closeKbFileKindMenu();
    document.getElementById("kb-file-dialog")?.close();
  });
  document.getElementById("kb-file-confirm")?.addEventListener("click", () => {
    confirmKbFile();
  });
  document.getElementById("kb-file-name-input")?.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      confirmKbFile();
    }
  });
  document.getElementById("kb-folder-name-cancel")?.addEventListener("click", () => {
    document.getElementById("kb-folder-name-dialog")?.close();
  });
  document.getElementById("kb-folder-name-confirm")?.addEventListener("click", () => {
    confirmKbFolderName();
  });
  document.getElementById("kb-folder-name-input")?.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      confirmKbFolderName();
    }
  });

  document.getElementById("usage-refresh")?.addEventListener("click", () => {
    void refreshUsage(true);
  });
  // Only a visible Usage page refreshes: hidden pages and windows start no CLI.
  setInterval(() => {
    if (usageVisible() && usageDue()) void refreshUsage(false);
  }, USAGE_POLL_MS);
  document.addEventListener("visibilitychange", () => {
    if (usageVisible() && usageDue()) void refreshUsage(false);
  });
  window.YAAM?.onConnectorsChanged?.(() => {
    if (usageVisible()) void refreshUsage(false);
  });
}
