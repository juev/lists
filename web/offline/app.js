"use strict";

const DB_NAME = "lists-offline";
const DB_VERSION = 4;
const ALL_STORES = ["lists", "tasks", "filters", "settings", "imports", "order"];
const MAX_IMPORT_BYTES = 5 * 1024 * 1024;

const state = {
  lists: [], tasks: [], settings: {}, importMeta: null, order: new Map(),
  view: "inbox", editing: null,
};
const els = {};
let dbPromise = null;
let caldavStore = null;
let webdavStore = null;
let webdavAttachmentStore = null;
let channel = null;
let fieldCounter = 0;
let orderCounter = Math.floor(Math.random() * 1000);
let toastTimer = null;
let menuOpen = false;
const mobileQuery = window.matchMedia("(max-width: 720px)");

const $ = id => document.getElementById(id);
const pad = n => String(n).padStart(2, "0");
const localDate = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const localDateTime = (d = new Date()) => `${localDate(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const normalizeText = value => String(value ?? "").replace(/\r\n?/g, "\n");

function defaultInbox() {
  return {
    id: "inbox", name: "", color: "", icon: "", archived: false, sort: "due",
    showDone: false, defaultPriority: "none", defaultDueToday: false,
  };
}

function node(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === "class") el.className = value;
    else if (key === "text") el.textContent = value;
    else if (key === "dataset") Object.assign(el.dataset, value);
    else if (key === "style") el.style.cssText = value;
    else if (key.startsWith("on")) el.addEventListener(key.slice(2), value);
    else if (key in el) el[key] = value;
    else el.setAttribute(key, value);
  }
  for (const child of children.flat()) {
    if (child !== null && child !== undefined && child !== false) el.append(child);
  }
  return el;
}

function toast(text) {
  const el = $("toast");
  el.textContent = String(text);
  el.style.display = "block";
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.style.display = "none"; }, 4000);
}

/* IndexedDB */

async function loadCaldavStore() {
  if (caldavStore) return caldavStore;
  const module = await import("./caldav-store.mjs");
  if (!Array.isArray(module.CALDAV_STORES) || typeof module.createCaldavStores !== "function" ||
    typeof module.recordCaldavEdit !== "function") {
    throw new Error("CalDAV local bookkeeping is unavailable.");
  }
  caldavStore = module;
  return caldavStore;
}
async function loadWebdavStore() {
  if (webdavStore) return webdavStore;
  const module = await import("./webdav-store.mjs");
  if (!Array.isArray(module.WEBDAV_STORES) || typeof module.createWebdavStores !== "function" ||
    typeof module.recordWebdavEdit !== "function") {
    throw new Error("WebDAV local bookkeeping is unavailable.");
  }
  webdavStore = module;
  return webdavStore;
}
async function loadWebdavAttachmentStore() {
  if (webdavAttachmentStore) return webdavAttachmentStore;
  const module = await import("./webdav-attachment-store.mjs");
  if (!Array.isArray(module.WEBDAV_ATTACHMENT_STORES) || typeof module.createWebdavAttachmentStores !== "function" ||
    typeof module.commitWebdavAttachment !== "function" || typeof module.listWebdavAttachments !== "function" ||
    typeof module.loadWebdavAttachment !== "function") {
    throw new Error("WebDAV attachment storage is unavailable.");
  }
  webdavAttachmentStore = module;
  return webdavAttachmentStore;
}
function taskTransactionStores() {
  return ["tasks", "order", ...caldavStore.CALDAV_STORES, ...webdavStore.WEBDAV_STORES];
}

function openDB() {
  if (!dbPromise) dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = event => {
      const db = req.result;
      const stores = { lists: "id", tasks: "id", filters: "id", settings: "key", imports: "id", order: "key" };
      for (const [name, keyPath] of Object.entries(stores)) {
        if (!db.objectStoreNames.contains(name)) db.createObjectStore(name, { keyPath });
      }
      caldavStore.createCaldavStores(db);
      webdavStore.createWebdavStores(db);
      webdavAttachmentStore.createWebdavAttachmentStores(db);
      // Seed only a brand-new database; v1/v2/v3 rows are preserved on upgrade.
      if (event.oldVersion === 0) {
        const tx = req.transaction;
        tx.objectStore("lists").put(defaultInbox());
        tx.objectStore("order").put({ key: "list:inbox", value: 0 });
      }
    };
    req.onsuccess = () => { req.result.onversionchange = () => req.result.close(); resolve(req.result); };
    req.onerror = () => reject(req.error || new Error("Could not open local storage."));
    req.onblocked = () => reject(new Error("Local storage is blocked by another open tab."));
  });
  return dbPromise;
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error("Local storage transaction failed."));
    tx.onabort = () => reject(tx.error || new Error("Local storage transaction was aborted."));
  });
}
function requestPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("Local storage request failed."));
  });
}

async function readAll() {
  const db = await openDB();
  const tx = db.transaction(ALL_STORES, "readonly");
  const done = txDone(tx);
  const values = await Promise.all(ALL_STORES.map(name => requestPromise(tx.objectStore(name).getAll())));
  await done;
  const [lists, tasks, filters, settings, imports, order] = values;
  return { lists, tasks, filters, settings, imports, order };
}
const isPriority = value => ["none", "low", "medium", "high"].includes(value);
async function saveSetting(key, value) {
  const db = await openDB();
  const tx = db.transaction("settings", "readwrite");
  const done = txDone(tx);
  tx.objectStore("settings").put({ key, value });
  await done;
}
const WEBDAV_ADD_BLOCKED = "Tasks cannot be added to a WebDAV-bound list. This manual write slice only edits title and notes of existing tasks.";
const WEBDAV_COMPLETE_BLOCKED = "WebDAV-bound tasks cannot be completed or reopened. This manual write slice only edits title and notes.";
const WEBDAV_FIELDS_BLOCKED = "WebDAV-bound tasks only support editing title and notes in this manual write slice.";
const WEBDAV_SIDECAR_MISSING = "This task is not an eligible WebDAV task, so it cannot be edited here.";

async function webdavBindingFor(tx, listId) {
  if (typeof listId !== "string" || !listId) return null;
  return (await requestPromise(tx.objectStore(webdavStore.WEBDAV_STORES[0]).get(listId))) || null;
}
async function webdavTaskFor(tx, taskId) {
  if (typeof taskId !== "string" || !taskId) return null;
  return (await requestPromise(tx.objectStore(webdavStore.WEBDAV_STORES[1]).get(taskId))) || null;
}
function changedTaskFields(current, next) {
  const keys = new Set([...Object.keys(current), ...Object.keys(next)]);
  return [...keys].filter(field => {
    const before = current[field];
    const after = next[field];
    if (before === after) return false;
    if (before && after && typeof before === "object" && typeof after === "object") {
      try { return JSON.stringify(before) !== JSON.stringify(after); } catch { return true; }
    }
    return true;
  });
}
async function addTask(title, listId) {
  const list = state.lists.find(entry => entry.id === listId) || defaultInbox();
  const task = {
    id: crypto.randomUUID ? crypto.randomUUID() : `task-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    list: list.id, parent: null, title, notes: "", start: null,
    due: list.defaultDueToday ? localDate() : null, remind: null,
    priority: isPriority(list.defaultPriority) ? list.defaultPriority : "none",
    tags: [], repeat: null, done: null, wontDo: false, project: false, attachments: [],
  };
  const db = await openDB();
  const tx = db.transaction(taskTransactionStores(), "readwrite");
  const done = txDone(tx);
  try {
    if (await webdavBindingFor(tx, list.id)) throw new Error(WEBDAV_ADD_BLOCKED);
    tx.objectStore("tasks").put(task);
    tx.objectStore("order").put({ key: `task:${task.id}`, value: Date.now() * 1000000 + (orderCounter++ % 1000000) });
    await caldavStore.recordCaldavEdit(tx, null, task);
    await done;
    return task;
  } catch (err) {
    try { tx.abort(); } catch {}
    await done.catch(() => {});
    throw err;
  }
}
class TaskConflictError extends Error {
  constructor(fields) {
    const names = fields.map(field => field === "title" ? "Title" : field === "notes" ? "Notes" : field);
    const label = names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}` : names[0];
    super(`${label} changed in another tab or sync. Nothing was saved; your draft is still here. Match the latest value and save again, or copy your draft and Cancel to review the task.`);
    this.name = "TaskConflictError";
    this.fields = fields;
  }
}
async function updateTask(id, apply, options = {}) {
  const expected = options.expected || null;
  const db = await openDB();
  return webdavStore.withWebdavLocalEditGuard(db, { taskId: id }, async () => {
    const tx = db.transaction(taskTransactionStores(), "readwrite");
    const done = txDone(tx);
    try {
      const current = await requestPromise(tx.objectStore("tasks").get(id));
      if (!current) throw new Error("This task no longer exists.");
      const updated = apply(current);
      if (expected) {
        const conflicts = Object.keys(expected).filter(field =>
          current[field] !== expected[field] && updated[field] !== current[field]);
        if (conflicts.length) throw new TaskConflictError(conflicts);
      }
      const bound = await webdavBindingFor(tx, current.list);
      const nextBound = updated.list === current.list ? bound : await webdavBindingFor(tx, updated.list);
      if (bound || nextBound) {
        const changed = changedTaskFields(current, updated);
        if (changed.some(field => field !== "title" && field !== "notes")) {
          if (changed.includes("done") || changed.includes("wontDo")) throw new Error(WEBDAV_COMPLETE_BLOCKED);
          throw new Error(WEBDAV_FIELDS_BLOCKED);
        }
        const sidecar = await webdavTaskFor(tx, id);
        if (!sidecar || sidecar.taskId !== id || sidecar.listId !== current.list) {
          throw new Error(WEBDAV_SIDECAR_MISSING);
        }
      }
      tx.objectStore("tasks").put(updated);
      await caldavStore.recordCaldavEdit(tx, current, updated);
      await webdavStore.recordWebdavEdit(tx, current, updated);
      await done;
      return updated;
    } catch (err) {
      try { tx.abort(); } catch {}
      await done.catch(() => {});
      throw err;
    }
  });
}
const setDone = (id, value) => updateTask(id, current => ({ ...current, done: value, wontDo: false }));
function notifyChanged() {
  try { if (channel) channel.postMessage({ type: "changed" }); } catch {}
}

/* Rendering */

function listName(list) {
  if (!list) return "";
  return list.id === "inbox" ? "Inbox" : list.name || "Untitled list";
}
const orderOf = key => state.order.has(key) ? state.order.get(key) : Number.MAX_SAFE_INTEGER;
function applyAppearance(value) {
  const mode = value === "light" || value === "dark" ? value : "system";
  document.documentElement.classList.toggle("light", mode === "light");
  document.documentElement.classList.toggle("dark", mode === "dark");
  if (els.appearance.value !== mode) els.appearance.value = mode;
}

function renderNav() {
  for (const button of els.views.querySelectorAll(".nav")) {
    const active = state.view === button.dataset.view;
    button.classList.toggle("on", active);
    if (active) button.setAttribute("aria-current", "page"); else button.removeAttribute("aria-current");
  }
  const lists = state.lists
    .filter(list => list.id !== "inbox" && !list.archived)
    .sort((a, b) => orderOf(`list:${a.id}`) - orderOf(`list:${b.id}`) || listName(a).localeCompare(listName(b)));
  els.listsSection.hidden = lists.length === 0;
  els.lists.replaceChildren(...lists.map(list => {
    const active = state.view === `list:${list.id}`;
    return node("button", {
      type: "button", class: "nav" + (active ? " on" : ""), dataset: { view: `list:${list.id}` },
      "aria-current": active ? "page" : null, onclick: () => setView(`list:${list.id}`),
    },
    node("span", {
      class: "dot", style: /^#[0-9a-fA-F]{6}$/.test(list.color) ? `background-color:${list.color}` : "",
    }), node("span", { text: listName(list) }));
  }));
}

function visibleTasks(listsById) {
  if (state.view === "all") return state.tasks.slice();
  if (state.view === "completed") return state.tasks.filter(task => task.done);
  if (state.view !== "inbox" && !state.view.startsWith("list:")) return [];
  const id = state.view === "inbox" ? "inbox" : state.view.slice(5);
  const list = listsById.get(id);
  return state.tasks.filter(task => task.list === id && (!list || list.showDone || !task.done));
}

function renderMeta(task, listsById, tasksById, showList) {
  const parts = [];
  if (showList) {
    const list = listsById.get(task.list);
    parts.push(node("span", {
      text: listName(list) || task.list,
      style: list && /^#[0-9a-fA-F]{6}$/.test(list.color) ? `color:${list.color}` : "",
    }));
  }
  const add = (text, cls = "") => parts.push(node("span", { class: cls, text }));
  if (task.parent) add(`Parent: ${(tasksById.get(task.parent) || {}).title || task.parent}`);
  if (task.priority && task.priority !== "none") add(`Priority: ${task.priority}`,
    task.priority === "high" ? "prio-high" : task.priority === "medium" ? "prio-medium" : "");
  if (task.due) add(`Due: ${task.due}`);
  if (task.done) add(`${task.wontDo ? "Closed" : "Done"}: ${task.done}`);
  for (const tag of Array.isArray(task.tags) ? task.tags : []) add(`#${tag}`);
  if (Array.isArray(task.attachments) && task.attachments.length) add(`Attachments: ${task.attachments.length} (metadata only)`);
  return parts.length ? node("div", { class: "meta" }, parts) : null;
}

