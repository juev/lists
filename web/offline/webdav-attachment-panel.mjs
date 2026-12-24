// Optional read-only WebDAV attachment panel for an existing plaintext format-2
// or encrypted format-4 vault.
//
// No app, transport, storage or network imports. The parent injects callbacks:
//   onInspect({ endpoint, username, password, passphrase, signal })
//     -> { sessionId, vaultId, lists: [{ id, name, attachmentCount? }] }
//   onAttachments({ sessionId, listId, signal })
//     -> { listRemoteId?, attachments: [{ id, taskId?, taskTitle?, name, mime,
//          size, sha256, available?, localKey? }] }
//   onDownload({ sessionId, listId, attachmentId, username, password, passphrase, signal })
//     -> { state: "stored", key } | { state: "failed", reason }
//   onListLocal() -> [{ key, vaultId, listRemoteId, attachmentId, taskId?,
//                       taskTitle?, name, mime?, size, sha256 }]
//   onLocalOpen({ key }) -> void
//   onLocalSave({ key }) -> void
//   onReset({ sessionId }) -> void (optional; clears parent-side pinned state)
// Optional new-attachment callbacks (all three enable the format-4 creation UI):
//   onCreateTargets({ sessionId, listId, signal }) -> { tasks: [{ id, title }] }
//   onCreatePreview({ sessionId, listId, taskId, username, password, passphrase,
//                     file, signal }) -> { state: "ready" | "already",
//                     attachmentId, taskId, taskTitle?, name, mime, size, sha256 }
//   onCreateAttachment({ sessionId, listId, taskId, username, password,
//                        passphrase, file, preview, signal }) ->
//                        { state: "created" | "already" | "pending" | "failed",
//                          reason?, attachment?: { id, task, name, mime, size, sha256 } }
//
// Username, password and passphrase stay ephemeral in the inputs and session
// object; none is persisted. Closing the disclosure, opening the mobile menu
// close path or pressing Reset aborts work, clears credentials/passphrase and
// invalidates inspection/selection state. The passphrase is only needed for
// format-4 vaults and is handed to the parent for the ephemeral unlock; it is
// never returned in results or stored. Mounting and opening the disclosure
// issue no vault request or file open. The downloaded-copies section reads only
// local summaries through its callback and opens/saves bytes only on an
// explicit button press.
const nextId = { value: 0 };
const SHA256_RE = /^[0-9a-f]{64}$/;
const MAX_FILE_BYTES = 32 * 1024 * 1024;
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
    case "authentication-failed": return "the encrypted attachment did not authenticate at its native path.";
    case "wrong-passphrase": return "the passphrase does not open the encrypted vault.";
    case "invalid-passphrase": return "the vault passphrase is invalid.";
    case "passphrase-required": return "a passphrase is required for this encrypted vault.";
    case "crypto-unavailable": return "WebCrypto is unavailable in this browser context.";
    case "unlock-failed": return "the encrypted vault could not be unlocked.";
    case "network-or-cors": return "network or CORS error. Check the connection and the server's allowed origin.";
    case "timeout": return "the request timed out.";
    case "aborted": return "the download was cancelled.";
    case "vault-missing": return "the vault header is missing in the vault.";
    case "vault-changed": return "the vault header changed after inspection.";
    case "wrong-vault": return "a different vault answered at the inspected endpoint.";
    case "encrypted-vault": return "the vault is encrypted; enter its passphrase.";
    case "unsupported-vault": return "only format-2 plaintext and format-4 encrypted vaults are supported.";
    case "invalid-endpoint": return "the inspected endpoint is not a canonical HTTPS or loopback HTTP endpoint.";
    case "invalid-path": return "the attachment path is not a canonical native blob path.";
    case "invalid-metadata": return "the attachment metadata is invalid.";
    case "invalid-limit": return "the attachment size limit is invalid.";
    case "invalid-credentials": return "the username or password is invalid.";
    case "stored-invalid": return "the verified bytes could not be saved locally.";
    case "attachment-not-found": return "the attachment no longer matches the inspected list metadata.";
    case "session-expired": return "the inspected vault expired. Inspect the vault again.";
    case "byte-conflict": return "different content already exists at the attachment path.";
    case "readback-missing": return "the uploaded attachment is missing on readback.";
    case "readback-unreadable": return "the uploaded attachment could not be read back.";
    case "collection-missing": return "the attachment collection is missing in the vault.";
    case "hash-mismatch": return "the bytes do not match the SHA-256 metadata.";
    case "invalid-bytes": return "the attachment bytes are invalid.";
    case "seal-failed": return "the attachment could not be sealed for upload.";
    case "invalid-file": return "the selected file is invalid.";
    case "file-too-large": return "the selected file is larger than the 32 MiB browser limit.";
    case "file-mismatch": return "the selected file changed after preview; preview again.";
    case "invalid-preview": return "the upload preview is invalid; preview again.";
    case "preview-mismatch": return "the preview does not match the inspected vault or account.";
    case "stale-preview": return "the selected task or vault changed after preview; preview again.";
    case "task-not-found": return "the selected task is no longer available in this list.";
    case "ineligible-task": return "the selected task cannot receive attachments.";
    case "subtask": return "a subtask cannot have attachments.";
    case "id-conflict": return "the deterministic attachment id collides with incompatible vault data.";
    case "append-failed": return "the attachment metadata append was not verified.";
    case "folder-create-failed": return "the blob folder could not be created.";
    case "path-conflict": return "the staged attachment log path already exists; preview again.";
    case "stage-conflict": return "the staged attachment plan does not match this preview.";
    case "batch-too-large": return "the attachment metadata batch exceeds the 1 MiB limit.";
    case "device-unavailable": return "a secure unused attachment device id could not be generated.";
    case "unstable-inventory": return "the vault changed while it was being read; nothing was written.";
    case "inventory-failed": return "the vault inventory could not be read.";
    case "hash-failed": return "the attachment SHA-256 could not be computed.";
    case "preview-failed": return "the attachment preview failed.";
    case "lost-response": return "the upload response was lost.";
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
function readCreateTargets(result) {
  if (!result || typeof result !== "object" || Array.isArray(result)) return null;
  if (!Array.isArray(result.tasks)) return null;
  const seen = new Set();
  const tasks = [];
  for (const item of result.tasks) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    if (typeof item.id !== "string" || !item.id || seen.has(item.id)) return null;
    if (typeof item.title !== "string" || !item.title.trim()) return null;
    seen.add(item.id);
    tasks.push({ id: item.id, title: item.title });
  }
  return tasks;
}
function readCreatePreview(result) {
  if (!result || typeof result !== "object" || Array.isArray(result)) return null;
  if (result.state !== "ready" && result.state !== "already") return null;
  if (typeof result.attachmentId !== "string" || !result.attachmentId) return null;
  if (typeof result.taskId !== "string" || !result.taskId) return null;
  if (typeof result.name !== "string" || !result.name.trim()) return null;
  if (typeof result.mime !== "string" || !result.mime.trim()) return null;
  if (!Number.isSafeInteger(result.size) || result.size <= 0) return null;
  if (typeof result.sha256 !== "string" || !SHA256_RE.test(result.sha256)) return null;
  if (result.taskTitle !== undefined && result.taskTitle !== null && typeof result.taskTitle !== "string") return null;
  return {
    state: result.state,
    attachmentId: result.attachmentId,
    taskId: result.taskId,
    taskTitle: result.taskTitle ?? null,
    name: result.name,
    mime: result.mime,
    size: result.size,
    sha256: result.sha256,
  };
}
function readCreateResult(result) {
  if (!result || typeof result !== "object" || Array.isArray(result)) return null;
  if (!["created", "already", "pending", "failed"].includes(result.state)) return null;
  if (result.state === "pending" || result.state === "failed") {
    if (typeof result.reason !== "string" || !result.reason) return null;
    return { state: result.state, reason: result.reason };
  }
  const attachment = result.attachment;
  if (attachment !== undefined) {
    if (!attachment || typeof attachment !== "object" || Array.isArray(attachment)) return null;
    if (typeof attachment.id !== "string" || !attachment.id) return null;
    if (typeof attachment.name !== "string" || !attachment.name.trim()) return null;
    if (!Number.isSafeInteger(attachment.size) || attachment.size <= 0) return null;
    if (typeof attachment.sha256 !== "string" || !SHA256_RE.test(attachment.sha256)) return null;
  }
  return { state: result.state, attachment: attachment ?? null };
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
  const onCreateTargets = typeof options?.onCreateTargets === "function" ? options.onCreateTargets : null;
  const onCreatePreview = typeof options?.onCreatePreview === "function" ? options.onCreatePreview : null;
  const onCreateAttachment = typeof options?.onCreateAttachment === "function" ? options.onCreateAttachment : null;
  const canCreate = Boolean(onCreateTargets && onCreatePreview && onCreateAttachment);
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
  const passphrase = make("input", "caldav-password webdav-attachment-passphrase");
  Object.assign(passphrase, { type: "password", autocomplete: "off", spellcheck: false });
  form.append(
    field("WebDAV endpoint", endpoint, `${prefix}-endpoint`),
    field("Username (optional)", username, `${prefix}-username`),
    field("Password (optional)", password, `${prefix}-password`),
    field("Vault passphrase (format 4, optional)", passphrase, `${prefix}-passphrase`),
  );

  const caution = make("p", "caldav-summary-line webdav-attachment-caution",
    "Read-only format-2 plaintext and format-4 encrypted vault attachments. Inspection pins the endpoint and vault header in memory only. "
    + "A download is saved locally only after the exact byte count and SHA-256 match the validated native metadata; format-4 blobs are "
    + "authenticated at their native logical path and read from their HMAC-derived physical path. "
    + "Missing, interrupted, oversized, corrupted or unauthenticated downloads are never marked available. Credentials and the vault passphrase are not saved. "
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

  let createSection = null, createTaskSelect = null, createFile = null, createPreviewButton = null;
  let createConfirmButton = null, createStatus = null, createError = null, createPreviewLine = null;
  if (canCreate) {
    createSection = make("div", "webdav-attachment-create");
    createSection.append(make("p", "caldav-summary-line webdav-attachment-create-title",
      "New attachment (encrypted format 4)"));
    const taskLabel = make("label", "caldav-label webdav-attachment-label", "Existing task");
    createTaskSelect = make("select", "caldav-calendar webdav-attachment-task");
    createTaskSelect.id = `${prefix}-task`;
    taskLabel.htmlFor = createTaskSelect.id;
    const taskWrap = make("div", "caldav-field webdav-attachment-field");
    taskWrap.append(taskLabel, createTaskSelect);
    const fileLabel = make("label", "caldav-label webdav-attachment-label", "File to upload (max 32 MiB)");
    createFile = make("input", "caldav-file webdav-attachment-file");
    createFile.id = `${prefix}-file`;
    createFile.type = "file";
    createFile.autocomplete = "off";
    fileLabel.htmlFor = createFile.id;
    const fileWrap = make("div", "caldav-field webdav-attachment-field");
    fileWrap.append(fileLabel, createFile);
    const createActions = make("div", "caldav-actions webdav-attachment-create-actions");
    createPreviewButton = make("button", "caldav-discover webdav-attachment-preview", "Preview upload");
    createPreviewButton.type = "button";
    createConfirmButton = make("button", "caldav-discover webdav-attachment-confirm", "Confirm upload");
    createConfirmButton.type = "button";
    createActions.append(createPreviewButton, createConfirmButton);
    createPreviewLine = make("p", "caldav-summary-line webdav-attachment-preview-summary", "");
    createPreviewLine.hidden = true;
    createStatus = make("p", "caldav-status webdav-attachment-create-status", "");
    createStatus.setAttribute("role", "status");
    createStatus.setAttribute("aria-live", "polite");
    createError = make("p", "caldav-error webdav-attachment-create-error", "");
    createError.setAttribute("role", "alert");
    createSection.append(taskWrap, fileWrap, createActions, createPreviewLine, createStatus, createError);
    createSection.hidden = true;
  }

  body.append(form, caution, selectWrap, status, errorLine, remoteSection);
  if (createSection) body.append(createSection);
  body.append(localSection);
  container.replaceChildren(details);

  let generation = 0, busy = false, session = null, lists = [], attachments = [], request = null;
  let localBusy = false;
  let createTasks = [], createPreview = null, createPreviewRaw = null;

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
  function placeholderTask(text) {
    if (!createTaskSelect) return;
    createTaskSelect.replaceChildren();
    const option = make("option", "", text);
    option.value = "";
    createTaskSelect.append(option);
    createTaskSelect.disabled = true;
  }
  if (createSection) {
    placeholderTask("Inspect the vault first");
  }
  function syncCreateControls() {
    if (!createSection) return;
    const hasSession = Boolean(session);
    const listId = select.value;
    const targetId = createTaskSelect?.value || "";
    createTaskSelect.disabled = busy || !hasSession || !listId || createTasks.length === 0;
    createFile.disabled = busy || !hasSession || !listId || createTasks.length === 0;
    const file = createFile.files?.[0] ?? null;
    createPreviewButton.disabled = busy || !hasSession || !file || !targetId;
    createConfirmButton.disabled = busy || !createPreview || createPreview.state !== "ready"
      || createPreview.taskId !== targetId || !file;
    if (createPreview && createPreview.state === "ready") {
      const pending = createConfirmButton.textContent === "Retry uncertain upload";
      if (!pending) createConfirmButton.textContent = "Confirm upload";
    }
  }
  function clearCreateState({ keepTasks } = {}) {
    createPreview = null;
    createPreviewRaw = null;
    if (createPreviewLine) {
      createPreviewLine.textContent = "";
      createPreviewLine.hidden = true;
    }
    if (createStatus) createStatus.textContent = "";
    if (createError) createError.textContent = "";
    if (createFile) createFile.value = "";
    if (createConfirmButton) createConfirmButton.textContent = "Confirm upload";
    if (!keepTasks) {
      createTasks = [];
      if (createTaskSelect) placeholderTask(session ? "Choose a list first" : "Inspect the vault first");
    }
    if (createSection) createSection.hidden = !session;
    syncCreateControls();
  }
  function notifyReset(previous) {
    if (!previous?.sessionId || !onReset) return;
    try { onReset({ sessionId: previous.sessionId }); } catch { /* parent reset is best-effort */ }
  }
  function setBusy(value) {
    busy = value;
    if (!value) request = null;
    endpoint.disabled = username.disabled = password.disabled = passphrase.disabled = value;
    inspectButton.disabled = value;
    select.disabled = value || !session || lists.length === 0;
    for (const button of remoteList.querySelectorAll("button")) button.disabled = value;
    syncCreateControls();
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
    clearCreateState();
    placeholder("Inspect the vault first");
    status.textContent = "";
    errorLine.textContent = "";
    if (!keepInputs) {
      password.value = "";
      passphrase.value = "";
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
    clearCreateState();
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
    const passphraseValue = passphrase.value;
    const previous = session;
    const myGeneration = ++generation;
    request?.abort();
    session = null;
    lists = [];
    clearAttachments();
    clearCreateState();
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
        passphrase: passphraseValue,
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
        clearCreateState();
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
        passphrase: passphraseValue,
        vaultId: parsed.vaultId,
        sessionId: parsed.sessionId,
      };
      clearCreateState();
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
      clearCreateState();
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
    clearCreateState();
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
      if (canCreate) {
        let targetResult = null;
        let targetLoaded = false;
        try {
          targetResult = await onCreateTargets({
            sessionId: session.sessionId,
            listId,
            signal: controller.signal,
          });
          targetLoaded = true;
        } catch (error) {
          if (myGeneration !== generation || !details.open || controller.signal.aborted) return;
          createTasks = [];
          placeholderTask("Tasks unavailable");
          createError.textContent = formatError(error, "Attachment targets");
          syncCreateControls();
        }
        if (myGeneration !== generation || !details.open || controller.signal.aborted) return;
        if (targetLoaded) {
          const tasks = readCreateTargets(targetResult);
          if (!tasks) {
            createTasks = [];
            placeholderTask("Tasks unavailable");
            createError.textContent = "Attachment targets failed: invalid result.";
          } else if (tasks.length === 0) {
            createTasks = [];
            placeholderTask("No eligible tasks in this list");
          } else {
            createTasks = tasks;
            createTaskSelect.replaceChildren();
            const choose = make("option", "", "Choose an existing task");
            choose.value = "";
            createTaskSelect.append(choose);
            for (const task of tasks) {
              const option = make("option", "", task.title.trim() || task.id);
              option.value = task.id;
              createTaskSelect.append(option);
            }
            createTaskSelect.value = "";
          }
          syncCreateControls();
        }
      }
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
        passphrase: session.passphrase,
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

  async function previewCreate() {
    if (busy || !session || !canCreate) return;
    const listId = select.value;
    const taskId = createTaskSelect?.value || "";
    createError.textContent = "";
    createStatus.textContent = "";
    createPreview = null;
    createPreviewRaw = null;
    createConfirmButton.textContent = "Confirm upload";
    createPreviewLine.textContent = "";
    createPreviewLine.hidden = true;
    syncCreateControls();
    if (!listId || !taskId) {
      createError.textContent = "Choose an existing task for the new attachment.";
      return;
    }
    const file = createFile.files?.[0] ?? null;
    if (!file) {
      createError.textContent = "Choose a file to upload.";
      return;
    }
    if (!Number.isSafeInteger(file.size) || file.size <= 0) {
      createError.textContent = "The selected file is empty.";
      return;
    }
    if (file.size > MAX_FILE_BYTES) {
      createError.textContent = "Preview failed: the selected file is larger than the 32 MiB browser limit.";
      return;
    }
    const myGeneration = ++generation;
    request?.abort();
    request = new AbortController();
    const controller = request;
    createStatus.textContent = "Preparing attachment preview…";
    setBusy(true);
    try {
      const result = await onCreatePreview({
        sessionId: session.sessionId,
        listId,
        taskId,
        username: session.username,
        password: session.password,
        passphrase: session.passphrase,
        file,
        signal: controller.signal,
      });
      if (myGeneration !== generation || !details.open || controller.signal.aborted) return;
      const parsed = readCreatePreview(result);
      if (!parsed || parsed.taskId !== taskId) {
        createStatus.textContent = "";
        createError.textContent = "Preview failed: invalid result; nothing was uploaded.";
        setBusy(false);
        return;
      }
      createPreview = parsed;
      createPreviewRaw = result;
      const targetTitle = parsed.taskTitle
        || createTasks.find((task) => task.id === parsed.taskId)?.title || parsed.taskId;
      createPreviewLine.textContent = `${parsed.name} — ${parsed.size} bytes · ${parsed.mime}`
        + ` · SHA-256 ${parsed.sha256} · target ${targetTitle} (${parsed.attachmentId})`;
      createPreviewLine.hidden = false;
      if (parsed.state === "already") {
        createStatus.textContent = "This attachment already exists on the task; no upload is needed.";
        createConfirmButton.textContent = "Already attached";
      } else {
        createStatus.textContent = "Review the preview, then confirm the upload.";
        createConfirmButton.textContent = "Confirm upload";
      }
      setBusy(false);
      if (parsed.state === "ready") createConfirmButton.focus();
    } catch (error) {
      if (myGeneration !== generation || !details.open) return;
      createPreview = null;
      createPreviewRaw = null;
      createStatus.textContent = "";
      createError.textContent = formatError(error, "Preview");
      setBusy(false);
    }
  }

  async function confirmCreate() {
    if (busy || !session || !canCreate || !createPreview || createPreview.state !== "ready") return;
    const listId = select.value;
    const taskId = createTaskSelect?.value || "";
    if (!listId || taskId !== createPreview.taskId) {
      createError.textContent = "The selected task changed after preview; preview again.";
      return;
    }
    const file = createFile.files?.[0] ?? null;
    if (!file) {
      createPreview = null;
      createConfirmButton.textContent = "Confirm upload";
      createPreviewLine.textContent = "";
      createPreviewLine.hidden = true;
      createError.textContent = "The selected file is missing; preview again.";
      syncCreateControls();
      return;
    }
    const fileName = createPreview.name;
    const myGeneration = ++generation;
    request?.abort();
    request = new AbortController();
    const controller = request;
    const retrying = createConfirmButton.textContent === "Retry uncertain upload";
    createError.textContent = "";
    createStatus.textContent = retrying
      ? "Retrying the same staged upload…"
      : "Uploading and verifying the attachment…";
    setBusy(true);
    try {
      const result = await onCreateAttachment({
        sessionId: session.sessionId,
        listId,
        taskId,
        username: session.username,
        password: session.password,
        passphrase: session.passphrase,
        file,
        preview: createPreviewRaw,
        signal: controller.signal,
      });
      if (myGeneration !== generation || !details.open || controller.signal.aborted) return;
      const parsed = readCreateResult(result);
      if (!parsed) {
        createPreview = null;
        createPreviewRaw = null;
        createConfirmButton.textContent = "Confirm upload";
        createStatus.textContent = "";
        createError.textContent = "Upload failed: invalid result; preview again before retrying.";
        setBusy(false);
        return;
      }
      if (parsed.state === "pending") {
        createStatus.textContent = `Upload is uncertain: ${describeDownloadFailure(parsed.reason)} `
          + "Confirm again to retry the same staged upload without creating a duplicate.";
        createConfirmButton.textContent = "Retry uncertain upload";
        setBusy(false);
        createConfirmButton.focus();
        return;
      }
      if (parsed.state === "failed") {
        createPreview = null;
        createPreviewRaw = null;
        createConfirmButton.textContent = "Confirm upload";
        createPreviewLine.textContent = "";
        createPreviewLine.hidden = true;
        createStatus.textContent = "";
        createError.textContent = `Upload failed: ${describeDownloadFailure(parsed.reason)} `
          + "Preview again before retrying.";
        setBusy(false);
        return;
      }
      createPreview = null;
      createPreviewRaw = null;
      createConfirmButton.textContent = "Confirm upload";
      createPreviewLine.textContent = "";
      createPreviewLine.hidden = true;
      createFile.value = "";
      createStatus.textContent = parsed.state === "already"
        ? `Attachment ${fileName} is already attached to the task.`
        : `Uploaded and verified ${fileName}; attachment metadata was appended to the task.`;
      setBusy(false);
    } catch (error) {
      if (myGeneration !== generation || !details.open) return;
      createStatus.textContent = "";
      createError.textContent = formatError(error, "Upload");
      setBusy(false);
    }
  }

  form.addEventListener("submit", inspect);
  for (const input of [endpoint, username, password, passphrase]) {
    input.addEventListener("input", invalidateInspection);
  }
  if (canCreate) {
    const clearPreview = () => {
      createPreview = null;
      createPreviewRaw = null;
      createConfirmButton.textContent = "Confirm upload";
      createPreviewLine.textContent = "";
      createPreviewLine.hidden = true;
      createStatus.textContent = "";
      createError.textContent = "";
      syncCreateControls();
    };
    createTaskSelect.addEventListener("change", () => {
      clearPreview();
      createFile.value = "";
      syncCreateControls();
    });
    createFile.addEventListener("change", () => {
      clearPreview();
      syncCreateControls();
    });
    createPreviewButton.addEventListener("click", previewCreate);
    createConfirmButton.addEventListener("click", confirmCreate);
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
