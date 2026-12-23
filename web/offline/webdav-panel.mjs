// Optional, manual-only WebDAV write panel for an existing plaintext format-2 vault.
//
// No app, transport, storage, network or DOM-injection imports. The parent injects:
//   onInspect({ endpoint, username, password, signal })
//     -> { vaultId, lists: [{ id, name, eligibleCount }] }
//   onSync({ endpoint, username, password, vaultId, listId, signal })
//     -> { imported, uploaded, pending, skipped, status? }
// `status` is an optional explicit string and is shown next to the four required
// non-negative integer counts. Callbacks own all validation, vault compatibility
// checks and transport policy (insecure endpoints and downgrades are never offered).
// Username/password stay ephemeral in the inputs: closing or resetting clears the
// password, aborts work, and discards inspection/selection state. Editing endpoint
// or credentials invalidates the inspection. Selection and confirmation are two
// separate explicit steps after a separate explicit inspection.
const nextId = { value: 0 };
const make = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};
const field = (labelText, input, id) => {
  const label = make("label", "caldav-label webdav-label", labelText);
  label.htmlFor = id;
  input.id = id;
  const wrap = make("div", "caldav-field webdav-field");
  wrap.append(label, input);
  return wrap;
};
function formatError(error, action) {
  if (error?.code === "unauthorized") {
    return `${action} failed: 401 Unauthorized. Check the username and password.`;
  }
  if (error?.code === "network-or-cors") {
    return `${action} failed: network or CORS error. Check the connection and the server's allowed origin.`;
  }
  if (error?.code === "incompatible-vault") {
    return `${action} failed: incompatible vault; no changes were made and the vault was not downgraded or reinitialized.`;
  }
  return `${action} failed: ${error?.message || "unknown error"}`;
}
function readInspection(result) {
  if (!result || typeof result !== "object" || Array.isArray(result)) return null;
  if (typeof result.vaultId !== "string" || !result.vaultId.trim()) return null;
  if (!Array.isArray(result.lists)) return null;
  const seen = new Set();
  const lists = [];
  for (const item of result.lists) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    if (typeof item.id !== "string" || !item.id) return null;
    if (seen.has(item.id)) return null;
    if (typeof item.name !== "string") return null;
    if (!Number.isSafeInteger(item.eligibleCount) || item.eligibleCount < 0) return null;
    seen.add(item.id);
    lists.push({ id: item.id, name: item.name, eligibleCount: item.eligibleCount });
  }
  return { vaultId: result.vaultId, lists };
}
function readWriteResult(result) {
  if (!result || typeof result !== "object" || Array.isArray(result)) return null;
  const counts = {};
  for (const key of ["imported", "uploaded", "pending", "skipped"]) {
    const value = result[key];
    if (!Number.isSafeInteger(value) || value < 0) return null;
    counts[key] = value;
  }
  let status = "";
  if (result.status !== undefined) {
    if (typeof result.status !== "string") return null;
    status = result.status.trim();
  }
  return { ...counts, status };
}
export function mountWebdavPanel(container, options = {}) {
  if (!container?.append) throw new TypeError("mountWebdavPanel requires a container element");
  const onInspect = typeof options?.onInspect === "function" ? options.onInspect : null;
  const onSync = typeof options?.onSync === "function" ? options.onSync : null;
  if (!onInspect || !onSync) return null;

  const prefix = `webdav-panel-${nextId.value += 1}`;
  const details = make("details", "caldav-panel webdav-panel");
  const body = make("div", "caldav-body webdav-body");
  details.append(make("summary", "caldav-summary webdav-summary", "WebDAV manual write"), body);

  const form = make("form", "caldav-form webdav-form");
  form.noValidate = true;
  const endpoint = make("input", "caldav-endpoint webdav-endpoint");
  Object.assign(endpoint, {
    type: "url", inputMode: "url", autocomplete: "off", placeholder: "https://example.test/dav/",
    spellcheck: false,
  });
  const username = make("input", "caldav-username webdav-username");
  Object.assign(username, { type: "text", autocomplete: "off", spellcheck: false });
  const password = make("input", "caldav-password webdav-password");
  Object.assign(password, { type: "password", autocomplete: "off" });
  form.append(
    field("WebDAV endpoint", endpoint, `${prefix}-endpoint`),
    field("Username (optional)", username, `${prefix}-username`),
    field("Password (optional)", password, `${prefix}-password`),
  );

  const caution = make("p", "caldav-summary-line webdav-caution",
    "Plaintext format-2 vaults only. Administrative vault migration, replacement, or encryption "
    + "must not run during a write. A vault check and append are not atomic on ordinary WebDAV "
    + "servers. Existing local lists are left unchanged; this never creates, joins, or replaces "
    + "them. No option forces an insecure connection or downgrades the vault.");
  caution.id = `${prefix}-caution`;
  form.setAttribute("aria-describedby", caution.id);

  const actions = make("div", "caldav-actions webdav-actions");
  const inspectButton = make("button", "caldav-discover webdav-inspect", "Inspect vault");
  inspectButton.type = "submit";
  const resetButton = make("button", "caldav-reset webdav-reset", "Reset");
  resetButton.type = "button";
  actions.append(inspectButton, resetButton);
  form.append(actions);

  const selectLabel = make("label", "caldav-label webdav-label", "Existing native list");
  const select = make("select", "caldav-calendar webdav-list");
  select.id = `${prefix}-list`;
  selectLabel.htmlFor = select.id;
  const selectWrap = make("div", "caldav-field webdav-field");
  selectWrap.append(selectLabel, select);

  const status = make("p", "caldav-status webdav-status", "");
  status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");
  const errorLine = make("p", "caldav-error webdav-error", "");
  errorLine.setAttribute("role", "alert");

  const syncSection = make("div", "caldav-field caldav-sync webdav-write");
  syncSection.hidden = true;
  const syncTarget = make("p", "caldav-sync-target webdav-write-target", "");
  const syncConfirm = make("button", "caldav-sync-confirm webdav-confirm", "Confirm manual WebDAV write");
  syncConfirm.type = "button";
  syncConfirm.disabled = true;
  const syncStatus = make("p", "caldav-sync-status webdav-write-status", "");
  syncStatus.setAttribute("role", "status");
  syncStatus.setAttribute("aria-live", "polite");
  const syncResult = make("p", "caldav-sync-result webdav-write-result", "");
  syncResult.setAttribute("role", "status");
  syncResult.setAttribute("aria-live", "polite");
  const syncError = make("p", "caldav-error caldav-sync-error webdav-write-error", "");
  syncError.setAttribute("role", "alert");
  syncSection.append(syncTarget, syncConfirm, syncStatus, syncResult, syncError);

  body.append(form, caution, selectWrap, status, errorLine);
  container.replaceChildren(details);

  let generation = 0, busy = false, session = null, lists = [], selected = null, request = null;

  function placeholder(text) {
    select.replaceChildren();
    const option = make("option", "", text);
    option.value = "";
    select.append(option);
    select.disabled = true;
  }
  placeholder("Inspect the vault first");

  function hideWrite() {
    if (syncSection.isConnected) syncSection.remove();
    syncSection.hidden = true;
    syncTarget.textContent = "";
    syncStatus.textContent = "";
    syncResult.textContent = "";
    syncError.textContent = "";
    syncConfirm.disabled = true;
  }
  function canConfirm() {
    return Boolean(!busy && session && selected && selected.session === session
      && lists.includes(selected.item) && select.value === selected.item.id);
  }
  function showWrite() {
    if (!selected || !session) return;
    const { item } = selected;
    const label = item.name.trim() || item.id;
    syncTarget.textContent = `Write to existing list "${label}" in vault "${session.vaultId}" `
      + `(${item.eligibleCount} eligible task(s)). Existing local lists are unchanged; `
      + "this does not create, join, replace, or modify them.";
    syncSection.hidden = false;
    if (!syncSection.isConnected) body.append(syncSection);
    syncConfirm.disabled = !canConfirm();
  }
  function resetSelect(text = "Inspect the vault first") {
    lists = [];
    selected = null;
    hideWrite();
    placeholder(text);
  }
  function setBusy(value) {
    busy = value;
    if (!value) request = null;
    endpoint.disabled = username.disabled = password.disabled = value;
    inspectButton.disabled = value;
    select.disabled = value || !session || lists.length === 0;
    syncConfirm.disabled = value || !canConfirm();
  }
  function resetPanel(keepFields) {
    request?.abort();
    request = null;
    generation += 1;
    busy = false;
    session = null;
    resetSelect();
    setBusy(false);
    status.textContent = "";
    errorLine.textContent = "";
    password.value = "";
    if (!keepFields) {
      endpoint.value = "";
      username.value = "";
    }
  }
  function invalidateInspection() {
    request?.abort();
    request = null;
    generation += 1;
    busy = false;
    session = null;
    resetSelect();
    status.textContent = "";
    errorLine.textContent = "";
    setBusy(false);
  }

  async function inspect(event) {
    event.preventDefault();
    if (busy) return;
    const endpointValue = endpoint.value.trim();
    if (!endpointValue) {
      errorLine.textContent = "Enter a WebDAV endpoint.";
      return;
    }
    const usernameValue = username.value;
    const passwordValue = password.value;
    const myGeneration = ++generation;
    request?.abort();
    session = null;
    resetSelect();
    errorLine.textContent = "";
    status.textContent = "Inspecting vault…";
    setBusy(true);
    request = new AbortController();
    const controller = request;
    try {
      const result = await onInspect({
        endpoint: endpointValue,
        username: usernameValue,
        password: passwordValue,
        signal: controller.signal,
      });
      if (myGeneration !== generation || !details.open || controller.signal.aborted) return;
      const parsed = readInspection(result);
      if (!parsed) {
        session = null;
        resetSelect();
        status.textContent = "";
        errorLine.textContent = "Inspection failed: invalid result; no vault or existing lists reported.";
        setBusy(false);
        return;
      }
      lists = parsed.lists;
      session = {
        endpoint: endpointValue,
        username: usernameValue,
        password: passwordValue,
        vaultId: parsed.vaultId,
      };
      selected = null;
      hideWrite();
      select.replaceChildren();
      if (lists.length === 0) {
        placeholder("No existing lists available");
      } else {
        const choose = make("option", "", "Choose an existing list");
        choose.value = "";
        select.append(choose);
        for (const item of lists) {
          const option = make("option", "", `${item.name.trim() || item.id} (${item.eligibleCount} eligible)`);
          option.value = item.id;
          select.append(option);
        }
        select.value = "";
      }
      status.textContent = `Inspected vault ${session.vaultId}; found ${lists.length} existing list(s).`;
      setBusy(false);
    } catch (error) {
      if (myGeneration !== generation || !details.open) return;
      session = null;
      resetSelect();
      status.textContent = "";
      errorLine.textContent = formatError(error, "Inspection");
      setBusy(false);
    }
  }

  async function confirmWrite() {
    if (busy || !canConfirm()) return;
    const target = selected;
    const sessionSnapshot = session;
    const controller = new AbortController();
    const payload = {
      endpoint: sessionSnapshot.endpoint,
      username: sessionSnapshot.username,
      password: sessionSnapshot.password,
      vaultId: sessionSnapshot.vaultId,
      listId: target.item.id,
      signal: controller.signal,
    };
    const myGeneration = ++generation;
    request = controller;
    syncError.textContent = "";
    syncResult.textContent = "";
    syncStatus.textContent = "Manual WebDAV write pending…";
    setBusy(true);
    try {
      const result = await onSync(payload);
      if (myGeneration !== generation || !details.open || controller.signal.aborted) return;
      const counts = readWriteResult(result);
      if (!counts) {
        syncStatus.textContent = "";
        syncResult.textContent = "";
        syncError.textContent = "Manual WebDAV write failed: invalid result; no counts reported.";
        setBusy(false);
        return;
      }
      syncStatus.textContent = "Manual WebDAV write finished.";
      syncResult.textContent = `imported ${counts.imported}; uploaded ${counts.uploaded}; `
        + `pending ${counts.pending}; skipped ${counts.skipped}.`
        + (counts.status ? ` Status: ${counts.status}.` : "");
      setBusy(false);
    } catch (error) {
      if (myGeneration !== generation || !details.open || controller.signal.aborted) return;
      syncStatus.textContent = "";
      syncResult.textContent = "";
      syncError.textContent = formatError(error, "Manual WebDAV write");
      setBusy(false);
    }
  }

  form.addEventListener("submit", inspect);
  for (const input of [endpoint, username, password]) {
    input.addEventListener("input", invalidateInspection);
  }
  select.addEventListener("change", () => {
    request?.abort();
    request = null;
    generation += 1;
    busy = false;
    selected = null;
    hideWrite();
    status.textContent = "";
    errorLine.textContent = "";
    if (session) {
      const item = lists.find((candidate) => candidate.id === select.value);
      if (item) selected = { session, item };
    }
    setBusy(false);
    if (selected) showWrite();
  });
  syncConfirm.addEventListener("click", confirmWrite);
  resetButton.addEventListener("click", () => resetPanel(false));
  details.addEventListener("toggle", () => {
    if (!details.open) resetPanel(true);
  });
  return details;
}
