// Optional, manual-only WebDAV write panel for an existing plaintext format-2
// or encrypted format-4 vault.
//
// No app, transport, storage, network or DOM-injection imports. The parent injects:
//   onInspect({ endpoint, username, password, passphrase, signal })
//     -> { vaultId, format?, lists: [{ id, name, eligibleCount }] }
//   onSync({ endpoint, username, password, passphrase, vaultId, listId, signal })
//     -> { imported, uploaded, pending, skipped, status? }
//   onRepin({ endpoint, username, password, passphrase, vaultId, listId, signal })
//     -> { repinned: boolean, unchanged?: boolean, outboxUpdated?,
//          acksUpdated?, wireVerified?, status? }
// `status` is an optional explicit string and is shown next to the four required
// non-negative integer counts. Callbacks own all validation, vault compatibility
// checks and transport policy (insecure endpoints, downgrades and format/key
// changes are never offered or accepted). `onRepin` is optional: when supplied,
// the panel offers a separate local-only verification action only for a
// selected native list in an encrypted format-4 inspection with the current
// passphrase. It never performs remote writes and is distinct from `onSync`.
// Username/password/passphrase stay ephemeral in the inputs: closing or
// resetting clears them, aborts work, and discards inspection/selection state.
// Editing endpoint, credentials or the passphrase invalidates the inspection.
// Selection and confirmation are two separate explicit steps after a separate
// explicit inspection.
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
  if (error?.code === "encrypted-vault") {
    return `${action} failed: the vault passphrase is required for this encrypted vault; no changes were made and pending edits were kept.`;
  }
  if (error?.code === "invalid-passphrase") {
    return `${action} failed: enter a well-formed vault passphrase; no changes were made and pending edits were kept.`;
  }
  if (error?.code === "wrong-passphrase") {
    return `${action} failed: the passphrase does not open this vault; no changes were made and pending edits were kept.`;
  }
  if (error?.code === "key-mismatch") {
    return `${action} failed: the changed passphrase unwraps a different key than this binding; no changes were made and pending edits were kept.`;
  }
  if (error?.code === "authentication-failed") {
    return `${action} failed: the changed header cannot authenticate existing encrypted content (different key or substitution); no changes were made and pending edits were kept.`;
  }
  if (error?.code === "wire-mismatch" || error?.code === "invalid-outbox"
    || error?.code === "ack-mismatch") {
    return `${action} failed: staged pending batches do not match the binding; no changes were made and pending edits were kept.`;
  }
  if (error?.code === "concurrent-change") {
    return `${action} failed: local binding or pending batches changed during verification; no changes were made, try again.`;
  }
  if (error?.code === "binding-changed") {
    return `${action} failed: the local binding changed during verification; no changes were made, try again.`;
  }
  if (error?.code === "rollback") {
    return `${action} failed: remote vault state is older than previously observed; no changes were made and pending edits were kept.`;
  }
  if (error?.code === "unstable-inventory") {
    return `${action} failed: remote vault inventory changed during verification; no changes were made, try again.`;
  }
  if (error?.code === "unsupported-vault") {
    return `${action} failed: only an encrypted format-4 vault can be verified; no changes were made and pending edits were kept.`;
  }
  if (error?.code === "malformed-vault") {
    return `${action} failed: the encrypted vault header is not readable; no changes were made and pending edits were kept.`;
  }
  if (error?.code === "vault-changed" || error?.code === "format-changed"
    || error?.code === "header-changed") {
    return `${action} failed: vault format, key or header changed; no changes were made and pending edits were kept.`;
  }
  return `${action} failed: ${error?.message || "unknown error"}`;
}
function readInspection(result) {
  if (!result || typeof result !== "object" || Array.isArray(result)) return null;
  if (typeof result.vaultId !== "string" || !result.vaultId.trim()) return null;
  if (!Array.isArray(result.lists)) return null;
  let format = null;
  if (result.format !== undefined) {
    if (!Number.isInteger(result.format) || (result.format !== 2 && result.format !== 4)) return null;
    format = result.format;
  }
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
  return { vaultId: result.vaultId, format, lists };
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
function readRepinResult(result) {
  if (!result || typeof result !== "object" || Array.isArray(result)) return null;
  if (typeof result.repinned !== "boolean") return null;
  let unchanged = !result.repinned;
  if (result.unchanged !== undefined) {
    if (typeof result.unchanged !== "boolean") return null;
    if (result.unchanged === result.repinned) return null;
    unchanged = result.unchanged;
  }
  const counts = {};
  for (const key of ["outboxUpdated", "acksUpdated", "wireVerified"]) {
    if (result[key] === undefined) {
      counts[key] = 0;
      continue;
    }
    if (!Number.isSafeInteger(result[key]) || result[key] < 0) return null;
    counts[key] = result[key];
  }
  let status = "";
  if (result.status !== undefined) {
    if (typeof result.status !== "string") return null;
    status = result.status.trim();
  }
  return { repinned: result.repinned, unchanged, ...counts, status };
}
export function mountWebdavPanel(container, options = {}) {
  if (!container?.append) throw new TypeError("mountWebdavPanel requires a container element");
  const onInspect = typeof options?.onInspect === "function" ? options.onInspect : null;
  const onSync = typeof options?.onSync === "function" ? options.onSync : null;
  const onRepin = typeof options?.onRepin === "function" ? options.onRepin : null;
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
  const passphrase = make("input", "caldav-passphrase webdav-passphrase");
  Object.assign(passphrase, { type: "password", autocomplete: "off" });
  form.append(
    field("WebDAV endpoint", endpoint, `${prefix}-endpoint`),
    field("Username (optional)", username, `${prefix}-username`),
    field("Password (optional)", password, `${prefix}-password`),
    field("Vault passphrase (format 4, optional)", passphrase, `${prefix}-passphrase`),
  );

  const caution = make("p", "caldav-summary-line webdav-caution",
    "Plaintext format-2 and encrypted format-4 vaults are supported. Administrative vault migration, "
    + "replacement, or encryption must not run during a write. An unexpected vault format, key or "
    + "header change stops the write and keeps pending edits. A vault check and append are not atomic "
    + "on ordinary WebDAV servers. Existing local lists are left unchanged; this never creates, joins, "
    + "or replaces them. No option forces an insecure connection or downgrades the vault.");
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

  const repinSection = make("div", "caldav-field caldav-repin webdav-repin");
  repinSection.hidden = true;
  const repinTarget = make("p", "caldav-repin-target webdav-repin-target", "");
  const repinConfirm = make("button", "caldav-repin-confirm webdav-repin-confirm",
    "Verify changed passphrase for this binding");
  repinConfirm.type = "button";
  repinConfirm.disabled = true;
  const repinStatus = make("p", "caldav-repin-status webdav-repin-status", "");
  repinStatus.setAttribute("role", "status");
  repinStatus.setAttribute("aria-live", "polite");
  const repinResult = make("p", "caldav-repin-result webdav-repin-result", "");
  repinResult.setAttribute("role", "status");
  repinResult.setAttribute("aria-live", "polite");
  const repinError = make("p", "caldav-error caldav-repin-error webdav-repin-error", "");
  repinError.setAttribute("role", "alert");
  repinSection.append(repinTarget, repinConfirm, repinStatus, repinResult, repinError);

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

  function hideRepin() {
    if (repinSection.isConnected) repinSection.remove();
    repinSection.hidden = true;
    repinTarget.textContent = "";
    repinStatus.textContent = "";
    repinResult.textContent = "";
    repinError.textContent = "";
    repinConfirm.disabled = true;
  }
  function hideWrite() {
    if (syncSection.isConnected) syncSection.remove();
    syncSection.hidden = true;
    syncTarget.textContent = "";
    syncStatus.textContent = "";
    syncResult.textContent = "";
    syncError.textContent = "";
    syncConfirm.disabled = true;
    hideRepin();
  }
  function canConfirm() {
    return Boolean(!busy && session && selected && selected.session === session
      && lists.includes(selected.item) && select.value === selected.item.id);
  }
  function canRepin() {
    return Boolean(canConfirm() && onRepin && session.format === 4
      && typeof session.passphrase === "string" && session.passphrase.length > 0);
  }
  function showRepin() {
    hideRepin();
    if (!canRepin()) return;
    const { item } = selected;
    const label = item.name.trim() || item.id;
    repinTarget.textContent = `Verify the changed passphrase for existing list "${label}" in vault `
      + `"${session.vaultId}" on this device only. This checks the local binding and staged batches `
      + "without contacting the server, uploading, or importing anything.";
    repinSection.hidden = false;
    if (!repinSection.isConnected) body.append(repinSection);
    repinConfirm.disabled = !canRepin();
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
    showRepin();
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
    endpoint.disabled = username.disabled = password.disabled = passphrase.disabled = value;
    inspectButton.disabled = value;
    select.disabled = value || !session || lists.length === 0;
    syncConfirm.disabled = value || !canConfirm();
    repinConfirm.disabled = value || !canRepin();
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
    passphrase.value = "";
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
    const passphraseValue = passphrase.value;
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
        passphrase: passphraseValue,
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
        passphrase: passphraseValue,
        vaultId: parsed.vaultId,
        format: parsed.format,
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
      passphrase: sessionSnapshot.passphrase,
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

  async function confirmRepin() {
    if (busy || !canRepin()) return;
    const target = selected;
    const sessionSnapshot = session;
    const controller = new AbortController();
    const payload = {
      endpoint: sessionSnapshot.endpoint,
      username: sessionSnapshot.username,
      password: sessionSnapshot.password,
      passphrase: sessionSnapshot.passphrase,
      vaultId: sessionSnapshot.vaultId,
      listId: target.item.id,
      signal: controller.signal,
    };
    const myGeneration = ++generation;
    request = controller;
    repinError.textContent = "";
    repinResult.textContent = "";
    repinStatus.textContent = "Local binding verification pending…";
    setBusy(true);
    try {
      const result = await onRepin(payload);
      if (myGeneration !== generation || !details.open || controller.signal.aborted) return;
      const verified = readRepinResult(result);
      if (!verified) {
        repinStatus.textContent = "";
        repinResult.textContent = "";
        repinError.textContent = "Local binding verification failed: invalid result; no verification reported.";
        setBusy(false);
        return;
      }
      repinStatus.textContent = "Local binding verification finished.";
      repinResult.textContent = (verified.repinned
        ? "Local binding re-pinned for the changed passphrase."
        : "Local binding already matched the inspected vault; nothing changed.")
        + ` Pending batches updated: ${verified.outboxUpdated}; ACKs updated: ${verified.acksUpdated}; `
        + `staged ciphertext files verified: ${verified.wireVerified}. No remote writes were made.`
        + (verified.status ? ` Status: ${verified.status}.` : "");
      setBusy(false);
    } catch (error) {
      if (myGeneration !== generation || !details.open || controller.signal.aborted) return;
      repinStatus.textContent = "";
      repinResult.textContent = "";
      repinError.textContent = formatError(error, "Local binding verification");
      setBusy(false);
    }
  }

  form.addEventListener("submit", inspect);
  for (const input of [endpoint, username, password, passphrase]) {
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
  repinConfirm.addEventListener("click", confirmRepin);
  resetButton.addEventListener("click", () => resetPanel(false));
  details.addEventListener("toggle", () => {
    if (!details.open) resetPanel(true);
  });
  return details;
}