function renderEditForm(editing) {
  const titleId = `edit-title-${++fieldCounter}`;
  const notesId = `edit-notes-${++fieldCounter}`;
  const title = node("input", {
    type: "text", id: titleId, name: "title", required: true, autocomplete: "off", value: editing.title,
  });
  const notes = node("textarea", { id: notesId, name: "notes", rows: 3, value: editing.notes });
  const error = node("p", { class: "form-error", role: "alert" });
  const save = node("button", { type: "submit", class: "link", text: "Save" });
  const cancel = node("button", { type: "button", class: "link", text: "Cancel",
    onclick: () => { state.editing = null; render(); } });
  title.addEventListener("input", () => { editing.title = title.value; });
  notes.addEventListener("input", () => { editing.notes = notes.value; });
  const form = node("form", { class: "edit-form" },
    node("label", { htmlFor: titleId, text: "Title" }), title,
    node("label", { htmlFor: notesId, text: "Notes" }), notes,
    node("div", { class: "edit-actions" }, save, cancel), error);
  form.addEventListener("submit", async event => {
    event.preventDefault();
    const patch = {};
    if (title.value !== editing.baseTitle) {
      const nextTitle = title.value.trim();
      if (!nextTitle) {
        error.textContent = "Title cannot be empty.";
        title.focus();
        return;
      }
      patch.title = nextTitle;
    }
    if (notes.value !== editing.baseNotes) patch.notes = notes.value;
    if (!Object.keys(patch).length) {
      state.editing = null;
      render();
      return;
    }
    const expected = {};
    if ("title" in patch) expected.title = editing.observed.title;
    if ("notes" in patch) expected.notes = editing.observed.notes;
    error.textContent = "";
    save.disabled = true;
    try {
      await updateTask(editing.id, current => ({ ...current, ...patch }), { expected });
      state.editing = null;
      notifyChanged();
      await load();
      toast("Task saved");
    } catch (err) {
      error.textContent = err.message || "Could not save task.";
      save.disabled = false;
    }
  });
  return form;
}

