// WW9 browser panel for safe WebDAV vault migration (format 2 -> format 4)
// and passphrase rotation (format 4 -> format 4).
//
// Uses the existing public API from ./webdav-migration.mjs directly:
//   inspectWebdavMigration(options)  - read-only preflight preview
//   migrateWebdavVault(options)      - confirmed format 2 -> 4 migration/resume
//   rotateWebdavPassphrase(options)  - confirmed format 4 key rewrap/resume
//   createIndexedDbProgressStore()   - durable resumable progress (no secrets)
//
// The current and next passphrases live only in the password inputs and the
// argument passed to the action call; they are never stored in the session
// object, progress record or browser storage. Closing or resetting the panel
// aborts work, clears password/passphrases and discards the read-only preview.
// Every mutating action requires a fresh explicit pause confirmation. The
// preflight itself is read-only and never receives a passphrase.
// No app, transport, storage or HTML-injection code lives in this module.
import {
  inspectWebdavMigration,
  migrateWebdavVault,
  rotateWebdavPassphrase,
  createIndexedDbProgressStore,
} from "./webdav-migration.mjs";

const nextId = { value: 0 };
const SHA256_RE = /^[0-9a-f]{64}$/;
const DEVICE_RE = /^[0-9a-f]{12}$/;
const RESUMABLE_CODES = new Set([
  "http-status", "readback-unreadable", "wrong-passphrase", "snapshot-mismatch",
  "mark-mismatch", "blob-mismatch", "push-conflict", "push-missing", "invalid-progress",
  "timeout", "network-or-cors", "ambiguous-write", "ambiguous-delete", "rollback-failed",
]);
const make = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};
const field = (labelText, input, id) => {
  const label = make("label", "caldav-label webdav-migration-label", labelText);
  label.htmlFor = id;
  input.id = id;
  const wrap = make("div", "caldav-field webdav-migration-field");
  wrap.append(label, input);
  return wrap;
};
const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isCount = (value) => Number.isSafeInteger(value) && value >= 0;

