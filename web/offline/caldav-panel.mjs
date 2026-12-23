// Mobile-first, read-only CalDAV preview panel with optional manual sync confirmation.
// No writes, storage, IDB or background requests. Sync work is delegated to injected callbacks.
import { discoverCaldav, readVtodoReport } from "./caldav.mjs";
const MAX_RENDER = 100;
const SYNC_COUNT_KEYS = ["completed", "partial", "conflict", "skip", "pending", "error"];
let nextId = 0;
const make = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};
const field = (labelText, input, id) => {
  const label = make("label", "caldav-label", labelText);
  label.htmlFor = id; input.id = id;
  const wrap = make("div", "caldav-field");
  wrap.append(label, input);
  return wrap;
};
function formatError(error, action) {
  if (error?.code === "unauthorized") return `${action} failed: 401 Unauthorized. Check the username and password.`;
  if (error?.code === "network-or-cors") return `${action} failed: network or CORS error. Check the connection and the server's allowed origin.`;
  return `${action} failed: ${error?.message || "unknown error"}`;
}
function readSyncCounts(result) {
  if (!result || typeof result !== "object" || Array.isArray(result)) return null;
  const source = result.counts === undefined ? result : result.counts;
  if (!source || typeof source !== "object" || Array.isArray(source)) return null;
  const counts = {};
  let found = 0;
  for (const key of SYNC_COUNT_KEYS) {
    let value = source[key];
    if (value === undefined && key === "skip") value = source.skipped;
    if (value === undefined) { counts[key] = 0; continue; }
    if (!Number.isSafeInteger(value) || value < 0) return null;
    counts[key] = value; found += 1;
  }
  return found > 0 ? counts : null;
}
export function mountCaldavPreview(container, options = {}) {
  if (!container?.append) throw new TypeError("mountCaldavPreview requires a container element");
  const onSync = typeof options?.onSync === "function" ? options.onSync : null;
  const prefix = `caldav-panel-${++nextId}`;
  const details = make("details", "caldav-panel");
  const body = make("div", "caldav-body");
  details.append(make("summary", "caldav-summary", "CalDAV preview"), body);
  const form = make("form", "caldav-form");
  form.noValidate = true;
  const endpoint = make("input", "caldav-endpoint");
  Object.assign(endpoint, { type: "url", inputMode: "url", autocomplete: "off", placeholder: "https://example.test/dav/", spellcheck: false });
  const username = make("input", "caldav-username");
  Object.assign(username, { type: "text", autocomplete: "off", spellcheck: false });
  const password = make("input", "caldav-password");
  Object.assign(password, { type: "password", autocomplete: "off" });
  form.append(field("CalDAV endpoint", endpoint, `${prefix}-endpoint`),
    field("Username (optional)", username, `${prefix}-username`), field("Password (optional)", password, `${prefix}-password`));
  const actions = make("div", "caldav-actions");
  const discoverButton = make("button", "caldav-discover", "Discover calendars");
  discoverButton.type = "submit";
  const previewButton = make("button", "caldav-preview", "Preview tasks");
  previewButton.type = "button";
  const resetButton = make("button", "caldav-reset", "Reset");
  resetButton.type = "button";
  actions.append(discoverButton, previewButton, resetButton);
  form.append(actions);
  const selectLabel = make("label", "caldav-label", "VTODO calendar");
  const select = make("select", "caldav-calendar");
  select.id = `${prefix}-calendar`;
  selectLabel.htmlFor = select.id;
  const selectWrap = make("div", "caldav-field");
  selectWrap.append(selectLabel, select);
  const status = make("p", "caldav-status", "");
  status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");
  const errorLine = make("p", "caldav-error", "");
  errorLine.setAttribute("role", "alert");
  const summaryLine = make("p", "caldav-summary-line", "");
  const list = make("ul", "caldav-preview-list");
  body.append(form, selectWrap, status, errorLine, summaryLine, list);

  let syncSection = null, syncTarget = null, syncConfirm = null;
  let syncStatus = null, syncResult = null, syncError = null;
  if (onSync) {
    syncSection = make("div", "caldav-field caldav-sync");
    syncSection.hidden = true;
    syncTarget = make("p", "caldav-sync-target", "");
    syncConfirm = make("button", "caldav-sync-confirm", "Confirm manual sync");
    syncConfirm.type = "button";
    syncConfirm.disabled = true;
    syncStatus = make("p", "caldav-sync-status", "");
    syncStatus.setAttribute("role", "status");
    syncStatus.setAttribute("aria-live", "polite");
    syncResult = make("p", "caldav-sync-result", "");
    syncResult.setAttribute("role", "status");
    syncResult.setAttribute("aria-live", "polite");
    syncError = make("p", "caldav-error caldav-sync-error", "");
    syncError.setAttribute("role", "alert");
    syncSection.append(syncTarget, syncConfirm, syncStatus, syncResult, syncError);
  }

  function placeholder() {
    select.replaceChildren();
    const option = make("option", "", "Discover calendars first");
    option.value = "";
    select.append(option);
    select.disabled = true;
    previewButton.disabled = true;
  }
  placeholder();
  container.replaceChildren(details);
  let generation = 0, busy = false, session = null, calendars = [], request = null, previewInfo = null;
  function canConfirm() {
    return Boolean(onSync && !busy && session && previewInfo && previewInfo.session === session
      && select.value === previewInfo.selectedHref && calendars.includes(previewInfo.item));
  }
  function hideSync() {
    if (!syncSection) return;
    if (syncSection.isConnected) syncSection.remove();
    syncSection.hidden = true;
    syncTarget.textContent = "";
    syncStatus.textContent = "";
    syncResult.textContent = "";
    syncError.textContent = "";
    syncConfirm.disabled = true;
  }
  function showSync() {
    if (!onSync || !previewInfo) return;
    const { item, count } = previewInfo;
    const label = item.displayName?.trim() || item.href;
    syncTarget.textContent = `Chosen target: ${label} (${item.url}); ${count} previewed task(s).`;
    syncSection.hidden = false;
    if (!syncSection.isConnected) body.insertBefore(syncSection, list);
    syncConfirm.disabled = !canConfirm();
  }
  function resetSelect() { calendars = []; previewInfo = null; hideSync(); placeholder(); previewButton.disabled = true; }
  function clearPreview() {
    list.replaceChildren(); list.hidden = true; summaryLine.textContent = "";
    previewInfo = null; hideSync();
  }
  function setBusy(value) {
    busy = value;
    if (!value) request = null;
    endpoint.disabled = username.disabled = password.disabled = value;
    discoverButton.disabled = value;
    previewButton.disabled = value || calendars.length === 0 || !session;
    select.disabled = value || calendars.length === 0 || !session;
    if (syncConfirm) syncConfirm.disabled = value || !canConfirm();
  }
  function readAuth() {
    if (!!username.value !== !!password.value) throw new Error("Enter both username and password, or leave both empty.");
    return username.value ? { username: username.value, password: password.value } : {};
  }
  function resetPanel(keepFields) {
    request?.abort(); request = null;
    generation += 1; busy = false; session = null; calendars = [];
    placeholder(); clearPreview(); setBusy(false);
    status.textContent = ""; errorLine.textContent = ""; password.value = "";
    if (!keepFields) { endpoint.value = ""; username.value = ""; }
  }
  function renderResult(result) {
    const previews = result.items.filter((item) => item.preview);
    const shown = previews.slice(0, MAX_RENDER);
    list.replaceChildren();
    for (const item of shown) {
      const li = make("li", "caldav-item");
      li.append(make("span", "caldav-title", item.preview.summary || "(untitled)"), " — ",
        make("span", "caldav-state", item.preview.status || "NO STATUS"));
      list.append(li);
    }
    list.hidden = shown.length === 0;
    const hiddenCount = previews.length - shown.length;
    summaryLine.textContent = `Previewed ${previews.length} task(s); skipped ${result.skippedCount}.`
      + (hiddenCount > 0 ? ` Showing first ${shown.length}.` : "");
  }
  async function discover(event) {
    event.preventDefault();
    if (busy) return;
    let auth;
    try { auth = readAuth(); } catch (error) { errorLine.textContent = error.message; return; }
    const myGeneration = ++generation;
    resetSelect(); clearPreview(); errorLine.textContent = "";
    status.textContent = "Discovering calendars…";
    setBusy(true);
    request = new AbortController();
    const controller = request;
    try {
      const result = await discoverCaldav({ endpoint: endpoint.value.trim(), ...auth, signal: controller.signal });
      if (myGeneration !== generation || !details.open || controller.signal.aborted) return;
      calendars = result.vtodoCollections.slice();
      session = { endpoint: result.endpoint, principal: result.principalHref, ...auth };
      select.replaceChildren();
      for (const item of calendars) {
        const option = make("option", "", item.displayName?.trim() || item.href);
        option.value = item.href;
        select.append(option);
      }
      select.disabled = calendars.length === 0;
      status.textContent = `Found ${calendars.length} VTODO calendar(s).`;
      setBusy(false);
    } catch (error) {
      if (myGeneration !== generation || !details.open) return;
      session = null; resetSelect();
      errorLine.textContent = formatError(error, "Discovery"); status.textContent = "";
      setBusy(false);
    }
  }
  async function preview() {
    if (busy || !session || !select.value) return;
    const previewSession = session;
    const selectedHref = select.value;
    const selectedItem = calendars.find((item) => item.href === selectedHref);
    if (!selectedItem) return;
    const myGeneration = ++generation;
    errorLine.textContent = "";
    clearPreview();
    status.textContent = "Reading VTODO previews…";
    setBusy(true);
    request = new AbortController();
    const controller = request;
    try {
      const result = await readVtodoReport({
        endpoint: previewSession.endpoint, collection: selectedHref,
        username: previewSession.username, password: previewSession.password,
        signal: controller.signal,
      });
      if (myGeneration !== generation || !details.open || controller.signal.aborted) return;
      renderResult(result);
      if (onSync) {
        const count = result.items.filter((item) => item.preview).length;
        previewInfo = { session: previewSession, selectedHref, item: selectedItem, count };
        showSync();
      }
      status.textContent = "Preview loaded."; setBusy(false);
    } catch (error) {
      if (myGeneration !== generation || !details.open) return;
      errorLine.textContent = formatError(error, "Preview"); status.textContent = "";
      setBusy(false);
    }
  }
  async function confirmSync() {
    if (!onSync || busy || !canConfirm()) return;
    const target = previewInfo;
    const controller = new AbortController();
    const payload = {
      endpoint: target.session.endpoint,
      collection: target.item.url,
      name: target.item.displayName,
      principal: target.session.principal,
      username: target.session.username,
      password: target.session.password,
      signal: controller.signal,
    };
    const myGeneration = ++generation;
    request = controller;
    syncError.textContent = ""; syncResult.textContent = ""; syncStatus.textContent = "Running manual sync…";
    setBusy(true);
    try {
      const result = await onSync(payload);
      if (myGeneration !== generation || !details.open || controller.signal.aborted) return;
      const counts = readSyncCounts(result);
      if (!counts) {
        syncStatus.textContent = ""; syncResult.textContent = "";
        syncError.textContent = "Manual sync failed: invalid result; no counts reported.";
        setBusy(false);
        return;
      }
      syncStatus.textContent = "Manual sync finished.";
      syncResult.textContent = `completed ${counts.completed}; partial ${counts.partial}; conflict ${counts.conflict}; `
        + `skip ${counts.skip}; pending ${counts.pending}; error ${counts.error}.`;
      setBusy(false);
    } catch (error) {
      if (myGeneration !== generation || !details.open || controller.signal.aborted) return;
      syncStatus.textContent = ""; syncResult.textContent = "";
      syncError.textContent = formatError(error, "Manual sync");
      setBusy(false);
    }
  }
  form.addEventListener("submit", discover);
  for (const input of [endpoint, username, password]) input.addEventListener("input", () => {
    request?.abort(); request = null; generation += 1; busy = false;
    session = null; resetSelect(); clearPreview(); status.textContent = ""; errorLine.textContent = "";
    setBusy(false);
  });
  select.addEventListener("change", () => {
    request?.abort(); request = null; generation += 1; busy = false;
    clearPreview(); status.textContent = ""; errorLine.textContent = "";
    setBusy(false);
  });
  previewButton.addEventListener("click", preview);
  if (syncConfirm) syncConfirm.addEventListener("click", confirmSync);
  resetButton.addEventListener("click", () => resetPanel(false));
  details.addEventListener("toggle", () => { if (!details.open) resetPanel(true); });
  return details;
}