function renderTasks() {
  const listsById = new Map(state.lists.map(list => [list.id, list]));
  const tasksById = new Map(state.tasks.map(task => [task.id, task]));
  const viewTitles = { inbox: "Inbox", all: "All", completed: "Completed" };
  els.viewTitle.textContent = viewTitles[state.view] || listName(listsById.get(state.view.slice(5))) || "List";
  const tasks = visibleTasks(listsById).sort((a, b) =>
    orderOf(`task:${a.id}`) - orderOf(`task:${b.id}`) || String(a.id).localeCompare(String(b.id)));
  if (!tasks.length) {
    els.tasks.replaceChildren(node("div", { class: "empty", text: "No tasks" }));
    return;
  }
  const showList = state.view === "all" || state.view === "completed";
  els.tasks.replaceChildren(...tasks.map(task => {
    const check = node("button", {
      type: "button", class: "check" + (task.done ? " done" : ""),
      "aria-label": `${task.done ? "Reopen" : "Complete"} ${task.title}`,
      "aria-pressed": task.done ? "true" : "false",
    }, node("span", { class: "check-box", text: task.done ? "✓" : "" }));
    check.addEventListener("click", async () => {
      check.disabled = true;
      const nextDone = task.done ? null : localDateTime();
      try {
        const updated = await setDone(task.id, nextDone);
        notifyChanged();
        await load();
        toast(updated.done ? "Task completed" : "Task reopened");
      } catch (err) {
        toast(err.message || "Could not update task.");
        check.disabled = false;
      }
    });
    const edit = node("button", {
      type: "button", class: "link edit-btn", "aria-label": `Edit ${task.title}`, text: "Edit",
      onclick: () => {
        const notes = normalizeText(task.notes);
        state.editing = {
          id: task.id, baseTitle: task.title, baseNotes: notes,
          observed: { title: task.title, notes: task.notes },
          title: task.title, notes,
        };
        render();
        const input = els.tasks.querySelector('.edit-form input[name="title"]');
        if (input) input.focus();
      },
    });
    return node("article", { class: "task", dataset: { taskId: task.id, done: task.done ? "true" : "false" } },
      node("div", { class: "row" }, check,
        node("div", { class: "title" }, node("span", {
          class: "title-text" + (task.done ? " done" : ""), text: task.title,
        })), edit),
      renderMeta(task, listsById, tasksById, showList),
      state.editing && state.editing.id === task.id ? renderEditForm(state.editing) : null);
  }));
}

function renderImportMeta() {
  const meta = state.importMeta;
  if (!meta) {
    els.importMeta.textContent = "No import yet.";
    return;
  }
  const counts = meta.counts || {};
  const lines = [
    `Imported from ${meta.sourceName || "JSON file"}`,
    `Exported: ${meta.exported || "not given"} · Imported at: ${meta.importedAt || "unknown"}`,
    `${counts.lists || 0} lists, ${counts.tasks || 0} tasks, ${counts.filters || 0} filters, ${counts.attachments || 0} attachment metadata entries.`,
  ];
  if (counts.attachments > 0) {
    lines.push("Attachment files are not included in a Lists JSON export; only their metadata was kept.");
  }
  els.importMeta.textContent = lines.join("\n");
}