function formatError(error, action) {
  const code = error?.code;
  const message = error?.message || "unknown error";
  if (code === "unauthorized") {
    return `${action} failed: 401 Unauthorized. Check the username and password.`;
  }
  if (code === "forbidden") {
    return `${action} failed: 403 Forbidden. This account cannot access the vault.`;
  }
  if (code === "network-or-cors") {
    return `${action} failed: network or CORS error. Check the connection and the server's allowed origin.`;
  }
  if (code === "timeout") return `${action} failed: ${message.replace(/\.$/, "")}.`;
  if (code === "aborted") return `${action} cancelled.`;
  if (code === "invalid-endpoint") return `${action} failed: ${message}.`;
  if (code === "invalid-credentials") {
    return `${action} failed: invalid WebDAV username or password.`;
  }
  if (code === "writers-not-paused") {
    return `${action} failed: confirm that all other writers are paused before changing the vault; no changes were made.`;
  }
  if (code === "already-encrypted") {
    return action === "Migration"
      ? `${action} failed: the vault is already encrypted and this browser has no staged migration to resume; use Rotate passphrase to change its passphrase.`
      : `${action} failed: the vault is already encrypted.`;
  }
  if (code === "not-encrypted") {
    return `${action} failed: only an encrypted format-4 vault can rotate its passphrase; no changes were made.`;
  }
  if (code === "invalid-passphrase") {
    return `${action} failed: enter a non-empty, well-formed vault passphrase; no changes were made.`;
  }
  if (code === "wrong-passphrase") {
    return `${action} failed: the passphrase does not open this vault; no changes were made.`;
  }
  if (code === "conditional-writes-unsupported") {
    return `${action} failed: the server does not provide or honor strong ETag conditional writes; no changes were made.`;
  }
  if (code === "locks-busy") {
    return `${action} blocked: another Lists tab is already running a WebDAV migration, rotation or sync for this vault. Wait for it to finish or close the other tab, then inspect again before retrying; no changes were made.`;
  }
  if (code === "locks-unavailable") {
    return `${action} failed: exclusive Web Locks are unavailable in this browser; no changes were made. Use a browser with Web Locks, then inspect again.`;
  }
  if (code === "pending-edits" || code === "ack-not-merged") {
    const paths = Array.isArray(error?.details?.paths) ? error.details.paths : [];
    const count = paths.length ? ` (${paths.length} path${paths.length === 1 ? "" : "s"})` : "";
    const reason = code === "pending-edits"
      ? "a local WebDAV queue still has pending edits"
      : "a local WebDAV queue has acknowledged edits that are not merged locally";
    return `${action} blocked: ${reason}${count}. Drain and verify every queue before migration, then inspect again; no changes were made.`;
  }
  if (code === "unresolved-return") {
    return `${action} blocked: a retained WebDAV return is unresolved. Resolve it before changing this vault's encryption, then inspect again; no changes were made.`;
  }
  if (code === "unresolved-attachment") {
    return `${action} blocked: a retained WebDAV attachment is unresolved. Resolve it before changing this vault's encryption, then inspect again; no changes were made.`;
  }
  if (code === "migration-pending") {
    return `${action} blocked: finish or resume the staged WebDAV migration or rotation before retrying; no changes were made.`;
  }
  if (code === "unexpected-storage-entry" || code === "migration-needed") {
    return `${action} failed: ${message.replace(/\.$/, "")}; no changes were made.`;
  }
  if ([
    "vault-changed", "format-changed", "header-changed", "stale-inventory",
    "unstable-inventory", "unstable-source", "source-changed", "endpoint-mismatch",
    "invalid-inventory", "header-mismatch", "expected-header-mismatch", "stale-header",
    "stale-preview", "preview-stale",
  ].includes(code)) {
    return `${action} failed: ${message.replace(/\.$/, "")}; re-inspect the vault before trying again.`;
  }
  if (code === "unsupported-vault") {
    return `${action} failed: ${message.replace(/\.$/, "")}; no changes were made.`;
  }
  if (code === "progress-unavailable") {
    return `${action} failed: ${message.replace(/\.$/, "")}; no changes were made.`;
  }
  if (code === "invalid-progress" || code === "progress-conflict") {
    return `${action} failed: ${message.replace(/\.$/, "")}; no changes were made.`;
  }
  return `${action} failed: ${message}`;
}

function readDigest(...candidates) {
  for (const candidate of candidates) {
    if (typeof candidate === "string" && SHA256_RE.test(candidate)) return candidate;
  }
  return null;
}

function readErrorDigest(error) {
  return readDigest(
    error?.details?.headerSha256,
    error?.details?.expectedHeaderSha256,
    error?.details?.headerDigest,
    error?.details?.header?.sha256,
    error?.headerSha256,
    error?.expectedHeaderSha256,
  );
}

function readPreviewFields(result) {
  if (!isPlainObject(result) || result.state !== "preview" || result.format !== 2) return null;
  if (typeof result.vaultId !== "string" || !result.vaultId.trim()) return null;
  const counts = {};
  for (const key of ["registers", "logs", "snapshots", "marks", "blobs", "push", "backups"]) {
    if (!isCount(result[key])) return null;
    counts[key] = result[key];
  }
  if (!Array.isArray(result.devices) || !result.devices.every((device) => typeof device === "string" && device)) {
    return null;
  }
  if (typeof result.conditionalWrites !== "boolean") return null;
  return {
    vaultId: result.vaultId,
    ...counts,
    devices: result.devices.slice(),
    conditionalWrites: result.conditionalWrites,
  };
}

function describePreview(preview) {
  const conditional = preview.conditionalWrites
    ? "supported"
    : "not supported (strong ETag missing; migration is blocked)";
  return `Format 2 plaintext vault ${preview.vaultId}: ${preview.registers} register(s), `
    + `${preview.devices.length} device(s), ${preview.logs} log(s), ${preview.snapshots} snapshot(s), `
    + `${preview.marks} mark(s), ${preview.blobs} attachment(s), ${preview.push} push file(s), `
    + `${preview.backups} backup(s). Conditional writes: ${conditional}.`;
}

