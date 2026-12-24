// Optional read-only WebDAV attachment panel for an existing plaintext format-2 vault.
//
// No app, transport, storage or network imports. The parent injects callbacks:
//   onInspect({ endpoint, username, password, signal })
//     -> { sessionId, vaultId, lists: [{ id, name, attachmentCount? }] }
//   onAttachments({ sessionId, listId, signal })
//     -> { listRemoteId?, attachments: [{ id, taskId?, taskTitle?, name, mime,
//          size, sha256, available?, localKey? }] }
//   onDownload({ sessionId, listId, attachmentId, username, password, signal })
//     -> { state: "stored", key } | { state: "failed", reason }
//   onListLocal() -> [{ key, vaultId, listRemoteId, attachmentId, taskId?,
//                       taskTitle?, name, mime?, size, sha256 }]
//   onLocalOpen({ key }) -> void
//   onLocalSave({ key }) -> void
//   onReset({ sessionId }) -> void (optional; clears parent-side pinned state)
//
// Username and password stay ephemeral in the inputs and session object.
// Closing the disclosure, opening the mobile menu close path or pressing Reset
// aborts work, clears credentials and invalidates inspection/selection state.
// Mounting and opening the disclosure issue no vault request or file open.
// The downloaded-copies section reads only local summaries through its callback
// and opens/saves bytes only on an explicit button press.
const nextId = { value: 0 };
const SHA256_RE = /^[0-9a-f]{64}$/;
const make = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};
const field = (labelText, input, id) => {
  const label = make("label", "caldav-label webdav-attachment-label", labelText);
  label.htmlFor = id;
  input.id = id;
  const wrap = make("div", "caldav-field webdav-attachment-field");
  wrap.append(label, input);
  return wrap;
};
function formatError(error, action) {
  if (error?.code === "unauthorized") {
    return `${action} failed: 401 Unauthorized. Check the username and password.`;
  }
  if (error?.code === "forbidden") {
    return `${action} failed: 403 Forbidden. This account cannot read the vault.`;
  }
  if (error?.code === "network-or-cors") {
    return `${action} failed: network or CORS error. Check the connection and the server's allowed origin.`;
  }
  if (error?.code === "aborted") return `${action} cancelled.`;
  if (error?.code === "session-expired") {
    return `${action} failed: the inspected vault expired. Inspect the vault again.`;
  }
  return `${action} failed: ${error?.message || "unknown error"}`;
}
function describeDownloadFailure(reason) {
  switch (reason) {
    case "unauthorized": return "401 Unauthorized. Check the username and password.";
    case "forbidden": return "403 Forbidden. This account cannot read the attachment.";
    case "missing": return "the attachment blob is missing in the vault.";
    case "truncated": return "the download was truncated before the expected byte count.";
    case "oversized": return "the download exceeds the attachment size limit.";
    case "corrupt": return "the downloaded bytes do not match the SHA-256 metadata.";
    case "network-or-cors": return "network or CORS error. Check the connection and the server's allowed origin.";
    case "timeout": return "the request timed out.";
    case "aborted": return "the download was cancelled.";
    case "vault-missing": return "the vault header is missing in the vault.";
    case "vault-changed": return "the vault header changed after inspection.";
    case "wrong-vault": return "a different vault answered at the inspected endpoint.";
    case "encrypted-vault": return "the vault is encrypted; only plaintext format-2 vaults are supported.";
    case "unsupported-vault": return "only plaintext format-2 vaults are supported.";
    case "invalid-endpoint": return "the inspected endpoint is not a canonical HTTPS or loopback HTTP endpoint.";
    case "invalid-metadata": return "the attachment metadata is invalid.";
    case "invalid-credentials": return "the username or password is invalid.";
    case "stored-invalid": return "the verified bytes could not be saved locally.";
    case "attachment-not-found": return "the attachment no longer matches the inspected list metadata.";
    case "session-expired": return "the inspected vault expired. Inspect the vault again.";
    default: return reason || "unknown error";
  }
}
function readInspection(result) {
  if (!result || typeof result !== "object" || Array.isArray(result)) return null;
  if (typeof result.sessionId !== "string" || !result.sessionId.trim()) return null;
  if (typeof result.vaultId !== "string" || !result.vaultId.trim()) return null;
  if (!Array.isArray(result.lists)) return null;
  const seen = new Set();
  const lists = [];
  for (const item of result.lists) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    if (typeof item.id !== "string" || !item.id) return null;
    if (seen.has(item.id)) return null;
    if (typeof item.name !== "string") return null;
    let attachmentCount = null;
    if (item.attachmentCount !== undefined) {
      if (!Number.isSafeInteger(item.attachmentCount) || item.attachmentCount < 0) return null;
      attachmentCount = item.attachmentCount;
    }
    seen.add(item.id);
    lists.push({ id: item.id, name: item.name, attachmentCount });
  }
  return { sessionId: result.sessionId, vaultId: result.vaultId, lists };
}
function readAttachments(result) {
  if (!result || typeof result !== "object" || Array.isArray(result)) return null;
  if (!Array.isArray(result.attachments)) return null;
  if (result.listRemoteId !== undefined && typeof result.listRemoteId !== "string") return null;
  const seen = new Set();
  const attachments = [];
  for (const item of result.attachments) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    if (typeof item.id !== "string" || !item.id || seen.has(item.id)) return null;
    if (typeof item.name !== "string" || !item.name.trim()) return null;
    if (typeof item.mime !== "string") return null;
    if (!Number.isSafeInteger(item.size) || item.size <= 0) return null;
    if (typeof item.sha256 !== "string" || !SHA256_RE.test(item.sha256)) return null;
    if (item.taskId !== undefined && item.taskId !== null && typeof item.taskId !== "string") return null;
    if (item.taskTitle !== undefined && item.taskTitle !== null && typeof item.taskTitle !== "string") return null;
    if (item.available !== undefined && typeof item.available !== "boolean") return null;
    if (item.localKey !== undefined && item.localKey !== null && typeof item.localKey !== "string") return null;
    seen.add(item.id);
    attachments.push({
      id: item.id,
      taskId: item.taskId ?? null,
      taskTitle: item.taskTitle ?? null,
      name: item.name,
      mime: item.mime,
      size: item.size,
      sha256: item.sha256,
      available: item.available === true,
      localKey: typeof item.localKey === "string" ? item.localKey : null,
    });
  }
  return { listRemoteId: result.listRemoteId ?? null, attachments };
}
function readDownloadResult(result) {
  if (!result || typeof result !== "object" || Array.isArray(result)) return null;
  if (result.state === "stored") {
    if (typeof result.key !== "string" || !result.key) return null;
    return { state: "stored", key: result.key };
  }
  if (result.state === "failed") {
    if (typeof result.reason !== "string" || !result.reason) return null;
    return { state: "failed", reason: result.reason };
  }
  return null;
}
function readLocalList(result) {
  if (!Array.isArray(result)) return null;
  const seen = new Set();
  const entries = [];
  for (const item of result) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    if (typeof item.key !== "string" || !item.key || seen.has(item.key)) return null;
    if (typeof item.vaultId !== "string" || !item.vaultId) return null;
    if (typeof item.listRemoteId !== "string" || !item.listRemoteId) return null;
    if (typeof item.attachmentId !== "string" || !item.attachmentId) return null;
    if (typeof item.name !== "string" || !item.name.trim()) return null;
    if (!Number.isSafeInteger(item.size) || item.size <= 0) return null;
    if (typeof item.sha256 !== "string" || !SHA256_RE.test(item.sha256)) return null;
    if (item.taskTitle !== undefined && item.taskTitle !== null && typeof item.taskTitle !== "string") return null;
    seen.add(item.key);
    entries.push({
      key: item.key,
      vaultId: item.vaultId,
      listRemoteId: item.listRemoteId,
      attachmentId: item.attachmentId,
      taskTitle: item.taskTitle ?? null,
      name: item.name,
      size: item.size,
      sha256: item.sha256,
    });
  }
  return entries;
}