function render() {
  renderNav();
  renderTasks();
  renderImportMeta();
}
function setMenuOpen(open, { focusToggle = false } = {}) {
  menuOpen = Boolean(open) && mobileQuery.matches;
  if (els.sidebar) els.sidebar.classList.toggle("open", menuOpen);
  if (els.menuButton) els.menuButton.setAttribute("aria-expanded", menuOpen ? "true" : "false");
  if (!menuOpen && mobileQuery.matches) {
    for (const panel of [$("caldav-panel"), $("webdav-panel"), $("webdav-attachment-panel"), $("webdav-migration-panel")]) {
      panel.querySelector("details[open]")?.removeAttribute("open");
    }
  }
  if (focusToggle && mobileQuery.matches && els.menuButton) els.menuButton.focus();
}
function setView(view) {
  state.view = view;
  state.editing = null;
  const closeMenu = menuOpen;
  if (closeMenu) setMenuOpen(false);
  render();
  if (closeMenu) els.menuButton.focus();
}
function applyLoaded(data) {
  state.lists = data.lists;
  state.tasks = data.tasks;
  state.order = new Map(data.order.map(entry => [entry.key, entry.value]));
  state.settings = Object.fromEntries(data.settings.map(entry => [entry.key, entry.value]));
  state.importMeta = data.imports.find(entry => entry.id === "latest") || null;
  if (state.view.startsWith("list:") && !state.lists.some(list => list.id === state.view.slice(5))) {
    state.view = "inbox";
  }
}
async function load() {
  applyLoaded(await readAll());
  applyAppearance(state.settings.appearance || "system");
  render();
}
function targetListId() {
  if (state.view.startsWith("list:")) {
    const id = state.view.slice(5);
    if (state.lists.some(list => list.id === id)) return id;
  }
  return "inbox";
}

/* Import: minimal v1 graph validation; opaque metadata stays untouched. */

function validateImport(root) {
  const fail = message => { throw new Error(`Import rejected: ${message}`); };
  const check = (ok, message) => { if (!ok) fail(message); };
  const optionalString = value => value === undefined || value === null || typeof value === "string";
  const optionalDate = value => {
    if (value == null) return true;
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?$/.test(value)) return false;
    const minute = value.length === 10 ? `${value}T00:00` : value;
    const date = new Date(`${minute}:00Z`);
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 16) === minute;
  };
  check(isObject(root), "the file must contain a JSON object.");
  check(root.format === "lists", 'not a Lists export (format must be "lists").');
  check(Number.isInteger(root.version), "version must be an integer.");
  check(root.version <= 1, `this file uses Lists JSON version ${root.version}; this offline candidate supports version 1 only.`);
  check(root.version === 1, `unsupported Lists JSON version ${root.version}; only version 1 is supported.`);
  check(Array.isArray(root.lists), "lists must be an array.");
  check(Array.isArray(root.tasks), "tasks must be an array.");
  check(root.filters === undefined || Array.isArray(root.filters), "filters must be an array when present.");

  const byId = (rows, kind) => {
    const map = new Map();
    rows.forEach((row, index) => {
      check(isObject(row) && typeof row.id === "string" && row.id, `${kind}[${index}].id must be a non-empty string.`);
      check(!map.has(row.id), `duplicate ${kind} id "${row.id}".`);
      map.set(row.id, row);
    });
    return map;
  };
  const lists = byId(root.lists, "lists");
  root.lists.forEach((list, index) => {
    check((list.name === undefined || typeof list.name === "string") &&
      (list.color === undefined || typeof list.color === "string") &&
      (list.archived === undefined || typeof list.archived === "boolean") &&
      (list.showDone === undefined || typeof list.showDone === "boolean"),
    `lists[${index}] has an invalid field shape.`);
  });

  const tasks = byId(root.tasks, "tasks");
  for (const [index, item] of root.tasks.entries()) {
    const path = `tasks[${index}]`;
    check(typeof item.list === "string" && (item.list === "inbox" || lists.has(item.list)),
      `${path}.list must refer to a list in the file or "inbox".`);
    check(optionalString(item.parent) && typeof item.title === "string" && item.title.trim(),
      `${path} needs a nonempty title and a null or string parent.`);
    check(item.notes === undefined || typeof item.notes === "string", `${path}.notes must be a string.`);
    check(item.priority === undefined || isPriority(item.priority),
      `${path}.priority must be none, low, medium, or high.`);
    check(["start", "due", "remind", "done"].every(field => optionalDate(item[field])),
      `${path} has an invalid date field.`);
    check(["wontDo", "project"].every(field => item[field] === undefined || typeof item[field] === "boolean"),
      `${path} has an invalid boolean field.`);
    check(!(item.wontDo === true && !item.done), `${path}.wontDo requires a done date.`);
    check(item.tags === undefined || (Array.isArray(item.tags) && item.tags.every(tag => typeof tag === "string")),
      `${path}.tags must be an array of strings.`);
    if (item.attachments !== undefined) {
      check(Array.isArray(item.attachments), `${path}.attachments must be an array.`);
      item.attachments.forEach((attachment, attachmentIndex) => {
        const at = `${path}.attachments[${attachmentIndex}]`;
        check(isObject(attachment), `${at} must be an object.`);
        check(typeof attachment.name === "string" && attachment.name.length > 0 &&
          typeof attachment.mime === "string" && typeof attachment.sha256 === "string" &&
          /^[0-9a-f]{64}$/i.test(attachment.sha256), `${at} has invalid attachment metadata.`);
        check(Number.isSafeInteger(attachment.size) && attachment.size > 0,
          `${at}.size must be a positive safe integer.`);
      });
    }
  }
  root.tasks.forEach((item, index) => {
    let parent = item.parent;
    const seen = new Set([item.id]);
    while (parent !== undefined && parent !== null) {
      const row = tasks.get(parent);
      check(row, `tasks[${index}].parent must refer to another task in the file.`);
      check(!seen.has(parent), `tasks[${index}].parent creates a cycle.`);
      seen.add(parent);
      parent = row.parent;
    }
  });
  byId(root.filters || [], "filters");
  for (const [index, filter] of (root.filters || []).entries()) {
    check(filter.name === undefined || typeof filter.name === "string", `filters[${index}].name must be a string.`);
    check(isObject(filter.spec), `filters[${index}].spec must be an object.`);
  }
  return root;
}