function readMigrationResult(result) {
  if (!isPlainObject(result) || result.state !== "completed" || result.kind !== "encryption") return null;
  if (result.format !== 4 || typeof result.vaultId !== "string" || !result.vaultId.trim()) return null;
  if (typeof result.device !== "string" || !DEVICE_RE.test(result.device)) return null;
  if (!Number.isSafeInteger(result.seq) || result.seq < 1) return null;
  if (!isCount(result.registers)) return null;
  const { staged, cleared } = result;
  if (!isPlainObject(staged) || !isPlainObject(cleared)) return null;
  if (staged.snapshot !== 1 || staged.mark !== 1 || !isCount(staged.blobs) || !isCount(staged.push)) return null;
  for (const key of ["logs", "snapshots", "marks", "blobs", "backups"]) {
    if (!isCount(cleared[key])) return null;
  }
  return {
    vaultId: result.vaultId,
    device: result.device,
    seq: result.seq,
    registers: result.registers,
    staged: { snapshot: staged.snapshot, mark: staged.mark, blobs: staged.blobs, push: staged.push },
    cleared: {
      logs: cleared.logs,
      snapshots: cleared.snapshots,
      marks: cleared.marks,
      blobs: cleared.blobs,
      backups: cleared.backups,
    },
  };
}

function describeMigrationResult(result) {
  return `Migration completed: vault ${result.vaultId}, format 4, ${result.registers} register(s); `
    + `staged ${result.staged.snapshot} snapshot, ${result.staged.mark} mark, `
    + `${result.staged.blobs} attachment(s), ${result.staged.push} push file(s); `
    + `cleared ${result.cleared.logs} log(s), ${result.cleared.snapshots} snapshot(s), `
    + `${result.cleared.marks} mark(s), ${result.cleared.blobs} attachment(s), `
    + `${result.cleared.backups} backup(s). State: completed; progress cleared.`;
}

function readRotationResult(result) {
  if (!isPlainObject(result) || result.state !== "completed" || result.kind !== "rotation") return null;
  if (result.format !== 4 || typeof result.vaultId !== "string" || !result.vaultId.trim()) return null;
  if (typeof result.headerSha256 !== "string" || !SHA256_RE.test(result.headerSha256)) return null;
  if (!(typeof result.wrote === "boolean" || result.wrote === null)) return null;
  if (result.resumedAlreadyCommitted !== undefined && typeof result.resumedAlreadyCommitted !== "boolean") return null;
  if (result.httpStatus !== undefined && result.httpStatus !== null && !isCount(result.httpStatus)) return null;
  return {
    vaultId: result.vaultId,
    headerSha256: result.headerSha256,
    wrote: result.wrote,
    httpStatus: result.httpStatus ?? null,
    resumedAlreadyCommitted: result.resumedAlreadyCommitted === true,
  };
}

function describeRotationResult(result) {
  let writeNote;
  if (result.resumedAlreadyCommitted) {
    writeNote = " Resumed after the new header was already committed.";
  } else if (result.wrote === true) {
    writeNote = " Wrote: yes.";
  } else if (result.wrote === false) {
    writeNote = " Wrote: no (the target header was already present).";
  } else {
    writeNote = " The write response was ambiguous; the target header was verified by readback.";
  }
  return `Rotation completed: vault ${result.vaultId}, format 4. Only vault.json was rewritten.`
    + writeNote + " State: completed; progress cleared.";
}

function isResumable(error) {
  if (!error) return false;
  if (error.pending === true || error.postWrite === true) return true;
  return RESUMABLE_CODES.has(error.code);
}

