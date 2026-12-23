// Mobile-first, read-only CalDAV preview panel. No writes, storage, IDB or background requests.
import { discoverCaldav, readVtodoReport } from "./caldav.mjs";
const MAX_RENDER = 100;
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
export function mountCaldavPreview(container) {
  if (!container?.append) throw new TypeError("mountCaldavPreview requires a container element");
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
  let generation = 0, busy = false, session = null, calendars = [], request = null;
  function resetSelect() { calendars = []; placeholder(); previewButton.disabled = true; }
  function clearPreview() { list.replaceChildren(); list.hidden = true; summaryLine.textContent = ""; }
  function setBusy(value) {
    busy = value;
    if (!value) request = null;
    endpoint.disabled = username.disabled = password.disabled = value;
    discoverButton.disabled = value;
    previewButton.disabled = value || calendars.length === 0 || !session;
    select.disabled = value || calendars.length === 0 || !session;
  }
  function readAuth() {
    if (!!username.value !== !!password.value) throw new Error("Enter both username and password, or leave both empty.");
    return username.value ? { username: username.value, password: password.value } : {};
  }
  function resetPanel(keepFields) {
    request?.abort();
    generation += 1; busy = false; session = null; calendars = [];
    placeholder(); setBusy(false);
    clearPreview(); status.textContent = ""; errorLine.textContent = ""; password.value = "";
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
    try {
      const result = await discoverCaldav({ endpoint: endpoint.value.trim(), ...auth, signal: request.signal });
      if (myGeneration !== generation || !details.open) return;
      calendars = result.vtodoCollections.slice();
      session = { endpoint: result.endpoint, ...auth };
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
    const myGeneration = ++generation;
    errorLine.textContent = "";
    status.textContent = "Reading VTODO previews…";
    setBusy(true);
    request = new AbortController();
    try {
      const result = await readVtodoReport({
        endpoint: session.endpoint, collection: select.value, username: session.username, password: session.password,
        signal: request.signal,
      });
      if (myGeneration !== generation || !details.open) return;
      renderResult(result); status.textContent = "Preview loaded."; setBusy(false);
    } catch (error) {
      if (myGeneration !== generation || !details.open) return;
      errorLine.textContent = formatError(error, "Preview"); status.textContent = "";
      setBusy(false);
    }
  }
  form.addEventListener("submit", discover);
  for (const input of [endpoint, username, password]) input.addEventListener("input", () => {
    session = null; resetSelect(); clearPreview(); status.textContent = ""; errorLine.textContent = "";
  });
  select.addEventListener("change", () => { clearPreview(); status.textContent = ""; errorLine.textContent = ""; });
  previewButton.addEventListener("click", preview);
  resetButton.addEventListener("click", () => resetPanel(false));
  details.addEventListener("toggle", () => { if (!details.open) resetPanel(true); });
  return details;
}