async function importIntoEmpty(root, sourceName) {
  const db = await openDB();
  const syncStores = [...caldavStore.CALDAV_STORES, ...webdavStore.WEBDAV_STORES];
  const tx = db.transaction(["lists", "tasks", "filters", "imports", "order", ...syncStores], "readwrite");
  const done = txDone(tx);
  const [listsStore, tasksStore, filtersStore, importsStore, orderStore] =
    ["lists", "tasks", "filters", "imports", "order"].map(name => tx.objectStore(name));
  const syncObjectStores = syncStores.map(name => tx.objectStore(name));
  try {
    const [lists, tasks, filters, imports, ...syncRows] = await Promise.all(
      [listsStore, tasksStore, filtersStore, importsStore, ...syncObjectStores].map(store => requestPromise(store.getAll())));
    if (tasks.length || filters.length || imports.length || syncRows.some(rows => rows.length) ||
      lists.some(list => list.id !== "inbox")) {
      await done;
      throw new Error("Import requires an empty candidate: this app already has local tasks, imported data, or a CalDAV or WebDAV binding or pending sync data. Nothing was changed.");
    }
    const hasInbox = lists.some(list => list.id === "inbox");
    const fileInbox = root.lists.find(list => list.id === "inbox");
    if (fileInbox) listsStore.put(fileInbox); else if (!hasInbox) listsStore.put(defaultInbox());
    if (!hasInbox) orderStore.put({ key: "list:inbox", value: 0 });
    const putOrdered = (store, prefix, rows) => rows.forEach((row, index) => {
      if (prefix === "list:" && row.id === "inbox") return;
      store.put(row);
      orderStore.put({ key: prefix + row.id, value: index + 1 });
    });
    const rootFilters = root.filters || [];
    putOrdered(listsStore, "list:", root.lists);
    putOrdered(tasksStore, "task:", root.tasks);
    putOrdered(filtersStore, "filter:", rootFilters);
    const meta = {
      id: "latest", sourceName: String(sourceName), importedAt: new Date().toISOString(),
      exported: typeof root.exported === "string" ? root.exported : null,
      format: root.format, version: root.version,
      returnBase: { format: root.format, version: root.version, lists: root.lists, tasks: root.tasks },
      counts: {
        lists: root.lists.filter(list => list.id !== "inbox").length,
        inboxTasks: root.tasks.filter(item => item.list === "inbox").length,
        tasks: root.tasks.length, filters: rootFilters.length,
        attachments: root.tasks.reduce((total, item) =>
          total + (Array.isArray(item.attachments) ? item.attachments.length : 0), 0),
      },
    };
    const known = ["format", "version", "exported", "lists", "tasks", "filters"];
    const extra = Object.fromEntries(Object.entries(root).filter(([key]) => !known.includes(key)));
    if (Object.keys(extra).length) meta.extraRoot = extra;
    importsStore.put(meta);
    await done;
    return meta;
  } catch (err) {
    try { tx.abort(); } catch {}
    throw err;
  }
}

function setImportStatus(text, kind) {
  els.importStatus.textContent = text;
  els.importStatus.className = "import-status" + (kind ? ` ${kind}` : "");
}
async function handleImport(file) {
  setImportStatus("Importing…", "");
  try {
    if (file.size > MAX_IMPORT_BYTES) throw new Error("Import rejected: file is too large (limit 5 MB).");
    let bytes;
    try { bytes = await file.arrayBuffer(); } catch { throw new Error("Import rejected: the file could not be read."); }
    if (bytes.byteLength > MAX_IMPORT_BYTES) throw new Error("Import rejected: file is too large (limit 5 MB).");
    let text;
    try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
    catch { throw new Error("Import rejected: file is not valid UTF-8."); }
    let parsed;
    try { parsed = JSON.parse(text); } catch (err) {
      throw new Error(`Import rejected: invalid JSON (${err && err.message ? err.message : "could not parse file"}).`);
    }
    const meta = await importIntoEmpty(validateImport(parsed), file.name);
    $("browser-return").dispatchEvent(new Event("baseline-imported"));
    notifyChanged();
    await load();
    setImportStatus(
      `Imported from ${meta.sourceName}: ${meta.counts.lists} lists, ${meta.counts.tasks} tasks, ${meta.counts.filters} filters, ${meta.counts.attachments} attachment metadata entries.`,
      "ok");
  } catch (err) {
    setImportStatus(err.message || "Import failed; nothing was changed.", "error");
  }
}

/* Portable version-1 JSON export: fresh readonly snapshot, stable order, raw records. */