export function mountWebdavAttachmentPanel(container, options = {}) {
  if (!container?.append) throw new TypeError("mountWebdavAttachmentPanel requires a container element");
  const onInspect = typeof options?.onInspect === "function" ? options.onInspect : null;
  const onAttachments = typeof options?.onAttachments === "function" ? options.onAttachments : null;
  const onDownload = typeof options?.onDownload === "function" ? options.onDownload : null;
  const onListLocal = typeof options?.onListLocal === "function" ? options.onListLocal : null;
  const onLocalOpen = typeof options?.onLocalOpen === "function" ? options.onLocalOpen : null;
  const onLocalSave = typeof options?.onLocalSave === "function" ? options.onLocalSave : null;
  const onReset = typeof options?.onReset === "function" ? options.onReset : null;
  if (!onInspect || !onAttachments || !onDownload || !onListLocal || !onLocalOpen || !onLocalSave) {
    return null;
  }

  const prefix = `webdav-attachment-panel-${nextId.value += 1}`;
  const details = make("details", "caldav-panel webdav-attachment-panel");
  const body = make("div", "caldav-body webdav-attachment-body");
  details.append(make("summary", "caldav-summary webdav-attachment-summary", "WebDAV attachments"), body);

  const form = make("form", "caldav-form webdav-attachment-form");
  form.noValidate = true;
  const endpoint = make("input", "caldav-endpoint webdav-attachment-endpoint");
  Object.assign(endpoint, {
    type: "url", inputMode: "url", autocomplete: "off", placeholder: "https://example.test/dav/",
    spellcheck: false,
  });
  const username = make("input", "caldav-username webdav-attachment-username");
  Object.assign(username, { type: "text", autocomplete: "off", spellcheck: false });
  const password = make("input", "caldav-password webdav-attachment-password");
  Object.assign(password, { type: "password", autocomplete: "off" });
  form.append(
    field("WebDAV endpoint", endpoint, `${prefix}-endpoint`),
    field("Username (optional)", username, `${prefix}-username`),
    field("Password (optional)", password, `${prefix}-password`),
  );

  const caution = make("p", "caldav-summary-line webdav-attachment-caution",
    "Read-only plaintext format-2 vault attachments. Inspection pins the endpoint and vault header in memory only. "
    + "A download is saved locally only after the exact byte count and SHA-256 match the validated native metadata; "
    + "missing, interrupted, oversized or corrupted downloads are never marked available. Credentials are not saved. "
    + "This panel never writes, moves or deletes remote blobs, and saved copies open with an inert type, never the remote MIME.");
  caution.id = `${prefix}-caution`;
  form.setAttribute("aria-describedby", caution.id);

  const actions = make("div", "caldav-actions webdav-attachment-actions");
  const inspectButton = make("button", "caldav-discover webdav-attachment-inspect", "Inspect vault");
  inspectButton.type = "submit";
  const resetButton = make("button", "caldav-reset webdav-attachment-reset", "Reset");
  resetButton.type = "button";
  actions.append(inspectButton, resetButton);
  form.append(actions);

  const selectLabel = make("label", "caldav-label webdav-attachment-label", "Existing native list");
  const select = make("select", "caldav-calendar webdav-attachment-list");
  select.id = `${prefix}-list`;
  selectLabel.htmlFor = select.id;
  const selectWrap = make("div", "caldav-field webdav-attachment-field");
  selectWrap.append(selectLabel, select);

  const status = make("p", "caldav-status webdav-attachment-status", "");
  status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");
  const errorLine = make("p", "caldav-error webdav-attachment-error", "");
  errorLine.setAttribute("role", "alert");

  const remoteSection = make("div", "caldav-field webdav-attachment-remote");
  const remoteTitle = make("p", "caldav-summary-line webdav-attachment-remote-title", "Attachments in selected list");
  const remoteList = make("ul", "caldav-preview-list webdav-attachment-list-items");
  remoteList.hidden = true;
  remoteSection.append(remoteTitle, remoteList);

  const localSection = make("div", "caldav-field webdav-attachment-local");
  const localTitle = make("p", "caldav-summary-line webdav-attachment-local-title", "Verified local copies");
  const refreshLocalButton = make("button", "caldav-discover webdav-attachment-local-refresh", "Refresh downloaded copies");
  refreshLocalButton.type = "button";
  const localStatus = make("p", "caldav-status webdav-attachment-local-status", "");
  localStatus.setAttribute("role", "status");
  localStatus.setAttribute("aria-live", "polite");
  const localError = make("p", "caldav-error webdav-attachment-local-error", "");
  localError.setAttribute("role", "alert");
  const localList = make("ul", "caldav-preview-list webdav-attachment-local-list");
  localList.hidden = true;
  localSection.append(localTitle, refreshLocalButton, localStatus, localError, localList);

  body.append(form, caution, selectWrap, status, errorLine, remoteSection, localSection);
  container.replaceChildren(details);

  let generation = 0, busy = false, session = null, lists = [], attachments = [], request = null;
  let localBusy = false;

  function placeholder(text) {
    select.replaceChildren();
    const option = make("option", "", text);
    option.value = "";
    select.append(option);
    select.disabled = true;
  }
  placeholder("Inspect the vault first");

  function clearAttachments() {
    attachments = [];
    remoteList.replaceChildren();
    remoteList.hidden = true;
  }
  function notifyReset(previous) {
    if (!previous?.sessionId || !onReset) return;
    try { onReset({ sessionId: previous.sessionId }); } catch { /* parent reset is best-effort */ }
  }
  function setBusy(value) {
    busy = value;
    if (!value) request = null;
    endpoint.disabled = username.disabled = password.disabled = value;
    inspectButton.disabled = value;
    select.disabled = value || !session || lists.length === 0;
    for (const button of remoteList.querySelectorAll("button")) button.disabled = value;
  }
  function resetInspection({ keepInputs, keepEndpoint }) {
    const previous = session;
    request?.abort();
    request = null;
    generation += 1;
    busy = false;
    session = null;
    lists = [];
    clearAttachments();
    placeholder("Inspect the vault first");
    status.textContent = "";
    errorLine.textContent = "";
    if (!keepInputs) {
      password.value = "";
      username.value = "";
    }
    if (!keepEndpoint) endpoint.value = "";
    setBusy(false);
    notifyReset(previous);
  }
  function invalidateInspection() {
    const previous = session;
    request?.abort();
    request = null;
    generation += 1;
    busy = false;
    session = null;
    lists = [];
    clearAttachments();
    placeholder("Inspect the vault first");
    status.textContent = "";
    errorLine.textContent = "";
    setBusy(false);
    notifyReset(previous);
  }

  function renderAttachments() {
    remoteList.replaceChildren();
    if (!attachments.length) {
      remoteList.hidden = true;
      return;
    }
    for (const item of attachments) {
      const li = make("li", "caldav-item webdav-attachment-item");
      li.dataset.attachmentId = item.id;
      li.dataset.sha256 = item.sha256;
      li.dataset.size = String(item.size);
      if (item.available) li.dataset.available = "true";
      li.append(make("span", "caldav-title webdav-attachment-name", item.name), " — ");
      const meta = `${item.size} bytes${item.taskTitle ? ` · ${item.taskTitle}` : ""}`;
      li.append(make("span", "webdav-attachment-meta", meta));
      if (item.available) {
        li.append(" ", make("span", "webdav-attachment-badge", "Verified local copy"));
      }
      const button = make("button", "caldav-discover webdav-attachment-download", "Download");
      button.type = "button";
      button.disabled = busy;
      button.dataset.attachmentId = item.id;
      button.setAttribute("aria-label", `Download ${item.name}`);
      button.addEventListener("click", () => downloadAttachment(item));
      li.append(" ", button);
      remoteList.append(li);
    }
    remoteList.hidden = false;
  }

  function renderLocal(entries) {
    localList.replaceChildren();
    if (!entries.length) {
      localList.hidden = true;
      localStatus.textContent = "No verified local copies yet.";
      return;
    }
    localStatus.textContent = `${entries.length} verified local cop${entries.length === 1 ? "y" : "ies"}.`;
    for (const item of entries) {
      const li = make("li", "caldav-item webdav-attachment-local-item");
      li.dataset.key = item.key;
      li.dataset.attachmentId = item.attachmentId;
      li.dataset.sha256 = item.sha256;
      li.dataset.size = String(item.size);
      li.dataset.vaultId = item.vaultId;
      li.dataset.listId = item.listRemoteId;
      li.append(make("span", "caldav-title webdav-attachment-local-name", item.name), " — ");
      const where = `${item.size} bytes · vault ${item.vaultId} · list ${item.listRemoteId}`
        + (item.taskTitle ? ` · ${item.taskTitle}` : "");
      li.append(make("span", "webdav-attachment-meta", where), " ");
      const openButton = make("button", "caldav-preview webdav-attachment-open", "Open local copy");
      openButton.type = "button";
      openButton.dataset.key = item.key;
      openButton.setAttribute("aria-label", `Open local copy ${item.name}`);
      openButton.addEventListener("click", () => localAction("open", item, openButton));
      const saveButton = make("button", "caldav-discover webdav-attachment-save", "Download local copy");
      saveButton.type = "button";
      saveButton.dataset.key = item.key;
      saveButton.setAttribute("aria-label", `Download local copy ${item.name}`);
      saveButton.addEventListener("click", () => localAction("save", item, saveButton));
      li.append(openButton, " ", saveButton);
      localList.append(li);
    }
    localList.hidden = false;
  }

  async function refreshLocal() {
    const myGeneration = generation;
    localError.textContent = "";
    localStatus.textContent = "Reading verified local copies…";
    try {
      const result = await onListLocal();
      if (myGeneration !== generation || !details.open) return;
      const entries = readLocalList(result);
      if (!entries) {
        localStatus.textContent = "";
        localError.textContent = "Downloaded copies failed: invalid result.";
        return;
      }
      renderLocal(entries);
    } catch (error) {
      if (myGeneration !== generation || !details.open) return;
      localStatus.textContent = "";
      localError.textContent = formatError(error, "Downloaded copies");
    }
  }

  async function localAction(kind, item, button) {
    if (localBusy) return;
    const myGeneration = generation;
    localBusy = true;
    localError.textContent = "";
    const buttons = [...localList.querySelectorAll("button")];
    for (const entry of buttons) entry.disabled = true;
    try {
      if (kind === "open") await onLocalOpen({ key: item.key });
      else await onLocalSave({ key: item.key });
      if (myGeneration !== generation || !details.open) return;
      localStatus.textContent = kind === "open"
        ? `Opened local copy ${item.name}.`
        : `Downloaded local copy ${item.name}.`;
    } catch (error) {
      if (myGeneration !== generation || !details.open) return;
      localError.textContent = `${kind === "open" ? "Open" : "Download"} failed: ${error?.message || "unknown error"}`;
    } finally {
      localBusy = false;
      for (const entry of buttons) {
        if (entry.isConnected) entry.disabled = false;
      }
      if (button.isConnected && details.open) button.focus();
    }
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
    const previous = session;
    const myGeneration = ++generation;
    request?.abort();
    session = null;
    lists = [];
    clearAttachments();
    placeholder("Inspecting vault first");
    errorLine.textContent = "";
    status.textContent = "Inspecting vault…";
    setBusy(true);
    request = new AbortController();
    const controller = request;
    notifyReset(previous);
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
        if (typeof result?.sessionId === "string" && result.sessionId && onReset) {
          try { onReset({ sessionId: result.sessionId }); } catch { /* parent reset is best-effort */ }
        }
        session = null;
        lists = [];
        clearAttachments();
        placeholder("Inspect the vault first");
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
        sessionId: parsed.sessionId,
      };
      select.replaceChildren();
      if (lists.length === 0) {
        placeholder("No existing lists available");
      } else {
        const choose = make("option", "", "Choose an existing list");
        choose.value = "";
        select.append(choose);
        for (const item of lists) {
          const suffix = item.attachmentCount === null ? "" : ` (${item.attachmentCount} attachment(s))`;
          const option = make("option", "", `${item.name.trim() || item.id}${suffix}`);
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
      lists = [];
      clearAttachments();
      placeholder("Inspect the vault first");
      status.textContent = "";
      errorLine.textContent = formatError(error, "Inspection");
      setBusy(false);
    }
  }

  async function loadAttachments() {
    if (busy || !session) return;
    const listId = select.value;
    errorLine.textContent = "";
    clearAttachments();
    if (!listId) {
      status.textContent = `Inspected vault ${session.vaultId}; found ${lists.length} existing list(s).`;
      return;
    }
    const item = lists.find((candidate) => candidate.id === listId);
    if (!item) return;
    const myGeneration = ++generation;
    request?.abort();
    request = new AbortController();
    const controller = request;
    status.textContent = "Reading attachment metadata…";
    setBusy(true);
    try {
      const result = await onAttachments({
        sessionId: session.sessionId,
        listId,
        signal: controller.signal,
      });
      if (myGeneration !== generation || !details.open || controller.signal.aborted) return;
      const parsed = readAttachments(result);
      if (!parsed) {
        clearAttachments();
        status.textContent = "";
        errorLine.textContent = "Attachment list failed: invalid result; no download offered.";
        setBusy(false);
        return;
      }
      attachments = parsed.attachments;
      renderAttachments();
      status.textContent = `Found ${attachments.length} attachment(s) in list ${item.name.trim() || listId}.`;
      setBusy(false);
    } catch (error) {
      if (myGeneration !== generation || !details.open) return;
      clearAttachments();
      status.textContent = "";
      errorLine.textContent = formatError(error, "Attachment list");
      setBusy(false);
    }
  }

  async function downloadAttachment(item) {
    if (busy || !session) return;
    const listId = select.value;
    if (!listId || !lists.some((candidate) => candidate.id === listId)) return;
    const myGeneration = ++generation;
    request?.abort();
    request = new AbortController();
    const controller = request;
    errorLine.textContent = "";
    status.textContent = `Downloading ${item.name}…`;
    setBusy(true);
    try {
      const result = await onDownload({
        sessionId: session.sessionId,
        listId,
        attachmentId: item.id,
        username: session.username,
        password: session.password,
        signal: controller.signal,
      });
      if (myGeneration !== generation || !details.open || controller.signal.aborted) return;
      const parsed = readDownloadResult(result);
      if (!parsed) {
        status.textContent = "";
        errorLine.textContent = "Download failed: invalid result; nothing was marked available.";
        setBusy(false);
        return;
      }
      if (parsed.state !== "stored") {
        status.textContent = "";
        errorLine.textContent = `Download failed: ${describeDownloadFailure(parsed.reason)}`;
        setBusy(false);
        return;
      }
      status.textContent = `Downloaded and verified ${item.name}.`;
      for (const entry of attachments) {
        if (entry.id === item.id && entry.sha256 === item.sha256 && entry.size === item.size) {
          entry.available = true;
          entry.localKey = parsed.key;
        }
      }
      renderAttachments();
      await refreshLocal();
      if (myGeneration !== generation || !details.open) return;
      setBusy(false);
    } catch (error) {
      if (myGeneration !== generation || !details.open) return;
      status.textContent = "";
      errorLine.textContent = formatError(error, "Download");
      setBusy(false);
    }
  }

  form.addEventListener("submit", inspect);
  for (const input of [endpoint, username, password]) {
    input.addEventListener("input", invalidateInspection);
  }
  select.addEventListener("change", loadAttachments);
  refreshLocalButton.addEventListener("click", refreshLocal);
  resetButton.addEventListener("click", () => resetInspection({ keepInputs: false, keepEndpoint: false }));
  details.addEventListener("toggle", () => {
    if (!details.open) {
      resetInspection({ keepInputs: false, keepEndpoint: true });
      return;
    }
    refreshLocal();
  });
  return details;
}