export function mountWebdavMigrationPanel(container, options = {}) {
  if (!container?.append) throw new TypeError("mountWebdavMigrationPanel requires a container element");
  const inspectFn = typeof options?.inspect === "function" ? options.inspect
    : typeof options?.inspectWebdavMigration === "function" ? options.inspectWebdavMigration
      : inspectWebdavMigration;
  const migrateFn = typeof options?.migrate === "function" ? options.migrate
    : typeof options?.migrateWebdavVault === "function" ? options.migrateWebdavVault
      : migrateWebdavVault;
  const rotateFn = typeof options?.rotate === "function" ? options.rotate
    : typeof options?.rotateWebdavPassphrase === "function" ? options.rotateWebdavPassphrase
      : rotateWebdavPassphrase;
  const createProgressStore = typeof options?.createProgressStore === "function"
    ? options.createProgressStore : createIndexedDbProgressStore;
  let progressStore = options?.progressStore ?? options?.progress ?? null;

  const prefix = `webdav-migration-panel-${nextId.value += 1}`;
  const details = make("details", "caldav-panel webdav-migration-panel");
  details.dataset.state = "idle";
  const body = make("div", "caldav-body webdav-migration-body");
  details.append(make("summary", "caldav-summary webdav-migration-summary", "WebDAV vault migration"), body);

  const form = make("form", "caldav-form webdav-migration-form");
  form.noValidate = true;
  const endpoint = make("input", "caldav-endpoint webdav-migration-endpoint");
  Object.assign(endpoint, {
    type: "url", inputMode: "url", autocomplete: "off", placeholder: "https://example.test/dav/",
    spellcheck: false,
  });
  const username = make("input", "caldav-username webdav-migration-username");
  Object.assign(username, { type: "text", autocomplete: "off", spellcheck: false });
  const password = make("input", "caldav-password webdav-migration-password");
  Object.assign(password, { type: "password", autocomplete: "off" });
  const currentPassphrase = make("input", "caldav-passphrase webdav-migration-current-passphrase");
  Object.assign(currentPassphrase, { type: "password", autocomplete: "off", spellcheck: false });
  const nextPassphrase = make("input", "caldav-passphrase webdav-migration-next-passphrase");
  Object.assign(nextPassphrase, { type: "password", autocomplete: "off", spellcheck: false });
  const confirmPassphrase = make("input", "caldav-passphrase webdav-migration-confirm-passphrase");
  Object.assign(confirmPassphrase, { type: "password", autocomplete: "off", spellcheck: false });
  form.append(
    field("WebDAV endpoint", endpoint, `${prefix}-endpoint`),
    field("Username (optional)", username, `${prefix}-username`),
    field("Password (optional)", password, `${prefix}-password`),
    field("Current vault passphrase (format 4)", currentPassphrase, `${prefix}-current-passphrase`),
    field("Next vault passphrase", nextPassphrase, `${prefix}-next-passphrase`),
    field("Confirm next vault passphrase", confirmPassphrase, `${prefix}-confirm-passphrase`),
  );

  const caution = make("p", "caldav-summary-line webdav-migration-caution",
    "Inspect the vault read-only first. Migration rewrites a plaintext format-2 vault in place "
    + "to encrypted format 4; rotation rewrites only vault.json of a format-4 vault. Ordinary "
    + "WebDAV servers are not atomic, so pause and explicitly confirm that all other writers "
    + "are paused before either action. The current and next passphrases stay only in these "
    + "inputs: they are cleared when the panel closes or resets and are never saved. "
    + "Interrupted operations resume by repeating the same action with the same endpoint and "
    + "passphrases; the progress record contains no passphrase or unwrapped key.");
  caution.id = `${prefix}-caution`;
  form.setAttribute("aria-describedby", caution.id);

  const pauseId = `${prefix}-paused`;
  const pause = make("input", "webdav-migration-pause");
  pause.type = "checkbox";
  pause.id = pauseId;
  pause.name = "writersPaused";
  pause.setAttribute("aria-describedby", caution.id);
  const pauseLabel = make("label", "caldav-label webdav-migration-label webdav-migration-pause-label",
    "I confirm all other writers to this vault are paused");
  pauseLabel.htmlFor = pauseId;
  const pauseWrap = make("div", "webdav-migration-pause-field");
  pauseWrap.append(pause, pauseLabel);
  form.append(pauseWrap);

  const actions = make("div", "caldav-actions webdav-migration-inspect-actions");
  const inspectButton = make("button", "caldav-discover webdav-migration-inspect", "Inspect vault (read-only)");
  inspectButton.type = "submit";
  const resetButton = make("button", "caldav-reset webdav-migration-reset", "Reset");
  resetButton.type = "button";
  actions.append(inspectButton, resetButton);
  form.append(actions);

  const status = make("p", "caldav-status webdav-migration-status", "");
  status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");
  const errorLine = make("p", "caldav-error webdav-migration-error", "");
  errorLine.setAttribute("role", "alert");
  const preview = make("p", "caldav-summary-line webdav-migration-preview", "");
  preview.hidden = true;

  const actionSection = make("div", "caldav-field webdav-migration-run");
  const actionHint = make("p", "caldav-summary-line webdav-migration-action-hint", "Inspect the vault first.");
  const migrateButton = make("button", "caldav-preview webdav-migration-migrate", "Migrate vault to format 4");
  migrateButton.type = "button";
  migrateButton.disabled = true;
  const rotateButton = make("button", "caldav-preview webdav-migration-rotate", "Rotate passphrase");
  rotateButton.type = "button";
  rotateButton.disabled = true;
  const actionStatus = make("p", "caldav-status webdav-migration-action-status", "");
  actionStatus.setAttribute("role", "status");
  actionStatus.setAttribute("aria-live", "polite");
  const actionResult = make("p", "caldav-sync-result webdav-migration-result", "");
  actionResult.setAttribute("role", "status");
  actionResult.setAttribute("aria-live", "polite");
  const actionError = make("p", "caldav-error caldav-sync-error webdav-migration-action-error", "");
  actionError.setAttribute("role", "alert");
  actionSection.append(actionHint, migrateButton, rotateButton, actionStatus, actionResult, actionError);

  const resumeNote = make("p", "caldav-summary-line webdav-migration-resume-note",
    "Resumable state: an interrupted action leaves progress in this browser's IndexedDB "
    + "without the passphrase or unwrapped key. Keep other writers paused, enter the same "
    + "endpoint and passphrases, confirm the pause again and repeat the same action to resume "
    + "or retry. A completed action clears its progress.");

  body.append(form, caution, status, errorLine, preview, actionSection, resumeNote);
  container.replaceChildren(details);

  let generation = 0;
  let busy = false;
  let session = null;
  let request = null;

  function clearActionOutput() {
    actionStatus.textContent = "";
    actionResult.textContent = "";
    actionResult.removeAttribute("data-state");
    actionError.textContent = "";
  }
  function readCredentials() {
    const user = username.value;
    const pass = password.value;
    if (Boolean(user) !== Boolean(pass)) {
      throw new Error("Enter both username and password, or leave both empty.");
    }
    return user ? { username: user, password: pass } : {};
  }
  function updateActions() {
    const pinnedDigest = Boolean(session && readDigest(session.headerSha256));
    const migrateCompatible = Boolean(pinnedDigest
      && (session.format === 4 || (session.format === 2
        && session.preview?.conditionalWrites === true)));
    const rotateCompatible = Boolean(pinnedDigest && session.format === 4);
    migrateButton.textContent = session?.format === 4
      ? "Resume interrupted migration"
      : "Migrate vault to format 4";
    migrateButton.disabled = Boolean(busy || !migrateCompatible || !pause.checked);
    rotateButton.disabled = Boolean(busy || !rotateCompatible || !pause.checked);
    if (!session) {
      actionHint.textContent = "Inspect the vault first; preflight is read-only.";
    } else if (session.format === 2) {
      actionHint.textContent = session.preview?.conditionalWrites
        ? "Format 2 plaintext vault ready: confirm the writers pause to enable migration."
        : "Format 2 vault blocked: the server did not advertise strong ETag conditional writes.";
    } else {
      actionHint.textContent = "Encrypted format 4 vault: rotate its passphrase, or use "
        + "Migrate / resume only to finish an interrupted migration staged in this browser.";
    }
  }
  function setBusy(value) {
    busy = value;
    if (!value) request = null;
    for (const input of [endpoint, username, password, currentPassphrase, nextPassphrase, confirmPassphrase, pause]) {
      input.disabled = value;
    }
    inspectButton.disabled = value;
    updateActions();
  }
  function clearPreview() {
    session = null;
    pause.checked = false;
    preview.textContent = "";
    preview.hidden = true;
    status.textContent = "";
    errorLine.textContent = "";
    clearActionOutput();
    details.dataset.state = "idle";
  }
  function dropInspectionPin() {
    session = null;
    pause.checked = false;
    preview.textContent = "";
    preview.hidden = true;
    status.textContent = "";
    errorLine.textContent = "";
    updateActions();
  }
  function invalidateInspection() {
    request?.abort();
    request = null;
    generation += 1;
    clearPreview();
    setBusy(false);
  }
  function resetPanel({ keepFields }) {
    request?.abort();
    request = null;
    generation += 1;
    password.value = "";
    currentPassphrase.value = "";
    nextPassphrase.value = "";
    confirmPassphrase.value = "";
    pause.checked = false;
    if (!keepFields) {
      endpoint.value = "";
      username.value = "";
    }
    clearPreview();
    setBusy(false);
  }
  function getProgressStore() {
    if (progressStore) return progressStore;
    progressStore = createProgressStore();
    return progressStore;
  }

  async function inspect(event) {
    event.preventDefault();
    if (busy) return;
    const endpointValue = endpoint.value.trim();
    if (!endpointValue) {
      errorLine.textContent = "Enter a WebDAV endpoint.";
      return;
    }
    let credentials;
    try {
      credentials = readCredentials();
    } catch (error) {
      errorLine.textContent = error.message;
      return;
    }
    const myGeneration = ++generation;
    request?.abort();
    request = new AbortController();
    const controller = request;
    session = null;
    pause.checked = false;
    preview.textContent = "";
    preview.hidden = true;
    errorLine.textContent = "";
    clearActionOutput();
    status.textContent = "Inspecting vault (read-only)…";
    details.dataset.state = "inspecting";
    setBusy(true);
    try {
      const result = await inspectFn({
        endpoint: endpointValue,
        ...credentials,
        signal: controller.signal,
      });
      if (myGeneration !== generation || !details.open || controller.signal.aborted) return;
      if (isPlainObject(result) && result.format === 4) {
        const digest = readDigest(result.headerSha256, result.expectedHeaderSha256);
        if (!digest) {
          clearPreview();
          errorLine.textContent = "Inspection failed: the encrypted vault header digest is missing or invalid; no action was pinned.";
          setBusy(false);
          return;
        }
        const vaultId = typeof result.vaultId === "string" && result.vaultId.trim() ? result.vaultId : null;
        session = {
          endpoint: endpointValue,
          username: credentials.username ?? "",
          password: credentials.password ?? "",
          format: 4,
          vaultId,
          preview: null,
          headerSha256: digest,
        };
        preview.textContent = `Encrypted format 4 vault${vaultId ? ` ${vaultId}` : ""} detected (header digest pinned). `
          + "Passphrase rotation is available. If a migration was interrupted after its header commit, "
          + "use Migrate / resume with the passphrase used for that migration.";
        preview.hidden = false;
        status.textContent = "Inspected encrypted format 4 vault; passphrase rotation is available.";
        errorLine.textContent = "";
        details.dataset.state = "previewed";
        setBusy(false);
        return;
      }
      const fields = readPreviewFields(result);
      if (!fields) {
        clearPreview();
        errorLine.textContent = "Inspection failed: invalid result; no vault details reported.";
        setBusy(false);
        return;
      }
      const digest = readDigest(result?.headerSha256, result?.expectedHeaderSha256);
      if (!digest) {
        clearPreview();
        errorLine.textContent = "Inspection failed: the vault header digest is missing or invalid; no action was pinned.";
        setBusy(false);
        return;
      }
      const parsed = { ...fields, headerSha256: digest };
      session = {
        endpoint: endpointValue,
        username: credentials.username ?? "",
        password: credentials.password ?? "",
        format: 2,
        vaultId: parsed.vaultId,
        preview: parsed,
        headerSha256: digest,
      };
      preview.textContent = describePreview(parsed);
      preview.hidden = false;
      status.textContent = `Inspected format 2 vault ${parsed.vaultId}; preflight is read-only.`;
      details.dataset.state = "previewed";
      setBusy(false);
    } catch (error) {
      if (myGeneration !== generation || !details.open) return;
      if (error?.code === "already-encrypted") {
        const digest = readErrorDigest(error);
        if (!digest) {
          clearPreview();
          errorLine.textContent = "Inspection failed: the encrypted vault header digest is missing or invalid; no action was pinned.";
          setBusy(false);
          return;
        }
        const vaultId = typeof error?.details?.vaultId === "string" && error.details.vaultId.trim()
          ? error.details.vaultId : null;
        session = {
          endpoint: endpointValue,
          username: credentials.username ?? "",
          password: credentials.password ?? "",
          format: 4,
          vaultId,
          preview: null,
          headerSha256: digest,
        };
        preview.textContent = `Encrypted format 4 vault${vaultId ? ` ${vaultId}` : ""} detected (header digest pinned). `
          + "Passphrase rotation is available. If a migration was interrupted after its header commit, "
          + "use Migrate / resume with the passphrase used for that migration.";
        preview.hidden = false;
        status.textContent = "Inspected encrypted format 4 vault; passphrase rotation is available.";
        errorLine.textContent = "";
        details.dataset.state = "previewed";
        setBusy(false);
        return;
      }
      clearPreview();
      status.textContent = "";
      errorLine.textContent = formatError(error, "Inspection");
      setBusy(false);
    }
  }

  async function runAction(kind) {
    if (busy || !details.open) return;
    const actionName = kind === "migrate" ? "Migration" : "Rotation";
    if (!session || !readDigest(session.headerSha256)) {
      actionError.textContent = `${actionName} failed: inspect the vault first so its current header digest can be pinned.`;
      return;
    }
    if (!pause.checked) {
      actionError.textContent = `${actionName} failed: confirm that all other writers are paused before changing the vault; no changes were made.`;
      return;
    }
    if (kind === "rotate" && session.format !== 4) {
      actionError.textContent = `${actionName} failed: only an encrypted format-4 vault can rotate its passphrase; no changes were made.`;
      return;
    }
    if (kind === "migrate" && session.format === 2 && session.preview?.conditionalWrites !== true) {
      actionError.textContent = `${actionName} failed: the server did not advertise strong ETag conditional writes; no changes were made.`;
      return;
    }
    const currentValue = currentPassphrase.value;
    const nextValue = nextPassphrase.value;
    const confirmValue = confirmPassphrase.value;
    if (kind === "migrate") {
      if (!nextValue) {
        actionError.textContent = `${actionName} failed: enter the next vault passphrase.`;
        return;
      }
      if (nextValue !== confirmValue) {
        actionError.textContent = `${actionName} failed: the next vault passphrase and confirmation do not match.`;
        return;
      }
    } else {
      if (!currentValue) {
        actionError.textContent = `${actionName} failed: enter the current vault passphrase.`;
        return;
      }
      if (!nextValue) {
        actionError.textContent = `${actionName} failed: enter the next vault passphrase.`;
        return;
      }
      if (nextValue !== confirmValue) {
        actionError.textContent = `${actionName} failed: the next vault passphrase and confirmation do not match.`;
        return;
      }
    }
    let store;
    try {
      store = getProgressStore();
    } catch (error) {
      actionStatus.textContent = "";
      actionResult.textContent = "";
      actionError.textContent = formatError(error, actionName);
      details.dataset.state = "failed";
      return;
    }
    const myGeneration = ++generation;
    request?.abort();
    request = new AbortController();
    const controller = request;
    const credentials = session.username
      ? { username: session.username, password: session.password } : {};
    const payload = kind === "migrate" ? {
      endpoint: session.endpoint,
      ...credentials,
      passphrase: nextValue,
      expectedHeaderSha256: session.headerSha256,
      confirmWritersPaused: true,
      progress: store,
      signal: controller.signal,
    } : {
      endpoint: session.endpoint,
      ...credentials,
      currentPassphrase: currentValue,
      nextPassphrase: nextValue,
      expectedHeaderSha256: session.headerSha256,
      confirmWritersPaused: true,
      progress: store,
      signal: controller.signal,
    };
    pause.checked = false;
    actionStatus.textContent = `${actionName} pending…`;
    actionResult.textContent = "";
    actionError.textContent = "";
    details.dataset.state = "running";
    setBusy(true);
    try {
      const result = await (kind === "migrate" ? migrateFn : rotateFn)(payload);
      if (myGeneration !== generation || !details.open || controller.signal.aborted) return;
      const parsed = kind === "migrate"
        ? readMigrationResult(result) : readRotationResult(result);
      if (!parsed) {
        dropInspectionPin();
        actionStatus.textContent = "";
        actionResult.textContent = "";
        actionError.textContent = `${actionName} failed: invalid result; no completion reported.`;
        actionResult.removeAttribute("data-state");
        details.dataset.state = "failed";
        setBusy(false);
        return;
      }
      currentPassphrase.value = "";
      nextPassphrase.value = "";
      confirmPassphrase.value = "";
      pause.checked = false;
      clearPreview();
      details.dataset.state = "completed";
      actionStatus.textContent = `${actionName} completed.`;
      actionResult.textContent = kind === "migrate"
        ? describeMigrationResult(parsed) : describeRotationResult(parsed);
      actionResult.dataset.state = "completed";
      setBusy(false);
    } catch (error) {
      if (myGeneration !== generation || !details.open || controller.signal.aborted) return;
      dropInspectionPin();
      actionStatus.textContent = "";
      actionResult.textContent = "";
      actionError.textContent = formatError(error, actionName);
      if (isResumable(error)) {
        details.dataset.state = "resumable";
        actionResult.dataset.state = "resumable";
        actionResult.textContent = "State: interrupted. Inspect the vault again to pin its current "
          + "header, then confirm the pause and repeat the same action with the same endpoint and "
          + "passphrases to resume retained progress or retry. Progress is stored in this browser "
          + "without the passphrase or unwrapped key.";
      } else {
        details.dataset.state = "failed";
        actionResult.dataset.state = "failed";
      }
      setBusy(false);
    }
  }

  form.addEventListener("submit", inspect);
  for (const input of [endpoint, username, password]) {
    input.addEventListener("input", () => {
      invalidateInspection();
    });
  }
  for (const input of [currentPassphrase, nextPassphrase, confirmPassphrase]) {
    input.addEventListener("input", () => {
      if (busy) {
        invalidateInspection();
        return;
      }
      clearActionOutput();
      if (details.dataset.state === "completed") details.dataset.state = session ? "previewed" : "idle";
    });
  }
  pause.addEventListener("change", () => {
    if (!busy) updateActions();
  });
  migrateButton.addEventListener("click", () => runAction("migrate"));
  rotateButton.addEventListener("click", () => runAction("rotate"));
  resetButton.addEventListener("click", () => resetPanel({ keepFields: false }));
  details.addEventListener("toggle", () => {
    if (!details.open) resetPanel({ keepFields: true });
  });
  updateActions();
  return details;
}