function orderValue(orderMap, key) {
  return orderMap.has(key) ? orderMap.get(key) : Number.MAX_SAFE_INTEGER;
}
function orderedRows(rows, prefix, orderMap) {
  return rows.slice().sort((a, b) =>
    orderValue(orderMap, prefix + a.id) - orderValue(orderMap, prefix + b.id) ||
    String(a.id).localeCompare(String(b.id)));
}
function orderedExportTasks(tasks, orderMap) {
  const sorted = orderedRows(tasks, "task:", orderMap);
  const byId = new Map(sorted.map(task => [task.id, task]));
  const children = new Map();
  const roots = [];
  for (const task of sorted) {
    const parent = task.parent;
    if (typeof parent === "string" && parent !== task.id && byId.has(parent)) {
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent).push(task);
    } else roots.push(task);
  }
  const out = [];
  const seen = new Set();
  for (const root of [...roots, ...sorted]) {
    const pending = [root];
    while (pending.length) {
      const task = pending.pop();
      if (seen.has(task.id)) continue;
      seen.add(task.id);
      out.push(task);
      const descendants = children.get(task.id) || [];
      for (let i = descendants.length - 1; i >= 0; i--) pending.push(descendants[i]);
    }
  }
  return out;
}
function buildExport(data, now = new Date()) {
  const orderMap = new Map(data.order.map(entry => [entry.key, entry.value]));
  return {
    format: "lists",
    version: 1,
    exported: localDateTime(now),
    lists: orderedRows(data.lists, "list:", orderMap),
    tasks: orderedExportTasks(data.tasks, orderMap),
    filters: orderedRows(data.filters, "filter:", orderMap),
  };
}
function formatSize(bytes) {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
function downloadText(fileName, text) {
  const blob = new Blob([text], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return blob.size;
}
async function handleExport() {
  els.exportButton.disabled = true;
  try {
    const payload = buildExport(await readAll());
    const text = `${JSON.stringify(payload, null, 2)}\n`;
    const fileName = `lists-export-${localDate()}.json`;
    const bytes = downloadText(fileName, text);
    if (bytes > MAX_IMPORT_BYTES) {
      els.exportStatus.className = "import-status error";
      els.exportStatus.textContent = `Downloaded ${fileName} (${formatSize(bytes)}), but the copy is too large for the current browser importer (5 MB limit); this browser cannot import it. Keep the file as your data copy.`;
    } else {
      els.exportStatus.className = "import-status ok";
      els.exportStatus.textContent = `Downloaded ${fileName} (${formatSize(bytes)}). This is a portable copy: attachment bytes, the trash, sync credentials and device settings are not included; it is not a full device backup.`;
    }
  } catch (err) {
    els.exportStatus.className = "import-status error";
    els.exportStatus.textContent = err.message || "Could not export local data.";
  } finally {
    els.exportButton.disabled = false;
  }
}

/* WebDAV attachments: explicit read-only GET, verified local copies (WW5). */

const attachmentSessions = new Map();
let attachmentSessionCounter = 0;
const newAttachmentSessionId = () => crypto.randomUUID
  ? crypto.randomUUID()
  : `attach-${Date.now()}-${attachmentSessionCounter += 1}-${Math.random().toString(16).slice(2)}`;

function normalizeAttachmentCredentials(username, password) {
  const noUser = username === undefined || username === null || username === "";
  const noPass = password === undefined || password === null || password === "";
  if (noUser && noPass) return { username: undefined, password: undefined };
  if (noUser) {
    throw Object.assign(new Error("A password requires a WebDAV username."), { code: "invalid-credentials" });
  }
  if (typeof username !== "string" || /[\r\n:]/.test(username)) {
    throw Object.assign(new Error("Invalid WebDAV username."), { code: "invalid-credentials" });
  }
  if (typeof password !== "string" || /[\r\n]/.test(password)) {
    throw Object.assign(new Error("Invalid WebDAV password."), { code: "invalid-credentials" });
  }
  return { username, password };
}

async function inspectWebdavAttachments(selection) {
  const { readWebdavInventory } = await import("./webdav-read.mjs");
  const { projectWebdavAttachments } = await import("./webdav-attachment-map.mjs");
  const credentials = normalizeAttachmentCredentials(selection?.username, selection?.password);
  const inventory = await readWebdavInventory({
    endpoint: selection?.endpoint,
    username: credentials.username,
    password: credentials.password,
    passphrase: selection?.passphrase,
    signal: selection?.signal,
  });
  if (!inventory || inventory.strict !== true || inventory.complete !== true
    || ![2, 4].includes(inventory.vault?.format) || typeof inventory.vault?.id !== "string" || !inventory.vault.id
    || typeof inventory.endpoint !== "string" || !inventory.endpoint
    || !(inventory.vaultHeader instanceof Uint8Array) || !(inventory.registers instanceof Map)) {
    throw new Error("WebDAV vault inventory is incomplete.");
  }
  const names = new Map();
  for (const register of inventory.registers.values()) {
    if (register?.kind === "list" && register.field === "name" && typeof register.id === "string") {
      names.set(register.id, register.value);
    }
  }
  const lists = [];
  const addList = (id) => {
    let projection;
    try {
      projection = projectWebdavAttachments(inventory.registers, { listId: id });
    } catch (error) {
      if (id === "inbox") return;
      if (["list-deleted", "list-not-found", "malformed-list", "invalid-list-id"].includes(error?.code)) return;
      throw error;
    }
    if (id === "inbox") {
      lists.push({ id: "inbox", name: "Inbox", attachmentCount: projection.attachments.length });
      return;
    }
    const rawName = names.get(id);
    const name = typeof rawName === "string" && rawName.trim() ? rawName : id;
    lists.push({ id, name, attachmentCount: projection.attachments.length });
  };
  addList("inbox");
  for (const id of [...names.keys()].sort()) {
    if (id !== "inbox") addList(id);
  }
  lists.sort((left, right) =>
    (left.id === "inbox" ? 0 : 1) - (right.id === "inbox" ? 0 : 1)
    || left.name.localeCompare(right.name) || left.id.localeCompare(right.id));
  const sessionId = newAttachmentSessionId();
  attachmentSessions.set(sessionId, {
    endpoint: inventory.endpoint,
    vaultId: inventory.vault.id,
    vaultHeader: new Uint8Array(inventory.vaultHeader),
    inventory,
  });
  return { sessionId, vaultId: inventory.vault.id, lists };
}

const abortedError = () => Object.assign(new Error("WebDAV attachment list was cancelled."), { code: "aborted" });

function attachmentSession(sessionId) {
  const session = attachmentSessions.get(sessionId);
  if (!session) {
    throw Object.assign(new Error("The inspected vault expired. Inspect the vault again."), {
      code: "session-expired",
    });
  }
  return session;
}

// Large attachment downloads, commits and verification passes use whole-buffer
// WebCrypto/IndexedDB copies. Serialize them across tabs with Web Locks where
// available (falling back to a per-page queue) so concurrent tabs cannot
// multiply the bounded 32 MiB working set.
const ATTACHMENT_LOCK_NAME = "lists-offline-webdav-attachments";
let attachmentLocalQueue = Promise.resolve();
function withAttachmentWorkLock(task) {
  const run = async () => task();
  if (typeof navigator !== "undefined" && navigator.locks
    && typeof navigator.locks.request === "function") {
    return navigator.locks.request(ATTACHMENT_LOCK_NAME, { mode: "exclusive" }, run);
  }
  const next = attachmentLocalQueue.then(run, run);
  attachmentLocalQueue = next.catch(() => {});
  return next;
}

async function loadWebdavAttachments({ sessionId, listId, signal }) {
  const session = attachmentSession(sessionId);
  if (signal?.aborted) throw abortedError();
  const { projectWebdavAttachments } = await import("./webdav-attachment-map.mjs");
  const projection = projectWebdavAttachments(session.inventory.registers, { listId });
  let locals = [];
  try {
    locals = await withAttachmentWorkLock(async () => {
      if (signal?.aborted) throw abortedError();
      const db = await openDB();
      return webdavAttachmentStore.listWebdavAttachments(db, {
        vaultId: session.vaultId,
        vaultHeader: session.vaultHeader,
        listRemoteId: projection.listRemoteId,
      }, { signal });
    });
  } catch (error) {
    if (error?.code === "aborted" || signal?.aborted) throw abortedError();
    locals = [];
  }
  const localByMetadata = new Map();
  for (const local of locals) {
    localByMetadata.set(`${local.attachmentId}\u0000${local.sha256}\u0000${local.size}`, local);
  }
  return {
    listRemoteId: projection.listRemoteId,
    attachments: projection.attachments.map((attachment) => {
      const local = localByMetadata.get(
        `${attachment.id}\u0000${attachment.sha256}\u0000${attachment.size}`,
      );
      return {
        id: attachment.id,
        taskId: attachment.taskId,
        taskTitle: attachment.taskTitle,
        name: attachment.name,
        mime: attachment.mime,
        size: attachment.size,
        sha256: attachment.sha256,
        available: Boolean(local),
        localKey: local?.key ?? null,
      };
    }),
  };
}

async function downloadWebdavAttachmentForSession(selection) {
  const { sessionId, listId, attachmentId, signal } = selection || {};
  const session = attachmentSession(sessionId);
  if (signal?.aborted) return { state: "failed", reason: "aborted" };
  let credentials;
  try {
    credentials = normalizeAttachmentCredentials(selection?.username, selection?.password);
  } catch (error) {
    return { state: "failed", reason: error?.code || "invalid-credentials" };
  }
  const { projectWebdavAttachments } = await import("./webdav-attachment-map.mjs");
  const projection = projectWebdavAttachments(session.inventory.registers, { listId });
  const attachment = projection.attachments.find((entry) => entry.id === attachmentId);
  if (!attachment) return { state: "failed", reason: "attachment-not-found" };
  return withAttachmentWorkLock(async () => {
    if (signal?.aborted) return { state: "failed", reason: "aborted" };
    const { downloadWebdavAttachment } = await import("./webdav-attachment.mjs");
    const result = await downloadWebdavAttachment({
      endpoint: session.endpoint,
      username: credentials.username,
      password: credentials.password,
      passphrase: selection?.passphrase,
      vaultHeader: new Uint8Array(session.vaultHeader),
      metadata: { sha256: attachment.sha256, size: attachment.size },
      signal,
    });
    if (result.state !== "downloaded") {
      return { state: "failed", reason: result.reason || "download-failed" };
    }
    if (signal?.aborted) return { state: "failed", reason: "aborted" };
    try {
      const db = await openDB();
      if (signal?.aborted) return { state: "failed", reason: "aborted" };
      const stored = await webdavAttachmentStore.commitWebdavAttachment(db, {
        vaultId: session.vaultId,
        vaultHeader: session.vaultHeader,
        listRemoteId: projection.listRemoteId,
        attachment: {
          id: attachment.id,
          taskId: attachment.taskId,
          taskTitle: attachment.taskTitle,
          name: attachment.name,
          mime: attachment.mime,
          size: attachment.size,
          sha256: attachment.sha256,
        },
        result,
        signal,
      });
      return { state: "stored", key: stored.key, sha256: stored.sha256, size: stored.size };
    } catch (error) {
      if (error?.code === "aborted" || signal?.aborted) {
        return { state: "failed", reason: "aborted" };
      }
      return { state: "failed", reason: "stored-invalid" };
    }
  });
}

async function createWebdavAttachmentForSession(selection) {
  const { sessionId, username, password, passphrase, listId, taskId, file, signal, preview } = selection;
  const session = attachmentSession(sessionId);
  return withAttachmentWorkLock(async () => {
    const {
      previewWebdavAttachmentCreate,
      applyWebdavAttachmentCreate,
      assertWebdavAttachmentTaskNotBound,
    } = await import("./webdav-attachment-create.mjs");
    const guard = async ({ endpoint, vaultId, listId: guardListId, taskId: guardTaskId }) => {
      const db = await openDB();
      await assertWebdavAttachmentTaskNotBound(db, {
        endpoint, vaultId, listId: guardListId, taskId: guardTaskId,
      });
    };
    const options = { endpoint: session.endpoint, username, password, passphrase, file, signal, guard };
    return preview ? applyWebdavAttachmentCreate(options, preview) : previewWebdavAttachmentCreate({
      ...options, vaultId: session.vaultId, vaultHeader: session.vaultHeader, listId, taskId,
    });
  });
}

async function administerWebdavVault(operation, options) {
  const { migrateWebdavVault, rotateWebdavPassphrase } = await import("./webdav-migration.mjs");
  const { preflightWebdavMigrationBindings, finalizeWebdavMigrationBindings } = await import("./webdav-migration-bindings.mjs");
  const { requireNoStagedWebdavReturns } = await import("./browser-return-run.mjs");
  const { requireNoStagedWebdavAttachments } = await import("./webdav-attachment-create.mjs");
  const db = await openDB();
  const hooks = {
    beforeMigration: async (info) => {
      await requireNoStagedWebdavReturns(info.endpoint);
      await requireNoStagedWebdavAttachments(info.endpoint);
      if (operation === "migrate") await preflightWebdavMigrationBindings(db, info);
    },
  };
  return operation === "migrate"
    ? migrateWebdavVault({ ...options, ...hooks, afterMigration: info => finalizeWebdavMigrationBindings(db, info) })
    : rotateWebdavPassphrase({ ...options, ...hooks });
}

async function listLocalWebdavAttachments() {
  return withAttachmentWorkLock(async () => {
    const db = await openDB();
    return webdavAttachmentStore.listWebdavAttachments(db);
  });
}

async function readLocalWebdavAttachment(key) {
  return withAttachmentWorkLock(async () => {
    const db = await openDB();
    const record = await webdavAttachmentStore.loadWebdavAttachment(db, key);
    if (!record) throw new Error("Stored local attachment was not found.");
    return record;
  });
}

function triggerInertLocalCopy(record) {
  const blob = new Blob([record.bytes], { type: "application/octet-stream" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = record.name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function openLocalWebdavAttachment({ key }) {
  const popup = window.open("", "_blank");
  try {
    const record = await readLocalWebdavAttachment(key);
    if (!popup) throw new Error("The browser blocked opening the local copy; use Download local copy.");
    popup.opener = null;
    const doc = popup.document;
    doc.title = record.name;
    const heading = doc.createElement("h1");
    heading.textContent = record.name;
    const pre = doc.createElement("pre");
    pre.textContent = new TextDecoder("utf-8").decode(record.bytes);
    doc.body.append(heading, pre);
  } catch (error) {
    try { popup?.close(); } catch { /* already closed */ }
    throw error;
  }
}

async function saveLocalWebdavAttachment({ key }) {
  triggerInertLocalCopy(await readLocalWebdavAttachment(key));
}

/* Service worker and UI wiring */

async function registerWorker() {
  if (!("serviceWorker" in navigator)) {
    els.offlineStatus.textContent = "Offline mode unavailable";
    return;
  }
  els.offlineStatus.textContent = "Caching app files…";
  try {
    await navigator.serviceWorker.register("./sw.js");
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) {
      await new Promise(resolve => navigator.serviceWorker.addEventListener("controllerchange", resolve, { once: true }));
    }
    els.offlineStatus.textContent = navigator.serviceWorker.controller ? "Ready offline" : "Offline ready after reload";
  } catch {
    els.offlineStatus.textContent = "Offline mode unavailable";
  }
}

function bindUI() {
  Object.assign(els, {
    menuButton: $("menu-button"), sidebar: $("sidebar"),
    views: $("views"), listsSection: $("lists-section"), lists: $("lists"),
    appearance: $("appearance"), importFile: $("import-file"),
    importStatus: $("import-status"), importMeta: $("import-meta"),
    exportButton: $("export-button"), exportStatus: $("export-status"),
    viewTitle: $("view-title"), offlineStatus: $("offline-status"),
    tasks: $("tasks"), addForm: $("add-form"), newTask: $("new-task"), addButton: $("add-button"),
  });
  els.menuButton.addEventListener("click", () => setMenuOpen(!menuOpen));
  document.addEventListener("keydown", event => {
    if (event.key === "Escape" && menuOpen) {
      event.preventDefault();
      setMenuOpen(false, { focusToggle: true });
    }
  });
  const onBreakpointChange = () => setMenuOpen(false);
  if (mobileQuery.addEventListener) mobileQuery.addEventListener("change", onBreakpointChange);
  else if (mobileQuery.addListener) mobileQuery.addListener(onBreakpointChange);
  els.views.addEventListener("click", event => {
    const button = event.target.closest("button[data-view]");
    if (button) setView(button.dataset.view);
  });
  els.addForm.addEventListener("submit", async event => {
    event.preventDefault();
    const title = els.newTask.value.trim();
    if (!title) return els.newTask.focus();
    els.addButton.disabled = true;
    try {
      await addTask(title, targetListId());
      notifyChanged();
      els.newTask.value = "";
      await load();
      toast("Task added");
    } catch (err) {
      toast(err.message || "Could not add task.");
    } finally {
      els.addButton.disabled = false;
      els.newTask.focus();
    }
  });
  els.appearance.addEventListener("change", async () => {
    const value = els.appearance.value;
    try {
      await saveSetting("appearance", value);
      state.settings.appearance = value;
      applyAppearance(value);
      notifyChanged();
      toast("Settings saved");
    } catch (err) {
      els.appearance.value = state.settings.appearance || "system";
      toast(err.message || "Could not save settings.");
    }
  });
  els.importFile.addEventListener("change", async () => {
    const file = els.importFile.files && els.importFile.files[0];
    if (!file) return;
    els.importFile.value = "";
    await handleImport(file);
  });
  els.exportButton.addEventListener("click", handleExport);
}

async function init() {
  bindUI();
  if ("BroadcastChannel" in window) {
    try {
      channel = new BroadcastChannel("lists-offline");
      channel.onmessage = async () => {
        try {
          if (state.editing) {
            applyLoaded(await readAll());
            applyAppearance(state.settings.appearance || "system");
          } else await load();
        } catch {}
      };
    } catch { channel = null; }
  }
  try {
    await Promise.all([loadCaldavStore(), loadWebdavStore(), loadWebdavAttachmentStore()]);
    await openDB();
    await load();
    for (const el of [els.newTask, els.addButton, els.appearance, els.importFile, els.exportButton]) el.disabled = false;
    document.documentElement.dataset.ready = "1";
    const syncAndRefresh = async (sync, selection) => {
      try {
        return await sync(await openDB(), selection);
      } finally {
        notifyChanged();
        if (state.editing) applyLoaded(await readAll());
        else await load();
      }
    };
    const caldavPanel = $("caldav-panel");
    import("./caldav-panel.mjs").then(({ mountCaldavPreview }) => mountCaldavPreview(caldavPanel, {
      onSync: async selection => syncAndRefresh((await import("./caldav-run.mjs")).syncCaldavList, selection),
    })).catch(() => { caldavPanel.textContent = "CalDAV preview unavailable."; });
    const webdavPanel = $("webdav-panel");
    import("./webdav-panel.mjs").then(({ mountWebdavPanel }) => mountWebdavPanel(webdavPanel, {
      onInspect: async selection => (await import("./webdav-run.mjs")).inspectWebdavVault(selection),
      onSync: async selection => syncAndRefresh((await import("./webdav-run.mjs")).syncWebdavList, selection),
      onRepin: async selection => (await import("./webdav-run.mjs")).repinWebdavBinding(await openDB(), selection),
    })).catch(() => { webdavPanel.textContent = "WebDAV unavailable."; });
    const migrationPanel = $("webdav-migration-panel");
    import("./webdav-migration-panel.mjs").then(({ mountWebdavMigrationPanel }) =>
      mountWebdavMigrationPanel(migrationPanel, {
        migrate: options => administerWebdavVault("migrate", options),
        rotate: options => administerWebdavVault("rotate", options),
      })).catch(() => { migrationPanel.textContent = "WebDAV migration unavailable."; });
    const attachmentPanel = $("webdav-attachment-panel");
    import("./webdav-attachment-panel.mjs").then(({ mountWebdavAttachmentPanel }) =>
      mountWebdavAttachmentPanel(attachmentPanel, {
        onInspect: inspectWebdavAttachments,
        onAttachments: loadWebdavAttachments,
        onDownload: downloadWebdavAttachmentForSession,
        onCreateTargets: async ({ sessionId, listId }) => {
          const { inventory } = attachmentSession(sessionId);
          if (inventory.vault.format !== 4) return { tasks: [] };
          const { projectWebdavAttachmentTargets } = await import("./webdav-attachment-create.mjs");
          return projectWebdavAttachmentTargets(inventory.registers, { listId });
        },
        onCreatePreview: createWebdavAttachmentForSession,
        onCreateAttachment: createWebdavAttachmentForSession,
        onListLocal: listLocalWebdavAttachments,
        onLocalOpen: openLocalWebdavAttachment,
        onLocalSave: saveLocalWebdavAttachment,
        onReset: ({ sessionId }) => {
          if (sessionId) attachmentSessions.delete(sessionId);
          else attachmentSessions.clear();
        },
      })).catch(() => { attachmentPanel.textContent = "WebDAV attachments unavailable."; });
    import("./browser-return-panel.mjs").then(({ mountReturnPanel }) => mountReturnPanel($("browser-return"), async () => {
      const data = await readAll();
      const base = data.imports.find(entry => entry.id === "latest")?.returnBase;
      if (!base) throw new Error("No original baseline was saved at import. This browser trial cannot be returned with this tool.");
      const { format, version, lists, tasks } = buildExport(data);
      return { base, browser: { format, version, lists, tasks } };
    })).catch(() => { $("browser-return-status").textContent = "Browser return unavailable."; });
    registerWorker();
  } catch (err) {
    els.tasks.replaceChildren(node("div", { class: "empty", text: err.message || "Could not open local storage." }));
    els.offlineStatus.textContent = "Local storage unavailable";
    document.documentElement.dataset.ready = "error";
  }
}

init();
