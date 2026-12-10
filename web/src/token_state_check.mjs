// Deterministic state/response-order check for the inline Lists app script.
//
// It does not open a browser. It runs the real `index.html` script in a vm with
// a minimal DOM/fetch stub, then drives the transitions that matter for R150
// and for the token dialog: a view change, a late create/list reply, a late
// 401 from an old dialog or session, a token dialog opened while a sign-out is
// pending, and the sign-in page taking over from an ended session.
//
// Run: node web/src/token_state_check.mjs

import fs from "node:fs";
import vm from "node:vm";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const htmlPath = process.argv[2] ? path.resolve(process.argv[2]) : path.join(here, "index.html");
const html = fs.readFileSync(htmlPath, "utf8");

const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);
if (scripts.length !== 2) throw new Error(`expected 2 inline scripts, found ${scripts.length}`);
const appSource = scripts[1];

let openedFilePicker;
function makeEl(tag = "div") {
  const el = {
    tagName: tag,
    children: [],
    listeners: {},
    attrs: {},
    className: "",
    value: "",
    style: {},
    removed: false,
    parentNode: null,
    append(...kids) { for (const k of kids.flat(Infinity)) if (k != null && k !== false) { el.children.push(k); if (k && typeof k === "object") k.parentNode = el; } },
    appendChild(k) { el.children.push(k); if (k && typeof k === "object") k.parentNode = el; },
    replaceChildren(...kids) { el.children = []; for (const k of kids.flat(Infinity)) if (k != null && k !== false) { el.children.push(k); if (k && typeof k === "object") k.parentNode = el; } },
    contains(node) { return !!walk(el, child => child === node); },
    remove() {
      el.removed = true;
      const parent = el.parentNode;
      if (parent && parent.children) {
        const at = parent.children.indexOf(el);
        if (at >= 0) parent.children.splice(at, 1);
      }
    },
    setAttribute(k, v) { el.attrs[k] = v; if (k === "value") el.value = v; },
    getAttribute(k) { return el.attrs[k]; },
    addEventListener(name, fn) { (el.listeners[name] ||= []).push(fn); },
    removeEventListener() {},
    focus() {},
    select() {},
    click() {
      if (el.attrs.type !== "file") return;
      assert.ok(document.getElementById("root").contains(el), "the file picker opened on a detached input");
      openedFilePicker = el;
    },
    querySelector() { return makeEl("stub"); },
    classList: { toggle() {}, add() {}, remove() {} },
  };
  return el;
}

const elements = new Map();
const documentListeners = {};
const document = {
  documentElement: makeEl("html"),
  body: makeEl("body"),
  getElementById(id) {
    if (id === "new-token") return elements.get("new-token") || null;
    if (!elements.has(id)) elements.set(id, makeEl("div"));
    return elements.get(id);
  },
  createElement: tag => makeEl(tag),
  createElementNS: (_ns, tag) => makeEl(tag),
  createTextNode: text => ({ nodeType: 3, textContent: text }),
  addEventListener(name, fn) { (documentListeners[name] ||= []).push(fn); },
  removeEventListener(name, fn) {
    const list = documentListeners[name];
    if (!list) return;
    const at = list.indexOf(fn);
    if (at >= 0) list.splice(at, 1);
  },
  querySelector() { return makeEl("input"); },
  hidden: false,
};

const pending = [];
function fetchStub(requestPath, options) {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  pending.push({ path: requestPath, options, resolve, reject, promise });
  return promise;
}

function reply(status, data = {}) {
  return {
    status,
    ok: status >= 200 && status < 300,
    statusText: status === 401 ? "Unauthorized" : "",
    headers: { get: () => "application/json" },
    json: async () => data,
    body: null,
  };
}

const context = {
  console,
  URLSearchParams,
  Intl,
  Date,
  JSON,
  Math,
  Set,
  Map,
  Promise,
  Object,
  Array,
  String,
  Number,
  Boolean,
  Error,
  Uint8Array,
  document,
  navigator: { language: "en", maxTouchPoints: 0, platform: "", userAgent: "" },
  localStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
  location: { hash: "" },
  history: { replaceState() {} },
  isSecureContext: false,
  setInterval: () => 0,
  clearInterval: () => {},
  setTimeout: () => 0,
  clearTimeout: () => {},
  addEventListener: () => {},
  removeEventListener: () => {},
  fetch: fetchStub,
  confirm: () => true,
  prompt: () => null,
  alert: () => {},
  atob: s => Buffer.from(s, "base64").toString("binary"),
  Notification: { permission: "default", requestPermission: async () => "denied" },
};
context.window = context;
context.globalThis = context;

const exportsTail = `
;globalThis.__app = {
  state,
  changeView: typeof changeView === "function" ? changeView : null,
  openPanel: typeof openPanel === "function" ? openPanel : null,
  clearTokenDialog,
  tokenReplyLive: typeof tokenReplyLive === "function" ? tokenReplyLive : null,
  effectLive: typeof effectLive === "function" ? effectLive : null,
  openTokens,
  openNotify: typeof openNotify === "function" ? openNotify : null,
  notifyForm: typeof notifyForm === "function" ? notifyForm : null,
  tokensForm,
  completeProject,
  signOut: typeof signOut === "function" ? signOut : null,
  pushOff: typeof pushOff === "function" ? pushOff : null,
  act: typeof act === "function" ? act : null,
  selectionBar: typeof selectionBar === "function" ? selectionBar : null,
  api,
  postJson,
  fetchFile: typeof fetchFile === "function" ? fetchFile : null,
  beginSession: typeof beginSession === "function" ? beginSession : null,
  load: typeof load === "function" ? load : null,
  showOffline: typeof showOffline === "function" ? showOffline : null,
  lost: typeof lost === "function" ? lost : null,
  showLogin: typeof showLogin === "function" ? showLogin : null,
  render: typeof render === "function" ? render : null,
  preview: typeof preview === "function" ? preview : null,
  toast: typeof toast === "function" ? toast : null,
  editor: typeof editor === "function" ? editor : null,
  sessionLive: typeof sessionLive === "function" ? sessionLive : null,
  overrideRender(fn) { render = fn; },
  overrideShowLogin(fn) { showLogin = fn; },
};
`;

vm.createContext(context);
vm.runInContext(appSource + exportsTail, context, { filename: "index-app.js" });
pending.length = 0; // drop the bootstrap load(); it never resolves.

const app = context.__app;
const originalRender = app.render;
const { state } = app;
const flush = () => new Promise(resolve => setImmediate(resolve));

app.overrideRender(() => {});
let loginCalls = 0;
app.overrideShowLogin(() => { loginCalls++; state.signingOut = false; });

function takePending(requestPath) {
  for (let i = pending.length - 1; i >= 0; i--) {
    if (pending[i].path === requestPath) return pending.splice(i, 1)[0];
  }
  throw new Error(`no pending request ${requestPath}; have ${pending.map(p => p.path).join(", ") || "(none)"}`);
}

function walk(node, visit) {
  if (!node || typeof node !== "object") return null;
  const hit = visit(node);
  if (hit) return hit;
  for (const child of node.children || []) {
    const found = walk(child, visit);
    if (found) return found;
  }
  return null;
}

const baseOverview = () => ({
  counts: { inbox: 0, today: 0, upcoming: 0, overdue: 0, trash: 0 },
  lists: [], projects: [], filters: [], tags: [],
  sync: { configured: false }, keepDone: "day", keptFor: null,
});

function assertPlaintextDropped(label, epochBefore) {
  assert.equal(state.tokensEdit, false, `${label}: token dialog stayed open`);
  assert.equal(state.newToken, null, `${label}: secret stayed in state`);
  assert.ok(state.tokenEpoch > epochBefore, `${label}: dialog generation did not advance`);
}

// 1. A synchronous scope transition closes the dialog and removes the plaintext
//    before the action it starts has a chance to await anything.
{
  state.scope = "project:p1";
  state.search = "";
  app.clearTokenDialog();
  state.tokensEdit = true;
  state.tokens = [];
  state.newToken = "plaintext-secret";
  const epochBefore = state.tokenEpoch;
  const shown = makeEl("code");
  elements.set("new-token", shown);

  app.completeProject({ id: "p1" });
  assert.equal(state.scope, "inbox", "completeProject did not leave the project view");
  assertPlaintextDropped("completeProject", epochBefore);
  assert.equal(shown.removed, true, "completeProject left #new-token in the page");
  pending.length = 0; // the act() call started by completeProject
}

// 2. A create reply that resolves after the view changed is dropped, and the
//    secret never reaches state or the page.
{
  state.scope = "today";
  state.search = "";
  app.clearTokenDialog();
  state.tokensEdit = true;
  state.tokens = [];
  state.newToken = null;
  const epochBefore = state.tokenEpoch;

  const form = app.tokensForm();
  const nameInput = walk(form, el => el.tagName === "input" && el.attrs.placeholder === "Name" ? el : null);
  const createButton = walk(form, el => el.tagName === "button" && el.children.includes("Create") ? el : null);
  assert.ok(nameInput && createButton && createButton.listeners.click, "token form controls were not found");
  nameInput.value = "mine";

  const creating = createButton.listeners.click[0]();
  const request = takePending("/api/tokens");
  app.changeView("inbox", ""); // the view changes while the create is in flight
  assertPlaintextDropped("create after a view change", epochBefore);
  request.resolve(reply(200, { token: "plaintext-secret" }));
  await creating;
  await flush();
  assert.equal(state.newToken, null, "a stale create reply put the secret back");
}

// 3. A late 401 from a dialog that has since closed does not replace the page
//    with the sign-in form.
{
  loginCalls = 0;
  app.clearTokenDialog();
  state.tokensEdit = true;
  state.tokens = [];
  const epoch = state.tokenEpoch;
  const requestPromise = app.api("/api/tokens", {}, epoch).catch(() => {});
  const request = takePending("/api/tokens");
  app.changeView("inbox", "");
  request.resolve(reply(401, { error: "login required" }));
  await requestPromise;
  assert.equal(loginCalls, 0, "a stale dialog 401 showed the login form");
}

// 4. A 401 from the current dialog is still a real session end.
{
  loginCalls = 0;
  app.clearTokenDialog();
  const opening = app.openTokens();
  const request = takePending("/api/tokens");
  request.resolve(reply(401, { error: "login required" }));
  await opening;
  assert.equal(loginCalls, 1, "a current dialog 401 did not show the login form");
}

// 5. A 401 that was issued under an older session is dropped even if its dialog
//    generation is still current.
{
  loginCalls = 0;
  app.clearTokenDialog();
  state.tokensEdit = true;
  state.tokens = [];
  const epoch = state.tokenEpoch;
  const requestPromise = app.api("/api/tokens", {}, epoch).catch(() => {});
  state.sessionEpoch++; // a sign-out starts after the request was sent
  takePending("/api/tokens").resolve(reply(401, {}));
  await requestPromise;
  assert.equal(loginCalls, 0, "a reply from an older session replaced the current page");
}

// 6. While a sign-out is pending the token dialog cannot open, and the sign-out
//    ends on the sign-in page.
{
  loginCalls = 0;
  app.clearTokenDialog();
  state.signingOut = false;
  state.fetching = { "att-signout": { session: state.sessionEpoch, loading: true, error: "" } };
  const signingOut = app.signOut();
  assert.equal("att-signout" in state.fetching, false, "sign-out kept an attachment marker");
  assert.equal(state.signingOut, true, "sign-out was not marked synchronously");
  for (let i = 0; i < 5 && !pending.some(p => p.path === "/api/logout"); i++) await flush();
  const before = pending.filter(p => p.path === "/api/tokens").length;
  await app.openTokens();
  assert.equal(state.tokensEdit, false, "a token dialog opened during sign-out");
  assert.equal(pending.filter(p => p.path === "/api/tokens").length, before, "opening tokens sent a request during sign-out");
  takePending("/api/logout").resolve(reply(200, { ok: true }));
  await signingOut;
  assert.equal(loginCalls, 1, "the pending sign-out did not end on the sign-in page");
  assert.equal(state.signingOut, false, "sign-out stayed pending after it finished");
}

// 7. A list reply that resolves after the dialog was left is dropped.
{
  state.scope = "today";
  state.search = "";
  app.clearTokenDialog();
  const opening = app.openTokens();
  app.changeView("inbox", "");
  takePending("/api/tokens").resolve(reply(200, [{ id: "t1", name: "script", scope: "read" }]));
  await opening;
  assert.equal(state.tokens, null, "a stale token list reply was applied");
  assert.equal(state.tokensEdit, false, "a stale token list reply reopened the dialog");
}

// 8. A failure from a request that no longer belongs to the current session is
//    reported to its caller but does not replace the toast.
{
  const toastEl = document.getElementById("toast");
  toastEl.children = ["sentinel"]; toastEl.style.display = "none";
  state.search = ""; state.scope = "today";
  const failing = app.api("/api/overview").catch(e => e);
  const request = takePending("/api/overview");
  state.sessionEpoch++; // the session is replaced after the request was sent
  request.resolve(reply(500, { error: "boom" }));
  const err = await failing;
  assert.equal(err.message, "boom");
  assert.deepEqual(toastEl.children, ["sentinel"], "a stale failure replaced the toast");
  assert.equal(toastEl.style.display, "none", "a stale failure showed the toast");
}

// 9. A late offline failure from an older session neither toasts nor replaces
//    the newer session's page.
{
  const toastEl = document.getElementById("toast");
  toastEl.children = ["sentinel"]; toastEl.style.display = "none";
  const root = document.getElementById("root");
  root.children = ["keep"];
  const offline = app.api("/api/overview").catch(e => e);
  const request = takePending("/api/overview");
  state.sessionEpoch++;
  request.reject(new Error("network down"));
  const err = await offline;
  assert.equal(err.offline, true, "the offline marker was lost");
  assert.notEqual(err.session, state.sessionEpoch, "the offline error did not carry its session");
  app.lost(err);
  assert.deepEqual(root.children, ["keep"], "a stale offline error replaced the page");
  assert.deepEqual(toastEl.children, ["sentinel"], "a stale offline error showed a toast");
}

// 10. A revoke must not follow its request with a token-list GET once the
//     dialog has been left.
{
  state.scope = "today"; state.search = "";
  app.clearTokenDialog();
  state.tokensEdit = true;
  state.tokens = [{ id: "t1", name: "script", scope: "read", created: "2026-12-10T00:00", used: null }];
  state.newToken = null;
  const form = app.tokensForm();
  const revokeButton = walk(form, el => el.tagName === "button" && el.children.includes("Revoke") ? el : null);
  assert.ok(revokeButton && revokeButton.listeners.click, "revoke control was not found");
  pending.length = 0;
  const revoking = revokeButton.listeners.click[0]();
  const request = takePending("/api/tokens/revoke");
  app.changeView("inbox", "");
  request.resolve(reply(200, { ok: true, known: true }));
  await revoking;
  await flush();
  assert.equal(pending.filter(p => p.path === "/api/tokens").length, 0,
    "revoke was followed by a token-list GET for a closed dialog");
  assert.equal(state.tokensEdit, false, "revoke reopened the dialog");
}

// 11. An attachment 401 from an older session does not show sign-in; a 401 for
//     the current session still does.
{
  loginCalls = 0;
  app.clearTokenDialog();
  state.fetching = {};
  state.sessionReady = true;
  const a = { id: "att-stale", preview: false };
  const late = app.fetchFile({}, a, "/api/file?task=t&id=att-stale");
  const stale = takePending("/api/file?task=t&id=att-stale");
  app.beginSession();
  stale.resolve(reply(401, {}));
  await late;
  await flush();
  assert.equal(loginCalls, 0, "a stale attachment 401 showed the sign-in form");
  assert.equal(a.id in state.fetching, false, "a stale attachment 401 left a fetching marker");

  loginCalls = 0;
  const b = { id: "att-current", preview: false };
  const current = app.fetchFile({}, b, "/api/file?task=t&id=att-current");
  takePending("/api/file?task=t&id=att-current").resolve(reply(401, {}));
  await current;
  await flush();
  assert.equal(loginCalls, 1, "a current attachment 401 did not show the sign-in form");
}

// 12. A load whose reply arrives after the session was replaced is dropped; it
//     does not write the old page's data or render.
{
  state.overview = null; state.tasks = []; state.open.clear();
  state.search = ""; state.scope = "today";
  let renders = 0;
  app.overrideRender(() => { renders++; });
  const loading = app.load();
  const overview = takePending("/api/overview");
  const tasks = takePending("/api/tasks?scope=today");
  state.sessionEpoch++;
  overview.resolve(reply(200, { lists: [], projects: [], filters: [], tags: [], keptFor: null }));
  tasks.resolve(reply(200, []));
  await loading;
  await flush();
  assert.equal(state.overview, null, "a late load applied the old session's overview");
  assert.deepEqual(state.tasks, [], "a late load applied the old session's tasks");
  assert.equal(renders, 0, "a late load rendered the old session's page");
  app.overrideRender(() => {});
}

// 13. The offline page invalidates the token dialog and removes its plaintext
//     synchronously, before any retry can bring the dialog back.
{
  state.tokensEdit = true;
  state.tokens = [];
  state.newToken = "plaintext-secret";
  const before = state.tokenEpoch;
  const shown = makeEl("code");
  elements.set("new-token", shown);
  app.showOffline();
  assertPlaintextDropped("showOffline", before);
  assert.equal(shown.removed, true, "showOffline left #new-token in the page");
}

// 14. An attachment marker belongs to its session: a session transition drops
//     it, the same attachment can be requested again, and a stale success
//     cannot clear the newer request.
{
  loginCalls = 0;
  app.clearTokenDialog();
  state.fetching = {};
  state.sessionReady = true;
  const a = { id: "att-reused", preview: false };
  const href = "/api/file?task=t&id=att-reused";
  const old = app.fetchFile({}, a, href);
  const oldRequest = takePending(href);
  app.beginSession();
  assert.equal(Object.keys(state.fetching).length, 0, "a session transition kept an old attachment marker");
  const fresh = app.fetchFile({}, a, href);
  const freshRequest = takePending(href);
  assert.equal(state.fetching[a.id] && state.fetching[a.id].loading, true,
    "the same attachment was blocked in the new session");
  oldRequest.resolve(reply(200, {}));
  await old;
  await flush();
  assert.equal(state.fetching[a.id] && state.fetching[a.id].loading, true,
    "a stale attachment success cleared the newer request");
  freshRequest.resolve(reply(401, {}));
  await fresh;
  await flush();
  assert.equal(loginCalls, 1, "the newer attachment request was not live");
  assert.equal(a.id in state.fetching, false, "the newer attachment 401 left a marker");
}

// 15. A stale attachment exception is equally unable to clear the newer
//     request for the same attachment.
{
  loginCalls = 0;
  app.clearTokenDialog();
  state.fetching = {};
  state.sessionReady = true;
  const a = { id: "att-reused-error", preview: false };
  const href = "/api/file?task=t&id=att-reused-error";
  const old = app.fetchFile({}, a, href);
  const oldRequest = takePending(href);
  app.beginSession();
  const fresh = app.fetchFile({}, a, href);
  const freshRequest = takePending(href);
  oldRequest.reject(new Error("network down"));
  await old;
  await flush();
  assert.equal(state.fetching[a.id] && state.fetching[a.id].loading, true,
    "a stale attachment failure cleared the newer request");
  freshRequest.resolve(reply(401, {}));
  await fresh;
  await flush();
  assert.equal(loginCalls, 1, "the newer attachment request did not reach the page");
  assert.equal(a.id in state.fetching, false, "the newer attachment 401 left a marker");
}

// 16. The sign-in page takes over an ended session in one synchronous step and
//     a successful sign-in starts a fresh session before it loads.
{
  const root = document.getElementById("root");
  const sessionEpoch = state.sessionEpoch;
  app.clearTokenDialog();
  pending.length = 0;
  state.search = "";
  state.scope = "today";
  state.open.clear();
  const signOutControl = makeEl("button");
  root.children = [signOutControl];

  const signingIn = app.showLogin(); // deliberately not awaited: the page must change first

  assert.equal(root.children.includes(signOutControl), false,
    "the controls of the ended session stayed on screen while /auth/methods was in flight");
  const placeholder = root.children[0];
  assert.ok(placeholder && placeholder.className === "empty", "showLogin left no pending page");
  assert.equal(state.login, true, "showLogin did not mark the sign-in page synchronously");
  assert.equal(state.sessionEpoch, sessionEpoch + 1, "showLogin did not start one session transition");

  // A late render (a timer or a reply of the ended session) cannot paint the old
  // page back over the pending sign-in page.
  app.render();
  assert.deepEqual(root.children, [placeholder], "a render replaced the pending sign-in page");

  // A second 401 while the form is being prepared does not rebuild the page.
  await app.showLogin();
  assert.deepEqual(root.children, [placeholder], "a second session end rebuilt the sign-in page");
  assert.equal(pending.filter(p => p.path === "/auth/methods").length, 1,
    "a second session end asked for the methods again");

  takePending("/auth/methods").resolve(reply(200, { password: true, oidc: false }));
  await signingIn;
  await flush();
  const form = root.children[0];
  const password = walk(form, el => el.tagName === "input" ? el : null);
  const submit = form.listeners.submit && form.listeners.submit[0];
  assert.ok(password && submit, "the password form was not built");

  // A wrong password keeps the form and the session as they are.
  const formEpoch = state.sessionEpoch;
  const wrong = submit({ preventDefault() {} });
  const wrongRequest = takePending("/api/login");
  assert.deepEqual(JSON.parse(wrongRequest.options.body), { password: "" }, "the password field was not sent");
  wrongRequest.resolve(reply(401, { error: "wrong password" }));
  await wrong;
  await flush();
  assert.equal(state.sessionEpoch, formEpoch, "a refused sign-in changed the session");
  assert.equal(state.login, true, "a refused sign-in left the sign-in page");
  assert.equal(document.getElementById("toast").children[0], "Wrong password",
    "a refused sign-in did not report the wrong password");

  // The successful sign-in starts a fresh session before it loads the page.
  password.value = "correct horse";
  const signedIn = submit({ preventDefault() {} });
  const loginRequest = takePending("/api/login");
  assert.deepEqual(JSON.parse(loginRequest.options.body), { password: "correct horse" },
    "the typed password was not sent");
  loginRequest.resolve(reply(204));
  await signedIn;
  await flush();
  assert.equal(state.sessionEpoch, formEpoch + 1, "a successful sign-in did not start a fresh session");
  assert.equal(state.login, false, "the sign-in page stayed current after a successful sign-in");
  const overview = takePending("/api/overview");
  const tasks = takePending("/api/tasks?scope=today");
  assert.ok(overview && tasks, "a successful sign-in did not load the page");

  // A form of the session that has ended cannot dispatch another sign-in at all.
  const stale = submit({ preventDefault() {} });
  assert.equal(pending.filter(p => p.path === "/api/login").length, 0,
    "a stale sign-in dispatched a second POST");
  await stale;
  await flush();
  assert.equal(pending.filter(p => p.path === "/api/overview").length, 0,
    "a stale sign-in started a second load");
  assert.equal(state.sessionEpoch, formEpoch + 1, "a stale sign-in changed the session");

  overview.resolve(reply(200, { counts: { inbox: 7, today: 0, upcoming: 0, overdue: 0, trash: 0 }, lists: [], projects: [], filters: [], tags: [], sync: { configured: false }, keepDone: "day", keptFor: null }));
  tasks.resolve(reply(200, [{ id: "loaded" }]));
  await flush();
  assert.equal(state.overview.counts.inbox, 7, "the load of the new session was not applied");
  assert.deepEqual(state.tasks, [{ id: "loaded" }], "the tasks of the new session were not applied");

  // The single sign-on link is still built for a server that offers it.
  const openidc = app.showLogin();
  assert.equal(root.children[0].className, "empty", "a later session end left the old page");
  takePending("/auth/methods").resolve(reply(200, { password: false, oidc: true }));
  await openidc;
  await flush();
  const sso = walk(root.children[0], el => el.tagName === "a" ? el : null);
  assert.ok(sso && sso.attrs.href === "/auth/login", "the single sign-on link was not built");
  assert.equal(walk(root.children[0], el => el.tagName === "input" ? el : null), null,
    "a password field was built for an OIDC-only server");
}

// 17. The preview and the Undo toast live beside #root: a session end takes
//     both with it, and the global undo does nothing on the sign-in page or
//     while a sign-out is pending.
{
  state.login = false;
  state.signingOut = false;
  state.sessionReady = true;
  state.overview = { lists: [], projects: [], filters: [], tags: [], counts: { inbox: 0, today: 0, upcoming: 0, overdue: 0, trash: 0 }, sync: { configured: false }, keptFor: null };
  state.scope = "today";
  state.search = "";

  app.preview({ name: "p.png", preview: "image" }, "/api/file?task=t&id=p");
  const box = document.body.children.find(el => el.attrs && el.attrs.id === "viewer");
  assert.ok(box, "the preview was not drawn over the page");
  app.toast("Changed", () => {});
  const toastEl = document.getElementById("toast");
  assert.equal(toastEl.children.length, 2, "the Undo toast was not built");

  const ending = app.showLogin(); // not awaited: the page changes synchronously
  assert.equal(box.removed, true, "the preview survived the end of its session");
  assert.equal(document.body.children.includes(box), false, "the preview stayed over the sign-in page");
  assert.deepEqual(toastEl.children, [], "the Undo toast stayed over the sign-in page");
  assert.equal(toastEl.style.display, "none", "the Undo toast stayed visible");
  takePending("/auth/methods").resolve(reply(200, { password: true, oidc: false }));
  await ending;
  await flush();

  const onKey = documentListeners.keydown[0];
  assert.ok(onKey, "the global undo handler was not registered");
  const key = () => {
    const ev = { code: "KeyZ", ctrlKey: true, metaKey: false, shiftKey: false, altKey: false, target: { closest: () => null }, preventDefault() { ev.prevented = true; } };
    return ev;
  };
  pending.length = 0;
  const onLogin = key();
  onKey(onLogin);
  assert.equal(pending.filter(p => p.path === "/api/call").length, 0, "the global undo ran on the sign-in page");
  assert.notEqual(onLogin.prevented, true, "the sign-in page swallowed the shortcut");

  // A live session may still use it.
  state.login = false;
  state.signingOut = false;
  state.sessionReady = true;
  const live = key();
  onKey(live);
  assert.equal(live.prevented, true, "the global undo was not taken in a live session");
  takePending("/api/call").resolve(reply(200, { ok: true }));
  await flush();
  await flush();
  pending.length = 0;

  // A pending sign-out is a transition and blocks it as well.
  state.signingOut = true;
  const leaving = key();
  onKey(leaving);
  assert.equal(pending.filter(p => p.path === "/api/call").length, 0, "the global undo ran during sign-out");
  assert.notEqual(leaving.prevented, true, "a pending sign-out swallowed the shortcut");
  state.signingOut = false;
}

// 18. The password form serializes at dispatch: a double submit sends one POST,
//     an ordinary failure leaves the form ready for a retry, and the retry
//     starts exactly one fresh session.
{
  state.login = false;
  state.signingOut = false;
  state.scope = "today";
  state.search = "";
  pending.length = 0;
  const opening = app.showLogin();
  takePending("/auth/methods").resolve(reply(200, { password: true, oidc: false }));
  await opening;
  await flush();
  const form = document.getElementById("root").children[0];
  const password = walk(form, el => el.tagName === "input" ? el : null);
  const submit = form.listeners.submit[0];
  assert.ok(password && submit, "the password form was not built");
  password.value = "secret";
  const before = state.sessionEpoch;

  const first = submit({ preventDefault() {} });
  const second = submit({ preventDefault() {} });
  assert.equal(pending.filter(p => p.path === "/api/login").length, 1,
    "a second submit dispatched another sign-in POST");
  takePending("/api/login").resolve(reply(401, { error: "wrong password" }));
  await Promise.all([first, second]);
  await flush();
  assert.equal(state.sessionEpoch, before, "a refused sign-in changed the session");
  assert.equal(state.login, true, "a refused sign-in left the sign-in page");
  assert.equal(document.getElementById("toast").children[0], "Wrong password",
    "a refused sign-in did not report the wrong password");

  // The flag was cleared with the ordinary failure: the form can be retried.
  const retry = submit({ preventDefault() {} });
  assert.equal(pending.filter(p => p.path === "/api/login").length, 1,
    "the retry after a refusal was not dispatched");
  takePending("/api/login").resolve(reply(204));
  await retry;
  await flush();
  assert.equal(state.sessionEpoch, before + 1, "the retry did not start a fresh session");
  assert.equal(state.login, false, "the retry left the sign-in page current");
  pending.length = 0; // the load of the new session
}

// 19. A multiple-file upload is one operation of one session: a session end
//     between two files stops the batch and offers no Undo; one live session
//     sends the whole batch and offers the one Undo.
{
  state.login = false;
  state.signingOut = false;
  state.sessionReady = true;
  state.overview = { lists: [], projects: [], filters: [], tags: [], counts: { inbox: 0, today: 0, upcoming: 0, overdue: 0, trash: 0 }, sync: { configured: false }, keptFor: null };
  state.details = {};
  state.open = new Set();
  state.repeatEdit = null;
  state.tasks = [];
  const task = { id: "t-upload", title: "Attach", notes: "", tags: [], due: null, start: null, remind: null, priority: 0, repeat: null, project: false, parent: null, deleted: false, log: false, done: false, subtasks: 0, list: "inbox" };
  const view = app.editor({ task, markdown: [], tables: [], attachments: [], subtasks: [] });
  const fileInput = walk(view, el => el.tagName === "input" && el.attrs.type === "file" ? el : null);
  const attach = fileInput && fileInput.listeners.change && fileInput.listeners.change[0];
  assert.ok(attach, "the attachment input was not built");

  pending.length = 0;
  const interrupted = attach({ target: { files: [{ name: "one.bin" }, { name: "two.bin" }] } });
  const first = takePending("/api/upload?task=t-upload&name=one.bin");
  app.beginSession(); // the session ends while the first file is in flight
  first.resolve(reply(200, {}));
  await interrupted;
  await flush();
  assert.equal(pending.filter(p => p.path.startsWith("/api/upload")).length, 0,
    "the batch kept uploading under the next session");
  assert.deepEqual(document.getElementById("toast").children, [],
    "an ended upload batch showed Undo");

  pending.length = 0;
  const batch = attach({ target: { files: [{ name: "three.bin" }, { name: "four.bin" }] } });
  takePending("/api/upload?task=t-upload&name=three.bin").resolve(reply(200, {}));
  await flush();
  takePending("/api/upload?task=t-upload&name=four.bin").resolve(reply(200, {}));
  await flush();
  await batch;
  await flush();
  const toastEl = document.getElementById("toast");
  assert.equal(toastEl.children.length, 2, "the upload batch did not offer Undo");
  assert.equal(toastEl.children[1].tagName, "button", "the upload batch showed no Undo control");
  pending.length = 0; // the load after the batch
}

// 20. A sign-out continuation is owned by the transition it started: a newer
//     transition during the push-off wait sends no logout, and a failure of the
//     current sign-out releases the page without showing the sign-in form.
{
  state.login = false;
  state.signingOut = false;
  state.push = null;
  pending.length = 0;
  const displaced = app.signOut();
  assert.equal(state.signingOut, true, "sign-out was not marked synchronously");
  app.beginSession(); // a newer transition takes over during the push-off wait
  await displaced;
  await flush();
  assert.equal(pending.filter(p => p.path === "/api/logout").length, 0,
    "the sign-out sent logout after losing the transition");

  state.login = false;
  state.signingOut = false;
  pending.length = 0;
  loginCalls = 0;
  const failed = app.signOut();
  for (let i = 0; i < 5 && !pending.some(p => p.path === "/api/logout"); i++) await flush();
  takePending("/api/logout").reject(new Error("network down"));
  await failed;
  await flush();
  assert.equal(state.signingOut, false, "a failed sign-out kept the page locked");
  assert.equal(loginCalls, 0, "a failed sign-out showed the sign-in page");
}

// 21. An Undo belongs to the session that showed it: a selection reply that
//     arrives after a transition neither clears the new selection nor offers
//     Undo, and a button of an earlier session cannot undo in the next one.
{
  state.login = false;
  state.signingOut = false;
  state.sessionReady = true;
  state.scope = "today";
  state.search = "";
  state.overview = baseOverview();
  state.tasks = [{ id: "sel-a" }, { id: "sel-b" }];
  state.sel = new Set(["sel-a", "sel-b"]);
  state.more = false;
  const toastEl = document.getElementById("toast");
  toastEl.children = []; toastEl.style.display = "none";
  pending.length = 0;

  const bar = app.selectionBar();
  const complete = walk(bar, el => el.tagName === "button" && el.children.includes("Complete") ? el : null);
  assert.ok(complete && complete.listeners.click, "the selection action was not built");
  complete.listeners.click[0]();
  const request = takePending("/api/call");
  app.beginSession(); // a newer transition owns the page
  state.sessionReady = true; // and is ready to act
  request.resolve(reply(200, { changed: 2 }));
  await flush();
  await flush();
  assert.deepEqual(state.sel ? [...state.sel] : null, ["sel-a", "sel-b"], "a stale selection reply cleared the new selection");
  assert.deepEqual(toastEl.children, [], "a stale selection reply offered Undo");
  pending.length = 0;

  // A live selection still shows the bar and its Undo works.
  state.sel = new Set(["sel-a"]);
  state.tasks = [{ id: "sel-a" }];
  const liveBar = app.selectionBar();
  const liveComplete = walk(liveBar, el => el.tagName === "button" && el.children.includes("Complete") ? el : null);
  liveComplete.listeners.click[0]();
  takePending("/api/call").resolve(reply(200, { changed: 1 }));
  await flush();
  await flush();
  assert.equal(toastEl.children.length, 2, "a live selection reply did not offer Undo");
  assert.equal(toastEl.children[1].tagName, "button", "a live selection reply did not build Undo");
  const liveUndo = toastEl.children[1];
  pending.length = 0;
  liveUndo.listeners.click[0]();
  assert.equal(pending.filter(p => p.path === "/api/call").length, 1, "a live Undo did not dispatch");
  takePending("/api/call").resolve(reply(200, { ok: true }));
  await flush();
  await flush();
  pending.length = 0;

  // A button kept from an earlier session does not undo in the session that followed.
  app.toast("Changed", () => {}, state.sessionEpoch);
  const oldUndo = toastEl.children[1];
  assert.ok(oldUndo && oldUndo.listeners.click, "the live toast built no Undo");
  app.beginSession();
  state.sessionReady = true;
  pending.length = 0;
  oldUndo.listeners.click[0]();
  assert.equal(pending.filter(p => p.path === "/api/call").length, 0,
    "an Undo of an earlier session dispatched in the next one");

  // A reply named for an ended session cannot present a toast at all.
  toastEl.children = ["sentinel"]; toastEl.style.display = "block";
  app.toast("late", () => {}, state.sessionEpoch - 1);
  assert.deepEqual(toastEl.children, ["sentinel"], "a stale session presented a toast");
  toastEl.children = []; toastEl.style.display = "none";
}

// 22. Authenticated actions wait for the fresh view of their own session: the
//     overview of the ended session is not readiness, and neither the global
//     shortcut nor an action runs in the gap after a successful sign-in.
{
  const key = () => {
    const ev = { code: "KeyZ", ctrlKey: true, metaKey: false, shiftKey: false, altKey: false, target: { closest: () => null }, preventDefault() { ev.prevented = true; } };
    return ev;
  };
  const onKey = documentListeners.keydown[0];
  assert.ok(onKey, "the global undo handler was not registered");
  state.login = false;
  state.signingOut = false;
  state.sessionReady = true;
  state.scope = "today";
  state.search = "";
  state.overview = baseOverview();
  state.open = new Set();
  pending.length = 0;

  // A ready session takes the shortcut.
  const ready = key();
  onKey(ready);
  assert.equal(ready.prevented, true, "a ready session did not take the shortcut");
  assert.equal(pending.filter(p => p.path === "/api/call").length, 1, "a ready session did not dispatch undo");
  takePending("/api/call").resolve(reply(200, { ok: true }));
  await flush();
  await flush();
  pending.length = 0;

  // The old overview alone is not readiness.
  state.sessionReady = false;
  const notReady = key();
  onKey(notReady);
  assert.notEqual(notReady.prevented, true, "an unloaded session swallowed the shortcut");
  assert.equal(pending.filter(p => p.path === "/api/call").length, 0, "an unloaded session dispatched undo");

  // A successful sign-in keeps actions inactive until its own load paints the view.
  state.sessionReady = true;
  loginCalls = 0;
  pending.length = 0;
  const opening = app.showLogin();
  takePending("/auth/methods").resolve(reply(200, { password: true, oidc: false }));
  await opening;
  await flush();
  const form = document.getElementById("root").children[0];
  const password = walk(form, el => el.tagName === "input" ? el : null);
  const submit = form.listeners.submit && form.listeners.submit[0];
  assert.ok(password && submit, "the password form was not built");
  password.value = "secret";
  const signingIn = submit({ preventDefault() {} });
  takePending("/api/login").resolve(reply(204));
  await signingIn;
  await flush();
  assert.equal(state.login, false, "the successful sign-in did not leave the sign-in page");
  assert.equal(state.sessionReady, false, "the sign-in gap was treated as a ready view");
  const gap = key();
  onKey(gap);
  assert.notEqual(gap.prevented, true, "the sign-in gap swallowed the shortcut");
  assert.equal(pending.filter(p => p.path === "/api/call").length, 0, "the sign-in gap dispatched undo");
  const overview = takePending("/api/overview");
  const tasks = takePending("/api/tasks?scope=today");
  overview.resolve(reply(200, baseOverview()));
  tasks.resolve(reply(200, []));
  await flush();
  await flush();
  assert.equal(state.sessionReady, true, "the fresh view did not become ready");
  const fresh = key();
  onKey(fresh);
  assert.equal(pending.filter(p => p.path === "/api/call").length, 1, "the fresh view did not take the shortcut");
  takePending("/api/call").resolve(reply(200, { ok: true }));
  await flush();
  await flush();
  pending.length = 0;
}

// 23. A pending sign-out owns the page: stale attachment and viewer controls
//     cannot upload, open a viewer or fetch a file under it; the same controls
//     act again once the page is live.
{
  state.login = false;
  state.signingOut = false;
  state.sessionReady = true;
  state.scope = "today";
  state.search = "";
  state.overview = baseOverview();
  state.details = {};
  state.open = new Set();
  state.repeatEdit = null;
  state.tasks = [];
  const task = { id: "t-upload", title: "Attach", notes: "", tags: [], due: null, start: null, remind: null, priority: 0, repeat: null, project: false, parent: null, deleted: false, log: false, done: false, subtasks: 0, list: "inbox" };
  const attachment = { id: "att-view", name: "p.png", present: true, preview: "image" };
  const view = app.editor({ task, markdown: [], tables: [], attachments: [attachment], subtasks: [] });
  const fileInput = walk(view, el => el.tagName === "input" && el.attrs.type === "file" ? el : null);
  const attach = fileInput && fileInput.listeners.change && fileInput.listeners.change[0];
  const thumb = walk(view, el => el.tagName === "img" && el.className === "thumb" ? el : null);
  assert.ok(attach && thumb && thumb.listeners.click, "the attachment controls were not built");

  // The sign-out begins after these controls exist.
  state.signingOut = true;
  app.beginSession();
  pending.length = 0;
  attach({ target: { files: [{ name: "one.bin" }] } });
  await flush();
  await flush();
  assert.equal(pending.filter(p => p.path.startsWith("/api/upload")).length, 0,
    "a stale upload ran during sign-out");
  const opening = { preventDefault() { opening.prevented = true; } };
  thumb.listeners.click[0](opening);
  assert.equal(document.body.children.some(el => el.attrs && el.attrs.id === "viewer"), false,
    "a stale viewer opened during sign-out");
  assert.equal(opening.prevented, true, "a stale viewer let its link navigate");
  app.fetchFile(task, { id: "att-fetch", preview: false }, "/api/file?task=t-upload&id=att-fetch");
  await flush();
  await flush();
  assert.equal(pending.filter(p => p.path.includes("att-fetch")).length, 0,
    "a stale attachment fetch ran during sign-out");

  // Once the page is live again the same controls act.
  state.signingOut = false;
  state.sessionReady = true;
  pending.length = 0;
  const live = attach({ target: { files: [{ name: "two.bin" }] } });
  assert.equal(pending.filter(p => p.path.startsWith("/api/upload")).length, 1,
    "a live upload did not dispatch");
  takePending("/api/upload?task=t-upload&name=two.bin").resolve(reply(200, {}));
  await live;
  await flush();
  thumb.listeners.click[0]({ preventDefault() {} });
  assert.equal(document.body.children.some(el => el.attrs && el.attrs.id === "viewer"), true,
    "a live viewer did not open");
  pending.length = 0;
  const box = document.body.children.find(el => el.attrs && el.attrs.id === "viewer");
  if (box) box.remove();
}

// 24. pushOff belongs to the transition that called it: after each wait a newer
//     transition stops the next server call, browser unsubscribe and state
//     write; an owned push-off still performs the whole ordinary sequence, and
//     a displaced sign-out sends no logout.
{
  const pushSub = { endpoint: "https://push.example/1", unsubscribed: 0, unsubscribe: async () => { pushSub.unsubscribed++; } };
  let getSub = async () => pushSub;
  context.navigator.serviceWorker = { getRegistration: async () => ({ pushManager: { getSubscription: () => getSub() } }) };
  state.login = false;
  state.signingOut = false;
  state.sessionReady = true;
  state.push = { sub: pushSub, settings: { leads: [] } };
  pending.length = 0;

  // Owned: the server unsubscribe, the browser unsubscribe and the state write.
  const owned = app.pushOff();
  for (let i = 0; i < 6 && !pending.some(p => p.path === "/api/notifications/unsubscribe"); i++) await flush();
  const server = takePending("/api/notifications/unsubscribe");
  assert.deepEqual(JSON.parse(server.options.body), { endpoint: pushSub.endpoint }, "the unsubscribe named another subscription");
  server.resolve(reply(200, {}));
  await owned;
  assert.equal(pushSub.unsubscribed, 1, "an owned push-off did not unsubscribe the browser");
  assert.equal(state.push && state.push.sub, null, "an owned push-off did not clear its subscription");
  assert.equal(state.push && state.push.settings, null, "an owned push-off did not clear its settings");

  // Displaced while the browser subscription is being read: no server call,
  // no browser unsubscribe and no write.
  state.push = { sub: pushSub, settings: { leads: [] } };
  pushSub.unsubscribed = 0;
  pending.length = 0;
  let release;
  getSub = () => new Promise(resolve => { release = resolve; });
  app.pushOff();
  for (let i = 0; i < 6 && !release; i++) await flush();
  assert.ok(release, "push-off did not reach the browser subscription");
  app.beginSession(); // a newer transition takes over
  release(pushSub);
  await flush();
  await flush();
  assert.equal(pending.filter(p => p.path === "/api/notifications/unsubscribe").length, 0,
    "a displaced push-off still sent the server unsubscribe");
  assert.equal(pushSub.unsubscribed, 0, "a displaced push-off touched the browser subscription");
  assert.equal(state.push && state.push.sub, pushSub, "a displaced push-off wrote over the newer subscription");
  assert.ok(state.push && state.push.settings && state.push.settings.leads, "a displaced push-off wrote over the newer settings");

  // Displaced while the server unsubscribe is in flight: no browser unsubscribe
  // and no write.
  getSub = async () => pushSub;
  pending.length = 0;
  const posting = app.pushOff();
  for (let i = 0; i < 6 && !pending.some(p => p.path === "/api/notifications/unsubscribe"); i++) await flush();
  const inFlight = takePending("/api/notifications/unsubscribe");
  app.beginSession();
  inFlight.resolve(reply(200, {}));
  await posting;
  await flush();
  assert.equal(pushSub.unsubscribed, 0, "a displaced push-off unsubscribed the browser");
  assert.equal(state.push && state.push.sub, pushSub, "a displaced push-off cleared the newer push subscription");
  assert.ok(state.push && state.push.settings && state.push.settings.leads, "a displaced push-off cleared the newer push settings");

  // A sign-out passes its own transition: displacement sends no logout and
  // does not unsubscribe the browser.
  state.push = { sub: pushSub, settings: { leads: [] } };
  pending.length = 0;
  const signout = app.signOut();
  for (let i = 0; i < 6 && !pending.some(p => p.path === "/api/notifications/unsubscribe"); i++) await flush();
  assert.ok(pending.some(p => p.path === "/api/notifications/unsubscribe"), "the sign-out push-off did not start");
  app.beginSession(); // a newer transition displaces the sign-out
  takePending("/api/notifications/unsubscribe").resolve(reply(200, {}));
  await signout;
  await flush();
  assert.equal(pending.filter(p => p.path === "/api/logout").length, 0, "a displaced sign-out sent logout");
  assert.equal(pushSub.unsubscribed, 0, "a displaced sign-out unsubscribed the browser");
  state.signingOut = false;
  state.sessionReady = true;
}

// 25. A notifications reply belongs to the session and the panel that opened
//     it: an ordinary opening is applied and paints, but a reply after the
//     panel was closed or the session was replaced neither writes state nor
//     paints the next page.
{
  state.login = false;
  state.signingOut = false;
  state.sessionReady = true;
  state.scope = "today";
  state.search = "";
  state.overview = baseOverview();
  state.tasks = [];
  state.open = new Set();
  state.details = {};
  state.fetching = {};
  state.tokensEdit = false;
  state.notifyEdit = false;
  state.tokens = null;
  state.newToken = null;
  state.sel = null;
  state.drawer = false;
  state.filterEdit = null;
  state.exportEdit = false;
  state.typing = false;
  pending.length = 0;
  const root = document.getElementById("root");
  app.overrideRender(originalRender); // scenario 12 left the renderer a no-op

  context.isSecureContext = true;
  context.PushManager = function PushManager() {};
  let releaseSubscription;
  context.navigator.serviceWorker = {
    register: async () => {},
    ready: Promise.resolve({ pushManager: { getSubscription: () => new Promise(resolve => { releaseSubscription = resolve; }) } }),
  };

  // The ordinary opening reaches the browser subscription, then applies and
  // paints its answer.
  const opening = app.openNotify();
  await flush();
  assert.ok(releaseSubscription, "the notifications panel did not reach the browser subscription");
  assert.equal(state.notifyEdit, true, "the notifications panel was not current");
  assert.equal(root.children[0] && root.children[0].attrs.id, "app",
    "opening the notifications panel did not paint the page");
  releaseSubscription(null);
  await opening;
  await flush();
  assert.ok(state.push && state.push.sub === null && state.push.settings === null,
    "an ordinary notifications reply was not applied");
  assert.equal(root.children[0] && root.children[0].attrs.id, "app",
    "an ordinary notifications reply did not paint the page");

  // A successful sign-in moves the page past the session that opened the
  // panel: the answer arrives in the gap before the new view is loaded and
  // belongs to the ended session.
  const stale = app.openNotify();
  await flush();
  assert.ok(releaseSubscription, "the replaced notifications panel did not reach the browser subscription");
  const signingIn = app.showLogin();
  takePending("/auth/methods").resolve(reply(200, { password: true, oidc: false }));
  await signingIn;
  await flush();
  const loginForm = root.children[0];
  const password = walk(loginForm, el => el.tagName === "input" ? el : null);
  const submit = loginForm.listeners.submit && loginForm.listeners.submit[0];
  assert.ok(password && submit, "the password form of the replaced session was not built");
  password.value = "secret";
  const signedIn = submit({ preventDefault() {} });
  takePending("/api/login").resolve(reply(204));
  await signedIn;
  await flush();
  assert.equal(state.login, false, "the successful sign-in did not leave the sign-in page");
  assert.equal(state.sessionReady, false, "the sign-in gap was treated as a ready view");
  releaseSubscription(null);
  await stale;
  await flush();
  assert.equal(root.children[0] && root.children[0].attrs.id, "login",
    "a late notifications reply painted over the sign-in gap");
  assert.equal(state.push, null, "a late notifications reply wrote the next session's state");

  // Closed while the subscription is read: the answer must not write or paint.
  state.sessionReady = true;
  state.login = false;
  state.signingOut = false;
  state.push = null;
  root.children = ["panel-closed"];
  const closed = app.openNotify();
  await flush();
  assert.ok(releaseSubscription, "the closed notifications panel did not reach the browser subscription");
  state.notifyEdit = false; // the Close button of the panel
  root.children = ["panel-closed"];
  releaseSubscription(null);
  await closed;
  await flush();
  assert.equal(state.push, null, "a late notifications reply wrote the next UI's state");
  assert.deepEqual(root.children, ["panel-closed"], "a late notifications reply painted over the closed panel");

  context.isSecureContext = false;
  delete context.PushManager;
  delete context.navigator.serviceWorker;
  root.children = [];
}

// 26. The authenticated page is painted only for the session whose own view has
//     loaded: an initial load and a retry paint, the gap after a successful
//     sign-in does not.
{
  state.login = false;
  state.signingOut = false;
  state.sessionReady = false;
  state.scope = "today";
  state.search = "";
  state.overview = null;
  state.tasks = [];
  state.open = new Set();
  state.details = {};
  state.fetching = {};
  state.tokensEdit = false;
  state.notifyEdit = false;
  state.sel = null;
  state.drawer = false;
  state.filterEdit = null;
  state.exportEdit = false;
  state.typing = false;
  pending.length = 0;

  const root = document.getElementById("root");
  root.children = ["booting"];
  const loading = app.load();
  const overview = takePending("/api/overview");
  const tasks = takePending("/api/tasks?scope=today");
  overview.resolve(reply(200, baseOverview()));
  tasks.resolve(reply(200, []));
  await loading;
  await flush();
  assert.equal(state.sessionReady, true, "a successful initial load did not become ready");
  assert.equal(root.children[0] && root.children[0].attrs.id, "app",
    "a successful initial load did not paint the page");

  // A retry from the offline page, still before readiness, paints as well.
  state.sessionReady = false;
  state.overview = null;
  state.tasks = [];
  app.showOffline();
  assert.equal(root.children[0] && root.children[0].className, "empty", "the offline page was not shown");
  const retry = app.load();
  const retryOverview = takePending("/api/overview");
  const retryTasks = takePending("/api/tasks?scope=today");
  retryOverview.resolve(reply(200, baseOverview()));
  retryTasks.resolve(reply(200, []));
  await retry;
  await flush();
  assert.equal(state.sessionReady, true, "a retry did not become ready");
  assert.equal(root.children[0] && root.children[0].attrs.id, "app", "a retry did not paint the page");

  // After a successful sign-in there is no authenticated page until its load
  // finishes; a late render cannot put the ended session's controls back.
  state.sessionReady = false;
  state.login = false;
  state.signingOut = false;
  root.children = ["login-form"];
  app.render();
  assert.deepEqual(root.children, ["login-form"], "an unloaded session painted the authenticated page");
  state.sessionReady = true;
}

// 27. A notifications read belongs to the concrete opening of the panel: a
//     close and a fresh opening in the same session drop the older answer,
//     while the fresh opening still reads and subscribes normally.
{
  state.login = false;
  state.signingOut = false;
  state.sessionReady = true;
  state.scope = "today";
  state.search = "";
  state.overview = baseOverview();
  state.tasks = [];
  state.open = new Set();
  state.details = {};
  state.fetching = {};
  state.tokensEdit = false;
  state.notifyEdit = false;
  state.push = null;
  state.sel = null;
  state.drawer = false;
  state.filterEdit = null;
  state.exportEdit = false;
  state.typing = false;
  pending.length = 0;
  const root = document.getElementById("root");
  app.overrideRender(originalRender);

  context.isSecureContext = true;
  context.PushManager = function PushManager() {};
  context.Notification.permission = "granted";
  const releases = [];
  context.navigator.serviceWorker = {
    register: async () => {},
    ready: Promise.resolve({ pushManager: { getSubscription: () => new Promise(resolve => { releases.push(resolve); }) } }),
  };
  const subOld = { endpoint: "https://push.example/old", toJSON: () => ({ endpoint: "https://push.example/old" }) };
  const subNew = { endpoint: "https://push.example/new", toJSON: () => ({ endpoint: "https://push.example/new" }) };

  const first = app.openNotify();
  await flush();
  assert.equal(releases.length, 1, "the first notifications opening did not read the browser subscription");

  state.notifyEdit = false; // the Close button of the panel
  const second = app.openNotify();
  await flush();
  assert.equal(releases.length, 2, "the reopened notifications panel did not read the browser subscription");

  root.children = ["second-panel"];
  releases[0](subOld);
  for (let i = 0; i < 6; i++) await flush();
  assert.equal(pending.filter(p => p.path === "/api/notifications/subscribe").length, 0,
    "a closed notifications opening registered its subscription on the server");
  await first;
  await flush();
  assert.equal(state.push, null, "a closed notifications opening wrote the reopened panel's state");
  assert.deepEqual(root.children, ["second-panel"], "a closed notifications opening painted over the reopened panel");

  releases[1](subNew);
  for (let i = 0; i < 6 && !pending.some(p => p.path === "/api/notifications/subscribe"); i++) await flush();
  const request = takePending("/api/notifications/subscribe");
  assert.deepEqual(JSON.parse(request.options.body).endpoint, subNew.endpoint,
    "the reopened panel sent another opening's subscription");
  request.resolve(reply(200, { settings: { leads: [15] } }));
  await second;
  await flush();
  assert.equal(state.push && state.push.sub, subNew, "the reopened panel did not apply its own subscription");
  assert.deepEqual(state.push && state.push.settings, { leads: [15] }, "the reopened panel did not apply its own settings");
  assert.equal(root.children[0] && root.children[0].attrs.id, "app", "the reopened panel did not paint its answer");

  context.Notification.permission = "default";
  context.isSecureContext = false;
  delete context.PushManager;
  delete context.navigator.serviceWorker;
  root.children = [];
}

// 28. A settings read keeps its owner across the service-worker waits: a
//     session replaced before the server dispatch sends nothing and writes
//     nothing.
{
  state.login = false;
  state.signingOut = false;
  state.sessionReady = true;
  state.scope = "today";
  state.search = "";
  state.overview = baseOverview();
  state.tasks = [];
  state.open = new Set();
  state.details = {};
  state.fetching = {};
  state.tokensEdit = false;
  state.notifyEdit = false;
  state.push = null;
  state.sel = null;
  state.drawer = false;
  state.filterEdit = null;
  state.exportEdit = false;
  state.typing = false;
  pending.length = 0;
  const root = document.getElementById("root");
  app.overrideRender(originalRender);

  context.isSecureContext = true;
  context.PushManager = function PushManager() {};
  context.Notification.permission = "granted";
  let release;
  context.navigator.serviceWorker = {
    register: async () => {},
    ready: Promise.resolve({ pushManager: { getSubscription: () => new Promise(resolve => { release = resolve; }) } }),
  };
  const sub = { endpoint: "https://push.example/next", toJSON: () => ({ endpoint: "https://push.example/next" }) };

  const opening = app.openNotify();
  await flush();
  assert.ok(release, "the notifications panel did not reach the browser subscription");
  root.children = ["next-session"];
  app.beginSession(); // a newer session takes over while the subscription is read
  state.sessionReady = true;
  release(sub);
  for (let i = 0; i < 6; i++) await flush();
  assert.equal(pending.filter(p => p.path === "/api/notifications/subscribe").length, 0,
    "a replaced session registered an old notifications subscription on the server");
  await opening;
  await flush();
  assert.equal(state.push, null, "a replaced session wrote the next session's push state");
  assert.deepEqual(root.children, ["next-session"], "a replaced session painted over the next page");

  context.Notification.permission = "default";
  context.isSecureContext = false;
  delete context.PushManager;
  delete context.navigator.serviceWorker;
  root.children = [];
}

// 29. A reply to an already sent settings read is scoped to the panel opening
//     that sent it: after a close and reopen in the same session it neither
//     shows the sign-in form nor paints or writes the newer panel.
{
  state.login = false;
  state.signingOut = false;
  state.sessionReady = true;
  state.scope = "today";
  state.search = "";
  state.overview = baseOverview();
  state.tasks = [];
  state.open = new Set();
  state.details = {};
  state.fetching = {};
  state.tokensEdit = false;
  state.notifyEdit = false;
  state.push = null;
  state.sel = null;
  state.drawer = false;
  state.filterEdit = null;
  state.exportEdit = false;
  state.typing = false;
  pending.length = 0;
  const root = document.getElementById("root");
  app.overrideRender(originalRender);
  const toastEl = document.getElementById("toast");
  toastEl.children = ["sentinel"]; toastEl.style.display = "none";
  loginCalls = 0;

  context.isSecureContext = true;
  context.PushManager = function PushManager() {};
  context.Notification.permission = "granted";
  const releases = [];
  context.navigator.serviceWorker = {
    register: async () => {},
    ready: Promise.resolve({ pushManager: { getSubscription: () => new Promise(resolve => { releases.push(resolve); }) } }),
  };
  const sub = { endpoint: "https://push.example/sent", toJSON: () => ({ endpoint: "https://push.example/sent" }) };

  const sent = app.openNotify();
  await flush();
  assert.equal(releases.length, 1, "the sending notifications panel did not reach the browser subscription");
  releases[0](sub);
  for (let i = 0; i < 6 && !pending.some(p => p.path === "/api/notifications/subscribe"); i++) await flush();
  const request = takePending("/api/notifications/subscribe");
  assert.deepEqual(JSON.parse(request.options.body).endpoint, sub.endpoint, "the sent subscription named another endpoint");

  // The panel is closed and opened again before the answer comes back.
  state.notifyEdit = false;
  const reopened = app.openNotify();
  await flush();
  assert.equal(releases.length, 2, "the reopened notifications panel did not reach the browser subscription");
  root.children = ["new-panel"];

  request.resolve(reply(401, {}));
  await sent;
  await flush();
  assert.equal(loginCalls, 0, "a reply from a closed notifications opening showed the sign-in form");
  assert.equal(state.push, null, "a reply from a closed notifications opening wrote the reopened panel's state");
  assert.deepEqual(root.children, ["new-panel"], "a reply from a closed notifications opening painted over the reopened panel");
  assert.deepEqual(toastEl.children, ["sentinel"], "a reply from a closed notifications opening replaced the toast");
  assert.equal(toastEl.style.display, "none", "a reply from a closed notifications opening showed the toast");

  releases[1](null);
  await reopened;
  await flush();
  assert.ok(state.push && state.push.sub === null && state.push.settings === null,
    "the reopened panel did not apply its own ordinary answer");

  context.Notification.permission = "default";
  context.isSecureContext = false;
  delete context.PushManager;
  delete context.navigator.serviceWorker;
  toastEl.children = []; toastEl.style.display = "none";
  root.children = [];
}

// 30. A settings save belongs to the opening that built the form: an ordinary
//     save is applied and paints, but a reply after the panel closed neither
//     writes its state nor repaints the page and does not turn a stale 401 into
//     the sign-in form; a save asked for after the close sends nothing.
{
  state.login = false;
  state.signingOut = false;
  state.sessionReady = true;
  state.scope = "today";
  state.search = "";
  state.overview = baseOverview();
  state.tasks = [];
  state.open.clear();
  state.details = {};
  state.fetching = {};
  state.tokensEdit = false;
  state.newToken = null;
  state.sel = null;
  state.drawer = false;
  state.filterEdit = null;
  state.exportEdit = false;
  state.typing = false;
  pending.length = 0;
  loginCalls = 0;
  const root = document.getElementById("root");
  const toastEl = document.getElementById("toast");
  toastEl.children = []; toastEl.style.display = "none";

  const sub = { endpoint: "https://push.example/save", toJSON: () => ({ endpoint: "https://push.example/save" }) };
  let paints = 0;
  app.overrideRender(() => { paints++; });

  // The ordinary save of the current opening is applied and paints.
  state.notifyEdit = true;
  state.notifyEpoch = 5;
  state.push = { sub, settings: { leads: [15], allDay: null, summary: null } };
  const form = app.notifyForm();
  const time = walk(form, el => el.tagName === "input" && el.attrs.type === "time" && el.listeners.change ? el : null);
  assert.ok(time, "the notification time control was not built");

  const saving = time.listeners.change[0]({ target: { value: "09:00" } });
  const request = takePending("/api/notifications/subscribe");
  assert.deepEqual(JSON.parse(request.options.body).settings, { leads: [15], allDay: "09:00", summary: null },
    "the save sent other settings");
  request.resolve(reply(200, { settings: { leads: [15], allDay: "09:00", summary: null } }));
  await saving;
  await flush();
  assert.deepEqual(state.push.settings, { leads: [15], allDay: "09:00", summary: null },
    "an ordinary save was not applied");
  assert.equal(paints, 1, "an ordinary save did not paint");

  // A reply that lands after the panel was closed writes nothing and paints nothing.
  const before = JSON.parse(JSON.stringify(state.push.settings));
  paints = 0;
  root.children = ["closed-panel"];
  const staleSaving = time.listeners.change[0]({ target: { value: "10:00" } });
  const staleRequest = takePending("/api/notifications/subscribe");
  state.notifyEdit = false; // the Close button of the panel
  staleRequest.resolve(reply(200, { settings: { leads: [15], allDay: "10:00", summary: null } }));
  await staleSaving;
  await flush();
  assert.deepEqual(state.push.settings, before, "a closed opening's save wrote the next UI's settings");
  assert.equal(paints, 0, "a closed opening's save repainted the page");
  assert.deepEqual(root.children, ["closed-panel"], "a closed opening's save painted over the closed panel");

  // A 401 for a save of that closed opening is reported to its caller only.
  paints = 0;
  loginCalls = 0;
  state.notifyEdit = true;
  state.notifyEpoch = 6;
  state.push = { sub, settings: { leads: [], allDay: null, summary: null } };
  const reopened = app.notifyForm();
  const timeAgain = walk(reopened, el => el.tagName === "input" && el.attrs.type === "time" && el.listeners.change ? el : null);
  assert.ok(timeAgain, "the reopened notification time control was not built");
  const signing = timeAgain.listeners.change[0]({ target: { value: "11:00" } });
  const loginRequest = takePending("/api/notifications/subscribe");
  state.notifyEdit = false;
  loginRequest.resolve(reply(401, {}));
  await signing;
  await flush();
  assert.equal(loginCalls, 0, "a closed opening's save 401 showed the sign-in form");
  assert.deepEqual(state.push.settings, { leads: [], allDay: null, summary: null },
    "a closed opening's save 401 wrote the next UI's settings");
  assert.equal(paints, 0, "a closed opening's save 401 repainted the page");

  // A save asked for after the close is not dispatched at all.
  pending.length = 0;
  await timeAgain.listeners.change[0]({ target: { value: "12:00" } });
  await flush();
  assert.equal(pending.filter(p => p.path === "/api/notifications/subscribe").length, 0,
    "a save after the close dispatched a request");
  app.overrideRender(() => {});
}

// 31. A notifications disable belongs to the concrete opening of the panel: an
//     ordinary disable still sends the server unsubscribe, unsubscribes the
//     browser and clears the state, while a disable closed and reopened before
//     its reply touches neither the newer panel's subscription nor its page.
{
  state.login = false;
  state.signingOut = false;
  state.sessionReady = true;
  state.scope = "today";
  state.search = "";
  state.overview = baseOverview();
  state.tasks = [];
  state.open.clear();
  state.details = {};
  state.fetching = {};
  state.tokensEdit = false;
  state.newToken = null;
  state.sel = null;
  state.drawer = false;
  state.filterEdit = null;
  state.exportEdit = false;
  state.typing = false;
  pending.length = 0;
  const root = document.getElementById("root");
  const pushSub = { endpoint: "https://push.example/disable", unsubscribed: 0, unsubscribe: async () => { pushSub.unsubscribed++; } };
  let getSub = async () => pushSub;
  context.navigator.serviceWorker = { getRegistration: async () => ({ pushManager: { getSubscription: () => getSub() } }) };
  let paints = 0;
  app.overrideRender(() => { paints++; });

  // The ordinary disable sends the server unsubscribe, unsubscribes the
  // browser, clears the state and paints the cleared switch.
  state.notifyEdit = true;
  state.notifyEpoch = 9;
  state.push = { sub: pushSub, settings: { leads: [] } };
  pushSub.unsubscribed = 0;
  const form = app.notifyForm();
  const enable = walk(form, el => el.tagName === "input" && el.attrs.type === "checkbox" ? el : null);
  assert.ok(enable && enable.listeners.change, "the notifications switch was not built");
  const disabling = enable.listeners.change[0]({ target: { checked: false } });
  for (let i = 0; i < 6 && !pending.some(p => p.path === "/api/notifications/unsubscribe"); i++) await flush();
  const request = takePending("/api/notifications/unsubscribe");
  assert.deepEqual(JSON.parse(request.options.body), { endpoint: pushSub.endpoint }, "the disable named another subscription");
  request.resolve(reply(200, {}));
  await disabling;
  await flush();
  assert.equal(pushSub.unsubscribed, 1, "an ordinary disable did not unsubscribe the browser");
  assert.ok(state.push && state.push.sub === null && state.push.settings === null, "an ordinary disable did not clear the push state");
  assert.equal(paints, 1, "an ordinary disable did not paint the cleared switch");

  // Closed and reopened while the browser subscription is read: no server
  // call, no browser unsubscribe, no state write and no repaint.
  state.notifyEdit = true;
  state.notifyEpoch = 10;
  state.push = { sub: pushSub, settings: { leads: [] } };
  pushSub.unsubscribed = 0;
  pending.length = 0;
  paints = 0;
  root.children = ["reopened-panel"];
  let release;
  getSub = () => new Promise(resolve => { release = resolve; });
  const form2 = app.notifyForm();
  const enable2 = walk(form2, el => el.tagName === "input" && el.attrs.type === "checkbox" ? el : null);
  assert.ok(enable2 && enable2.listeners.change, "the reopened notifications switch was not built");
  const disabling2 = enable2.listeners.change[0]({ target: { checked: false } });
  for (let i = 0; i < 6 && !release; i++) await flush();
  assert.ok(release, "the disable did not reach the browser subscription");
  state.notifyEdit = false;
  state.notifyEdit = true;
  state.notifyEpoch++;
  state.push = { sub: pushSub, settings: { leads: [15] } };
  release(pushSub);
  for (let i = 0; i < 8; i++) await flush();
  assert.equal(pending.filter(p => p.path === "/api/notifications/unsubscribe").length, 0,
    "a closed opening's disable sent the server unsubscribe");
  assert.equal(pushSub.unsubscribed, 0, "a closed opening's disable touched the browser subscription");
  assert.ok(state.push && state.push.settings && state.push.settings.leads,
    "a closed opening's disable cleared the newer push state");
  assert.equal(paints, 0, "a closed opening's disable repainted the page");
  assert.deepEqual(root.children, ["reopened-panel"], "a closed opening's disable painted over the reopened panel");
  await disabling2;
  await flush();
  app.overrideRender(() => {});
}

// 32. Leaving the panel for the offline page retires the opening: a save that
//     was already in flight writes and paints nothing, and the ordinary "Try
//     again" load still paints the authenticated page with the panel closed.
{
  state.login = false;
  state.signingOut = false;
  state.sessionReady = true;
  state.scope = "today";
  state.search = "";
  state.overview = baseOverview();
  state.tasks = [];
  state.open.clear();
  state.details = {};
  state.fetching = {};
  state.tokensEdit = false;
  state.newToken = null;
  state.sel = null;
  state.drawer = false;
  state.filterEdit = null;
  state.exportEdit = false;
  state.typing = false;
  pending.length = 0;
  const root = document.getElementById("root");
  app.overrideRender(originalRender);
  const sub = { endpoint: "https://push.example/offline", toJSON: () => ({ endpoint: "https://push.example/offline" }) };

  // The ordinary current panel starts a settings save.
  state.notifyEdit = true;
  state.notifyEpoch = 40;
  state.push = { sub, settings: { leads: [15], allDay: null, summary: null } };
  const form = app.notifyForm();
  const time = walk(form, el => el.tagName === "input" && el.attrs.type === "time" && el.listeners.change ? el : null);
  assert.ok(time, "the notification time control was not built");
  const saving = time.listeners.change[0]({ target: { value: "09:30" } });
  const request = takePending("/api/notifications/subscribe");
  const epochBefore = state.notifyEpoch;

  // The page turns into the offline notice: the panel and its opening are gone
  // synchronously, before the save's reply can land.
  app.showOffline();
  assert.equal(state.notifyEdit, false, "the offline page kept the notifications panel open");
  assert.ok(state.notifyEpoch > epochBefore, "the offline page did not retire the panel opening");
  assert.equal(state.push, null, "the offline page kept the ended panel's push state");

  let paints = 0;
  app.overrideRender(() => { paints++; });
  request.resolve(reply(200, { settings: { leads: [15], allDay: "09:30", summary: null } }));
  await saving;
  await flush();
  assert.equal(state.push, null, "a save from the closed panel wrote after the offline page");
  assert.equal(paints, 0, "a save from the closed panel painted the offline page");
  assert.equal(root.children[0] && root.children[0].className, "empty",
    "a save from the closed panel painted over the offline page");

  // The ordinary retry loads and paints the authenticated page; the panel stays
  // closed instead of coming back with the page.
  app.overrideRender(originalRender);
  const retry = app.load();
  const overview = takePending("/api/overview");
  const tasks = takePending("/api/tasks?scope=today");
  overview.resolve(reply(200, baseOverview()));
  tasks.resolve(reply(200, []));
  await retry;
  await flush();
  assert.equal(state.sessionReady, true, "the retry after offline did not become ready");
  assert.equal(state.notifyEdit, false, "the retry brought the notifications panel back");
  assert.equal(root.children[0] && root.children[0].attrs.id, "app",
    "the retry after offline did not paint the page");
  root.children = [];
}

// 33. A pending sign-out retires the panel before its render: a disable that was
//     already in flight sends nothing more, while the sign-out's own
//     session-only push-off still unsubscribes on the server. A failed logout
//     leaves the page usable and closed, and a later sign-out still ends on the
//     sign-in page.
{
  state.login = false;
  state.signingOut = false;
  state.sessionReady = true;
  state.scope = "today";
  state.search = "";
  state.overview = baseOverview();
  state.tasks = [];
  state.open.clear();
  state.details = {};
  state.fetching = {};
  state.tokensEdit = false;
  state.newToken = null;
  state.sel = null;
  state.drawer = false;
  state.filterEdit = null;
  state.exportEdit = false;
  state.typing = false;
  pending.length = 0;
  loginCalls = 0;
  const root = document.getElementById("root");
  app.overrideRender(originalRender);

  const pushSub = { endpoint: "https://push.example/signout", unsubscribed: 0, unsubscribe: async () => { pushSub.unsubscribed++; } };
  let firstRead = true;
  let releaseDisable;
  context.navigator.serviceWorker = {
    getRegistration: async () => ({ pushManager: { getSubscription: () => {
      if (firstRead) { firstRead = false; return new Promise(resolve => { releaseDisable = resolve; }); }
      return Promise.resolve(pushSub);
    } } }),
  };

  // The current panel starts a disable; it is still reading the browser
  // subscription when the sign-out begins.
  state.notifyEdit = true;
  state.notifyEpoch = 50;
  state.push = { sub: pushSub, settings: { leads: [] } };
  const form = app.notifyForm();
  const enable = walk(form, el => el.tagName === "input" && el.attrs.type === "checkbox" ? el : null);
  assert.ok(enable && enable.listeners.change, "the notifications switch was not built");
  const disabling = enable.listeners.change[0]({ target: { checked: false } });
  for (let i = 0; i < 6 && !releaseDisable; i++) await flush();
  assert.ok(releaseDisable, "the disable did not reach the browser subscription");

  const signingOut = app.signOut();
  assert.equal(state.notifyEdit, false, "a pending sign-out kept the notifications panel");
  assert.equal(state.push, null, "a pending sign-out kept the panel's push state");
  assert.equal(root.children[0] && root.children[0].attrs.id, "app",
    "a pending sign-out did not paint its own page without the panel");
  for (let i = 0; i < 6 && !pending.some(p => p.path === "/api/notifications/unsubscribe"); i++) await flush();
  assert.equal(pending.filter(p => p.path === "/api/notifications/unsubscribe").length, 1,
    "the sign-out did not start its own session-only unsubscribe");
  const signoutUnsub = takePending("/api/notifications/unsubscribe");
  assert.deepEqual(JSON.parse(signoutUnsub.options.body), { endpoint: pushSub.endpoint },
    "the sign-out unsubscribe named another subscription");

  // The old disable resumes after the transition: it must not send its own
  // server unsubscribe or touch the browser subscription.
  releaseDisable(pushSub);
  for (let i = 0; i < 8; i++) await flush();
  assert.equal(pending.filter(p => p.path === "/api/notifications/unsubscribe").length, 0,
    "a closed opening's disable sent its unsubscribe after the sign-out");
  assert.equal(pushSub.unsubscribed, 0, "a closed opening's disable unsubscribed the browser");
  await disabling;
  await flush();

  // The ordinary failed logout leaves the page usable and the panel closed.
  signoutUnsub.resolve(reply(200, {}));
  for (let i = 0; i < 6 && !pending.some(p => p.path === "/api/logout"); i++) await flush();
  takePending("/api/logout").resolve(reply(500, { error: "nope" }));
  await signingOut;
  await flush();
  assert.equal(state.signingOut, false, "a failed logout left the page pending");
  assert.equal(loginCalls, 0, "a failed logout showed the sign-in page");
  assert.equal(state.notifyEdit, false, "a failed logout brought the notifications panel back");

  // A later ordinary sign-out still performs its own unsubscribe and reaches
  // the sign-in page.
  const again = app.signOut();
  for (let i = 0; i < 6 && !pending.some(p => p.path === "/api/notifications/unsubscribe"); i++) await flush();
  takePending("/api/notifications/unsubscribe").resolve(reply(200, {}));
  for (let i = 0; i < 6 && !pending.some(p => p.path === "/api/logout"); i++) await flush();
  takePending("/api/logout").resolve(reply(200, {}));
  await again;
  await flush();
  assert.equal(loginCalls, 1, "a successful sign-out did not end on the sign-in page");
  assert.equal(pushSub.unsubscribed, 2, "the sign-outs did not unsubscribe the browser");
  app.overrideRender(() => {});
  root.children = [];
}

// 34. A control of the authenticated view cannot reopen the notifications panel
//     into a pending sign-out: the opening is inert before it touches state, so
//     the leaving page neither reads the browser subscription nor paints, and
//     the same control opens the panel again once the page is live.
{
  state.login = false;
  state.signingOut = false;
  state.sessionReady = true;
  state.scope = "today";
  state.search = "";
  state.overview = baseOverview();
  state.tasks = [];
  state.open.clear();
  state.details = {};
  state.fetching = {};
  state.tokensEdit = false;
  state.newToken = null;
  state.sel = null;
  state.drawer = false;
  state.filterEdit = null;
  state.exportEdit = false;
  state.typing = false;
  state.notifyEdit = false;
  state.push = null;
  pending.length = 0;
  loginCalls = 0;
  const root = document.getElementById("root");
  app.overrideRender(originalRender);

  context.isSecureContext = true;
  context.PushManager = function PushManager() {};
  context.Notification.permission = "granted";
  let reads = 0, registers = 0;
  const subscriptionOf = async () => { reads++; return null; };
  context.navigator.serviceWorker = {
    register: async () => { registers++; },
    ready: Promise.resolve({ pushManager: { getSubscription: subscriptionOf } }),
    getRegistration: async () => ({ pushManager: { getSubscription: subscriptionOf } }),
  };

  // The ordinary control of the live page opens the panel and reads the
  // browser subscription.
  const opening = app.openNotify();
  await flush();
  await opening;
  assert.equal(state.notifyEdit, true, "the live page did not open the notifications panel");
  assert.equal(reads, 1, "the live page did not read the browser subscription");

  // The panel is closed and a sign-out begins; its push-off is still waiting for
  // the browser when the same control is used again.
  state.notifyEdit = false;
  const signingOut = app.signOut();
  const epochPending = state.notifyEpoch;
  assert.equal(state.signingOut, true, "the sign-out did not mark the page pending");
  assert.equal(state.notifyEdit, false, "a pending sign-out kept the notifications panel");
  for (let i = 0; i < 6 && !pending.some(p => p.path === "/api/logout"); i++) await flush();
  assert.ok(pending.some(p => p.path === "/api/logout"), "the sign-out did not reach its logout");

  const readsBefore = reads, registersBefore = registers;
  await app.openNotify();
  await flush();
  assert.equal(state.notifyEdit, false, "a pending sign-out's control reopened the notifications panel");
  assert.equal(state.notifyEpoch, epochPending, "a pending sign-out's control advanced the panel generation");
  assert.equal(reads, readsBefore, "a pending sign-out's control read the browser subscription");
  assert.equal(registers, registersBefore, "a pending sign-out's control registered the service worker again");
  assert.equal(state.push, null, "a pending sign-out's control wrote push state");
  assert.equal(root.children[0] && root.children[0].attrs.id, "app",
    "a pending sign-out's control painted the page");

  takePending("/api/logout").resolve(reply(200, {}));
  await signingOut;
  await flush();
  assert.equal(loginCalls, 1, "the sign-out did not end on the sign-in page");

  // The sign-in page has no authenticated view either.
  state.login = true;
  const loginReads = reads;
  await app.openNotify();
  await flush();
  assert.equal(state.notifyEdit, false, "the sign-in page opened the notifications panel");
  assert.equal(reads, loginReads, "the sign-in page read the browser subscription");
  state.login = false;

  // Once the page is live again the same control opens the panel normally.
  const again = app.openNotify();
  await flush();
  await again;
  assert.equal(state.notifyEdit, true, "a live page could not open the notifications panel");
  assert.equal(reads, loginReads + 1, "a live page did not read the browser subscription again");

  context.Notification.permission = "default";
  context.isSecureContext = false;
  delete context.PushManager;
  delete context.navigator.serviceWorker;
  state.notifyEdit = false;
  state.push = null;
  root.children = [];
  app.overrideRender(() => {});
}

// 35. A sign-out accounts for a browser subscription it already dispatched: the
//     subscription that appears after the push-off looked for one is dropped
//     once, the retired panel never registers it, and the logout waits for that
//     browser call instead of leaving its endpoint behind.
{
  state.login = false;
  state.signingOut = false;
  state.sessionReady = true;
  state.scope = "today";
  state.search = "";
  state.overview = baseOverview();
  state.tasks = [];
  state.open.clear();
  state.details = {};
  state.fetching = {};
  state.tokensEdit = false;
  state.newToken = null;
  state.sel = null;
  state.drawer = false;
  state.filterEdit = null;
  state.exportEdit = false;
  state.typing = false;
  state.notifyEdit = false;
  state.push = null;
  pending.length = 0;
  loginCalls = 0;
  const root = document.getElementById("root");
  app.overrideRender(originalRender);
  const sub = { endpoint: "https://push.example/late", unsubscribed: 0,
    toJSON: () => ({ endpoint: "https://push.example/late" }),
    unsubscribe: async () => { sub.unsubscribed++; } };
  let subscribeCalls = 0, releaseSubscribe;
  context.isSecureContext = true;
  context.PushManager = function PushManager() {};
  context.Notification.permission = "granted";
  context.Notification.requestPermission = async () => "granted";
  context.navigator.serviceWorker = {
    register: async () => {},
    ready: Promise.resolve({ pushManager: {
      getSubscription: async () => null,
      subscribe: () => { subscribeCalls++; return new Promise(resolve => { releaseSubscribe = resolve; }); },
    } }),
    getRegistration: async () => ({ pushManager: { getSubscription: async () => null } }),
  };

  // The open panel starts enabling notifications in this browser.
  state.notifyEdit = true;
  state.notifyEpoch = 60;
  state.push = { sub: null, settings: null };
  const form = app.notifyForm();
  const enable = walk(form, el => el.tagName === "input" && el.attrs.type === "checkbox" && el.listeners.change ? el : null);
  assert.ok(enable && enable.listeners.change, "the notifications switch was not built");
  const enabling = enable.listeners.change[0]({ target: { checked: true } });
  for (let i = 0; i < 6 && !pending.some(p => p.path === "/api/notifications/key"); i++) await flush();
  takePending("/api/notifications/key").resolve(reply(200, { key: "a2V5" }));
  for (let i = 0; i < 6 && !subscribeCalls; i++) await flush();
  assert.equal(subscribeCalls, 1, "the enable did not dispatch the browser subscription");

  // The sign-out begins while that browser call is still open.
  const signingOut = app.signOut();
  assert.equal(state.notifyEdit, false, "a pending sign-out kept the notifications panel");
  assert.equal(state.push, null, "a pending sign-out kept the panel's push state");
  for (let i = 0; i < 8; i++) await flush();
  assert.equal(pending.filter(p => p.path === "/api/logout").length, 0,
    "the sign-out reached its logout before the dispatched browser subscription settled");
  assert.equal(sub.unsubscribed, 0, "the sign-out dropped a subscription the browser had not made yet");

  // The browser call finishes for the panel that is gone: the subscription is
  // dropped once, never registered, and the sign-out then goes on.
  releaseSubscribe(sub);
  for (let i = 0; i < 8 && !pending.some(p => p.path === "/api/logout"); i++) await flush();
  assert.equal(sub.unsubscribed, 1, "the subscription that appeared after the sign-out was not dropped");
  assert.equal(pending.filter(p => p.path === "/api/notifications/subscribe").length, 0,
    "the retired panel registered the subscription it was opening");
  assert.ok(pending.some(p => p.path === "/api/logout"), "the sign-out did not go on after the browser settled");
  takePending("/api/logout").resolve(reply(200, {}));
  await signingOut;
  await enabling;
  for (let i = 0; i < 6; i++) await flush();
  assert.equal(sub.unsubscribed, 1, "the subscription was dropped more than once");
  assert.equal(pending.filter(p => p.path === "/api/notifications/subscribe").length, 0,
    "the retired panel registered its subscription after the sign-out");
  assert.equal(state.push, null, "the retired panel wrote push state after the sign-out");
  assert.equal(loginCalls, 1, "the sign-out did not end on the sign-in page");

  context.Notification.permission = "default";
  context.Notification.requestPermission = async () => "denied";
  context.isSecureContext = false;
  delete context.PushManager;
  delete context.navigator.serviceWorker;
  state.notifyEdit = false;
  state.push = null;
  root.children = [];
  app.overrideRender(() => {});
}

// 36. A browser subscription the browser refuses leaves the panel usable and a
//     later sign-out unheld: the rejected dispatch is reported, nothing is
//     written or registered, and the transition does not wait for a failed call.
{
  state.login = false;
  state.signingOut = false;
  state.sessionReady = true;
  state.scope = "today";
  state.search = "";
  state.overview = baseOverview();
  state.tasks = [];
  state.open.clear();
  state.details = {};
  state.fetching = {};
  state.tokensEdit = false;
  state.newToken = null;
  state.sel = null;
  state.drawer = false;
  state.filterEdit = null;
  state.exportEdit = false;
  state.typing = false;
  state.notifyEdit = false;
  state.push = null;
  pending.length = 0;
  loginCalls = 0;
  const root = document.getElementById("root");
  const toastEl = document.getElementById("toast");
  toastEl.children = []; toastEl.style.display = "none";
  app.overrideRender(originalRender);
  let subscribeCalls = 0;
  context.isSecureContext = true;
  context.PushManager = function PushManager() {};
  context.Notification.permission = "granted";
  context.Notification.requestPermission = async () => "granted";
  context.navigator.serviceWorker = {
    register: async () => {},
    ready: Promise.resolve({ pushManager: {
      getSubscription: async () => null,
      subscribe: () => { subscribeCalls++; return Promise.reject(new Error("Push service error")); },
    } }),
    getRegistration: async () => ({ pushManager: { getSubscription: async () => null } }),
  };

  state.notifyEdit = true;
  state.notifyEpoch = 70;
  state.push = { sub: null, settings: null };
  const form = app.notifyForm();
  const enable = walk(form, el => el.tagName === "input" && el.attrs.type === "checkbox" && el.listeners.change ? el : null);
  assert.ok(enable && enable.listeners.change, "the notifications switch was not built");
  const enabled = enable.listeners.change[0]({ target: { checked: true } });
  for (let i = 0; i < 6 && !pending.some(p => p.path === "/api/notifications/key"); i++) await flush();
  takePending("/api/notifications/key").resolve(reply(200, { key: "a2V5" }));
  for (let i = 0; i < 6 && !subscribeCalls; i++) await flush();
  await enabled;
  await flush();
  assert.equal(subscribeCalls, 1, "the enable did not dispatch the browser subscription");
  assert.ok(state.notifyEdit, "a refused browser subscription closed the notifications panel");
  assert.ok(state.push && state.push.sub === null && state.push.settings === null,
    "a refused browser subscription wrote a live push state");
  assert.equal(pending.filter(p => p.path === "/api/notifications/subscribe").length, 0,
    "a refused browser subscription was registered on the server");
  assert.equal(toastEl.children[0], "Push service error",
    "the refused browser subscription was not reported to the person");
  assert.equal(toastEl.style.display, "block", "the refused browser subscription did not show the toast");

  // The failed dispatch is not left behind: an ordinary sign-out still reaches
  // its own steps and the sign-in page.
  const signingOut = app.signOut();
  for (let i = 0; i < 8 && !pending.some(p => p.path === "/api/logout"); i++) await flush();
  assert.ok(pending.some(p => p.path === "/api/logout"),
    "a refused browser subscription left the sign-out waiting");
  takePending("/api/logout").resolve(reply(200, {}));
  await signingOut;
  await flush();
  assert.equal(loginCalls, 1, "the sign-out after a refused browser subscription did not end on the sign-in page");

  context.Notification.permission = "default";
  context.Notification.requestPermission = async () => "denied";
  context.isSecureContext = false;
  delete context.PushManager;
  delete context.navigator.serviceWorker;
  toastEl.children = []; toastEl.style.display = "none";
  state.notifyEdit = false;
  state.push = null;
  root.children = [];
  app.overrideRender(() => {});
}

// 37. Two sign-outs share one dispatched browser subscribe: the second does not
//     reach its logout while that subscribe is still open, the subscription is
//     dropped once, and only the current transition ends on the sign-in page.
{
  state.login = false;
  state.signingOut = false;
  state.sessionReady = true;
  state.scope = "today";
  state.search = "";
  state.overview = baseOverview();
  state.tasks = [];
  state.open.clear();
  state.details = {};
  state.fetching = {};
  state.tokensEdit = false;
  state.newToken = null;
  state.sel = null;
  state.drawer = false;
  state.filterEdit = null;
  state.exportEdit = false;
  state.typing = false;
  state.notifyEdit = false;
  state.push = null;
  pending.length = 0;
  loginCalls = 0;
  const root = document.getElementById("root");
  app.overrideRender(originalRender);
  const sub = { endpoint: "https://push.example/repeated", unsubscribed: 0,
    toJSON: () => ({ endpoint: "https://push.example/repeated" }),
    unsubscribe: async () => { sub.unsubscribed++; } };
  let subscribeCalls = 0, releaseSubscribe;
  context.isSecureContext = true;
  context.PushManager = function PushManager() {};
  context.Notification.permission = "granted";
  context.Notification.requestPermission = async () => "granted";
  context.navigator.serviceWorker = {
    register: async () => {},
    ready: Promise.resolve({ pushManager: {
      getSubscription: async () => null,
      subscribe: () => { subscribeCalls++; return new Promise(resolve => { releaseSubscribe = resolve; }); },
    } }),
    getRegistration: async () => ({ pushManager: { getSubscription: async () => null } }),
  };

  // The open panel starts enabling notifications in this browser.
  state.notifyEdit = true;
  state.notifyEpoch = 80;
  state.push = { sub: null, settings: null };
  const form = app.notifyForm();
  const enable = walk(form, el => el.tagName === "input" && el.attrs.type === "checkbox" && el.listeners.change ? el : null);
  assert.ok(enable && enable.listeners.change, "the notifications switch was not built");
  const enabling = enable.listeners.change[0]({ target: { checked: true } });
  for (let i = 0; i < 6 && !pending.some(p => p.path === "/api/notifications/key"); i++) await flush();
  takePending("/api/notifications/key").resolve(reply(200, { key: "a2V5" }));
  for (let i = 0; i < 6 && !subscribeCalls; i++) await flush();
  assert.equal(subscribeCalls, 1, "the enable did not dispatch the browser subscription");

  // The first sign-out waits for that browser call instead of logging out.
  const first = app.signOut();
  for (let i = 0; i < 8; i++) await flush();
  assert.equal(pending.filter(p => p.path === "/api/logout").length, 0,
    "the first sign-out reached logout before the browser settled");

  // A second sign-out starts during the same wait. It observes the same record
  // and must not reach its own logout ahead of the settlement either.
  const second = app.signOut();
  for (let i = 0; i < 8; i++) await flush();
  assert.equal(pending.filter(p => p.path === "/api/logout").length, 0,
    "a second sign-out outran the dispatched browser subscription");
  assert.equal(sub.unsubscribed, 0, "a sign-out dropped a subscription the browser had not made yet");

  releaseSubscribe(sub);
  for (let i = 0; i < 8 && !pending.some(p => p.path === "/api/logout"); i++) await flush();
  assert.equal(sub.unsubscribed, 1, "the shared dispatched subscription was not dropped exactly once");
  assert.equal(pending.filter(p => p.path === "/api/notifications/subscribe").length, 0,
    "a retired opening registered the subscription it was opening");
  assert.equal(pending.filter(p => p.path === "/api/logout").length, 1,
    "the current sign-out did not go on after the browser settled");
  takePending("/api/logout").resolve(reply(200, {}));
  await first;
  await second;
  await enabling;
  for (let i = 0; i < 6; i++) await flush();
  assert.equal(sub.unsubscribed, 1, "the subscription was dropped more than once");
  assert.equal(loginCalls, 1, "the current sign-out did not end on the sign-in page");

  context.Notification.permission = "default";
  context.Notification.requestPermission = async () => "denied";
  context.isSecureContext = false;
  delete context.PushManager;
  delete context.navigator.serviceWorker;
  state.notifyEdit = false;
  state.push = null;
  root.children = [];
  app.overrideRender(() => {});
}

// 38. A push-off that already sees the subscription and a subscribe record that
//     resolves to the same endpoint drop it once: the server and the browser are
//     told once, and the retired enable does not register it.
{
  state.login = false;
  state.signingOut = false;
  state.sessionReady = true;
  state.scope = "today";
  state.search = "";
  state.overview = baseOverview();
  state.tasks = [];
  state.open.clear();
  state.details = {};
  state.fetching = {};
  state.tokensEdit = false;
  state.newToken = null;
  state.sel = null;
  state.drawer = false;
  state.filterEdit = null;
  state.exportEdit = false;
  state.typing = false;
  state.notifyEdit = false;
  state.push = null;
  pending.length = 0;
  const root = document.getElementById("root");
  app.overrideRender(originalRender);
  const pushSub = { endpoint: "https://push.example/visible", unsubscribed: 0,
    toJSON: () => ({ endpoint: "https://push.example/visible" }),
    unsubscribe: async () => { pushSub.unsubscribed++; } };
  let subscribeCalls = 0, releaseSubscribe;
  const registration = { pushManager: {
    getSubscription: async () => pushSub,
    subscribe: () => { subscribeCalls++; return new Promise(resolve => { releaseSubscribe = resolve; }); },
  } };
  context.isSecureContext = true;
  context.PushManager = function PushManager() {};
  context.Notification.permission = "granted";
  context.Notification.requestPermission = async () => "granted";
  context.navigator.serviceWorker = {
    register: async () => {},
    ready: Promise.resolve(registration),
    getRegistration: async () => registration,
  };

  // The current panel enables; the browser subscribe stays open while
  // getSubscription already shows the same subscription.
  state.notifyEdit = true;
  state.notifyEpoch = 90;
  state.push = { sub: pushSub, settings: { leads: [] } };
  const form = app.notifyForm();
  const enable = walk(form, el => el.tagName === "input" && el.attrs.type === "checkbox" && el.listeners.change ? el : null);
  assert.ok(enable && enable.listeners.change, "the notifications switch was not built");
  const enabling = enable.listeners.change[0]({ target: { checked: true } });
  for (let i = 0; i < 6 && !pending.some(p => p.path === "/api/notifications/key"); i++) await flush();
  takePending("/api/notifications/key").resolve(reply(200, { key: "a2V5" }));
  for (let i = 0; i < 6 && !subscribeCalls; i++) await flush();
  assert.equal(subscribeCalls, 1, "the enable did not dispatch the browser subscription");

  // The same panel is disabled: the observed subscription is dropped, and the
  // dispatched record resolving to that endpoint is not dropped again.
  const disabling = app.pushOff({ session: state.sessionEpoch, panel: 90 });
  for (let i = 0; i < 6 && !pending.some(p => p.path === "/api/notifications/unsubscribe"); i++) await flush();
  const request = takePending("/api/notifications/unsubscribe");
  assert.deepEqual(JSON.parse(request.options.body), { endpoint: pushSub.endpoint },
    "the disable named another subscription");
  request.resolve(reply(200, {}));
  releaseSubscribe(pushSub);
  await disabling;
  for (let i = 0; i < 6; i++) await flush();
  assert.equal(pushSub.unsubscribed, 1, "the same endpoint was not unsubscribed exactly once");
  assert.equal(pending.filter(p => p.path === "/api/notifications/subscribe").length, 0,
    "the retired enable registered the subscription its push-off dropped");
  await enabling;
  for (let i = 0; i < 6; i++) await flush();
  assert.equal(pushSub.unsubscribed, 1, "the same endpoint was unsubscribed twice");
  assert.ok(state.push && state.push.sub === null && state.push.settings === null,
    "the disable did not clear the push state");

  context.Notification.permission = "default";
  context.Notification.requestPermission = async () => "denied";
  context.isSecureContext = false;
  delete context.PushManager;
  delete context.navigator.serviceWorker;
  state.notifyEdit = false;
  state.push = null;
  root.children = [];
  app.overrideRender(() => {});
}

// 39. A reopened panel that shows the same endpoint owns it: the retired
//     opening's cleanup does not unsubscribe the subscription the live panel has
//     just registered, so a reopen keeps notifications working.
{
  state.login = false;
  state.signingOut = false;
  state.sessionReady = true;
  state.scope = "today";
  state.search = "";
  state.overview = baseOverview();
  state.tasks = [];
  state.open.clear();
  state.details = {};
  state.fetching = {};
  state.tokensEdit = false;
  state.newToken = null;
  state.sel = null;
  state.drawer = false;
  state.filterEdit = null;
  state.exportEdit = false;
  state.typing = false;
  state.notifyEdit = false;
  state.push = null;
  pending.length = 0;
  const root = document.getElementById("root");
  app.overrideRender(originalRender);
  const liveSub = { endpoint: "https://push.example/reopen", unsubscribed: 0,
    toJSON: () => ({ endpoint: "https://push.example/reopen" }),
    unsubscribe: async () => { liveSub.unsubscribed++; } };
  let subscribeCalls = 0, releaseSubscribe;
  const registration = { pushManager: {
    getSubscription: async () => liveSub,
    subscribe: () => { subscribeCalls++; return new Promise(resolve => { releaseSubscribe = resolve; }); },
  } };
  context.isSecureContext = true;
  context.PushManager = function PushManager() {};
  context.Notification.permission = "granted";
  context.Notification.requestPermission = async () => "granted";
  context.navigator.serviceWorker = {
    register: async () => {},
    ready: Promise.resolve(registration),
    getRegistration: async () => registration,
  };

  // Panel A enables; its browser subscribe is still open when the panel closes.
  state.notifyEdit = true;
  state.notifyEpoch = 100;
  state.push = { sub: null, settings: null };
  const form = app.notifyForm();
  const enable = walk(form, el => el.tagName === "input" && el.attrs.type === "checkbox" && el.listeners.change ? el : null);
  assert.ok(enable && enable.listeners.change, "the notifications switch was not built");
  const enabling = enable.listeners.change[0]({ target: { checked: true } });
  for (let i = 0; i < 6 && !pending.some(p => p.path === "/api/notifications/key"); i++) await flush();
  takePending("/api/notifications/key").resolve(reply(200, { key: "a2V5" }));
  for (let i = 0; i < 6 && !subscribeCalls; i++) await flush();
  assert.equal(subscribeCalls, 1, "the enable did not dispatch the browser subscription");

  // The panel is opened again: the same endpoint is visible and the live
  // opening registers it with its own settings.
  pending.length = 0;
  const opening = app.openNotify();
  for (let i = 0; i < 6 && !pending.some(p => p.path === "/api/notifications/subscribe"); i++) await flush();
  const register = takePending("/api/notifications/subscribe");
  assert.equal(JSON.parse(register.options.body).endpoint, liveSub.endpoint,
    "the reopened panel registered another endpoint");
  register.resolve(reply(200, { settings: { leads: [15] } }));
  await opening;
  await flush();
  assert.equal(state.push && state.push.sub, liveSub, "the reopened panel did not apply its own subscription");

  // The retired opening's browser call finishes. The subscription the live
  // panel owns must stay.
  releaseSubscribe(liveSub);
  await enabling;
  for (let i = 0; i < 6; i++) await flush();
  assert.equal(liveSub.unsubscribed, 0,
    "a retired opening detached the subscription the reopened panel owns");
  assert.equal(pending.filter(p => p.path === "/api/notifications/subscribe").length, 0,
    "the retired opening registered its subscription");
  assert.equal(state.push && state.push.sub, liveSub, "the retired opening wrote the reopened panel's state");

  context.Notification.permission = "default";
  context.Notification.requestPermission = async () => "denied";
  context.isSecureContext = false;
  delete context.PushManager;
  delete context.navigator.serviceWorker;
  state.notifyEdit = false;
  state.push = null;
  root.children = [];
  app.overrideRender(() => {});
}

// 40. A reopened panel that enables again adopts the browser subscribe that is
//     still open: the browser is asked once, the retired opening neither
//     registers nor drops the result, and the live panel registers it once.
{
  state.login = false;
  state.signingOut = false;
  state.sessionReady = true;
  state.scope = "today";
  state.search = "";
  state.overview = baseOverview();
  state.tasks = [];
  state.open.clear();
  state.details = {};
  state.fetching = {};
  state.tokensEdit = false;
  state.newToken = null;
  state.sel = null;
  state.drawer = false;
  state.filterEdit = null;
  state.exportEdit = false;
  state.typing = false;
  state.notifyEdit = false;
  state.push = null;
  pending.length = 0;
  const root = document.getElementById("root");
  app.overrideRender(originalRender);
  const liveSub = { endpoint: "https://push.example/adopt", unsubscribed: 0,
    toJSON: () => ({ endpoint: "https://push.example/adopt" }),
    unsubscribe: async () => { liveSub.unsubscribed++; } };
  let subscribeCalls = 0, releaseSubscribe;
  const registration = { pushManager: {
    getSubscription: async () => null,
    subscribe: () => { subscribeCalls++; return new Promise(resolve => { releaseSubscribe = resolve; }); },
  } };
  context.isSecureContext = true;
  context.PushManager = function PushManager() {};
  context.Notification.permission = "granted";
  context.Notification.requestPermission = async () => "granted";
  context.navigator.serviceWorker = {
    register: async () => {},
    ready: Promise.resolve(registration),
    getRegistration: async () => registration,
  };

  // Panel A enables; the browser subscribe remains open.
  state.notifyEdit = true;
  state.notifyEpoch = 110;
  state.push = { sub: null, settings: null };
  const firstForm = app.notifyForm();
  const firstEnable = walk(firstForm, el => el.tagName === "input" && el.attrs.type === "checkbox" && el.listeners.change ? el : null);
  assert.ok(firstEnable && firstEnable.listeners.change, "the first notifications switch was not built");
  const firstEnabling = firstEnable.listeners.change[0]({ target: { checked: true } });
  for (let i = 0; i < 6 && !pending.some(p => p.path === "/api/notifications/key"); i++) await flush();
  takePending("/api/notifications/key").resolve(reply(200, { key: "a2V5" }));
  for (let i = 0; i < 6 && !subscribeCalls; i++) await flush();
  assert.equal(subscribeCalls, 1, "the first enable did not dispatch the browser subscription");

  // The panel is closed and opened again; the new opening enables notifications
  // again and adopts the open browser call.
  const opening = app.openNotify();
  await opening;
  await flush();
  const secondForm = app.notifyForm();
  const secondEnable = walk(secondForm, el => el.tagName === "input" && el.attrs.type === "checkbox" && el.listeners.change ? el : null);
  assert.ok(secondEnable && secondEnable.listeners.change, "the reopened notifications switch was not built");
  const secondEnabling = secondEnable.listeners.change[0]({ target: { checked: true } });
  for (let i = 0; i < 6 && !pending.some(p => p.path === "/api/notifications/key"); i++) await flush();
  takePending("/api/notifications/key").resolve(reply(200, { key: "a2V5" }));
  for (let i = 0; i < 8; i++) await flush();
  assert.equal(subscribeCalls, 1, "the reopened panel asked the browser for a second subscription");

  releaseSubscribe(liveSub);
  for (let i = 0; i < 8 && !pending.some(p => p.path === "/api/notifications/subscribe"); i++) await flush();
  const register = takePending("/api/notifications/subscribe");
  assert.equal(JSON.parse(register.options.body).endpoint, liveSub.endpoint,
    "the live panel registered another endpoint");
  register.resolve(reply(200, { settings: { leads: [] } }));
  await firstEnabling;
  await secondEnabling;
  for (let i = 0; i < 6; i++) await flush();
  assert.equal(pending.filter(p => p.path === "/api/notifications/subscribe").length, 0,
    "the retired opening registered the adopted subscription");
  assert.equal(liveSub.unsubscribed, 0, "the adopted subscription was dropped");
  assert.equal(state.push && state.push.sub, liveSub, "the live panel did not apply the adopted subscription");

  context.Notification.permission = "default";
  context.Notification.requestPermission = async () => "denied";
  context.isSecureContext = false;
  delete context.PushManager;
  delete context.navigator.serviceWorker;
  state.notifyEdit = false;
  state.push = null;
  root.children = [];
  app.overrideRender(() => {});
}

// 41. A repeated sign-out joins an ordinary, observed-only browser unsubscribe
//     that is already in flight: its own failed read cannot outrun the cleanup,
//     the endpoint is detached once, and only the current transition logs out.
{
  state.login = false;
  state.signingOut = false;
  state.sessionReady = true;
  state.notifyEdit = false;
  state.push = null;
  pending.length = 0;
  loginCalls = 0;
  const root = document.getElementById("root");
  app.overrideRender(originalRender);
  let releaseUnsub;
  const pushSub = { endpoint: "https://push.example/observed", unsubscribed: 0,
    unsubscribe: () => { pushSub.unsubscribed++; return new Promise(resolve => { releaseUnsub = resolve; }); } };
  let reads = 0;
  context.navigator.serviceWorker = { getRegistration: async () => ({ pushManager: {
    getSubscription: async () => { reads++; if (reads === 1) return pushSub; throw new Error("read failed"); },
  } }) };
  state.push = { sub: pushSub, settings: { leads: [] } };

  // The first sign-out observes the subscription and sends its unsubscribe.
  const first = app.signOut();
  for (let i = 0; i < 6 && !pending.some(p => p.path === "/api/notifications/unsubscribe"); i++) await flush();
  assert.equal(reads, 1, "the first sign-out did not read the browser subscription");
  takePending("/api/notifications/unsubscribe").resolve(reply(200, {}));
  for (let i = 0; i < 8 && !releaseUnsub; i++) await flush();
  assert.ok(releaseUnsub, "the sign-out did not start the browser unsubscribe");
  assert.equal(pushSub.unsubscribed, 1, "the observed endpoint was not detached");

  // A second sign-out starts while that browser unsubscribe is still open. Its
  // own read would fail; it must join the cleanup instead of reaching logout.
  const second = app.signOut();
  for (let i = 0; i < 8; i++) await flush();
  assert.equal(reads, 1, "a second sign-out read the browser again instead of joining the cleanup");
  assert.equal(pending.filter(p => p.path === "/api/logout").length, 0,
    "a second sign-out outran the browser unsubscribe already in flight");
  assert.equal(pushSub.unsubscribed, 1, "the endpoint was detached before the in-flight cleanup settled");

  releaseUnsub();
  for (let i = 0; i < 8 && !pending.some(p => p.path === "/api/logout"); i++) await flush();
  assert.equal(pending.filter(p => p.path === "/api/logout").length, 1,
    "the current sign-out did not go on after the cleanup settled");
  takePending("/api/logout").resolve(reply(200, {}));
  await first;
  await second;
  for (let i = 0; i < 6; i++) await flush();
  assert.equal(pushSub.unsubscribed, 1, "the observed endpoint was detached more than once");
  assert.equal(loginCalls, 1, "the repeated sign-out did not end on the sign-in page");
  state.signingOut = false;
  state.sessionReady = true;
  state.push = null;
  root.children = [];
  app.overrideRender(() => {});
}

// 42. A retired enable's cleanup does not detach the endpoint a live panel is
//     still registering: the browser subscription stays while the reopened
//     panel's settings request is pending, and that panel then disables normally.
{
  state.login = false;
  state.signingOut = false;
  state.sessionReady = true;
  state.scope = "today";
  state.search = "";
  state.overview = baseOverview();
  state.tasks = [];
  state.open.clear();
  state.details = {};
  state.fetching = {};
  state.tokensEdit = false;
  state.newToken = null;
  state.sel = null;
  state.drawer = false;
  state.filterEdit = null;
  state.exportEdit = false;
  state.typing = false;
  state.notifyEdit = false;
  state.push = null;
  pending.length = 0;
  const root = document.getElementById("root");
  app.overrideRender(originalRender);
  const liveSub = { endpoint: "https://push.example/held", unsubscribed: 0,
    toJSON: () => ({ endpoint: "https://push.example/held" }),
    unsubscribe: async () => { liveSub.unsubscribed++; } };
  let subscribeCalls = 0, releaseSubscribe;
  const registration = { pushManager: {
    getSubscription: async () => liveSub,
    subscribe: () => { subscribeCalls++; return new Promise(resolve => { releaseSubscribe = resolve; }); },
  } };
  context.isSecureContext = true;
  context.PushManager = function PushManager() {};
  context.Notification.permission = "granted";
  context.Notification.requestPermission = async () => "granted";
  context.navigator.serviceWorker = {
    register: async () => {},
    ready: Promise.resolve(registration),
    getRegistration: async () => registration,
  };

  // Panel A enables; its browser subscribe stays open.
  state.notifyEdit = true;
  state.notifyEpoch = 120;
  state.push = { sub: null, settings: null };
  const firstForm = app.notifyForm();
  const firstEnable = walk(firstForm, el => el.tagName === "input" && el.attrs.type === "checkbox" && el.listeners.change ? el : null);
  assert.ok(firstEnable, "the first notifications switch was not built");
  const firstEnabling = firstEnable.listeners.change[0]({ target: { checked: true } });
  for (let i = 0; i < 6 && !pending.some(p => p.path === "/api/notifications/key"); i++) await flush();
  takePending("/api/notifications/key").resolve(reply(200, { key: "a2V5" }));
  for (let i = 0; i < 6 && !subscribeCalls; i++) await flush();
  assert.equal(subscribeCalls, 1, "the first enable did not dispatch the browser subscription");

  // The panel is reopened: the live opening reads the same endpoint and its
  // server settings request stays pending.
  const opening = app.openNotify();
  for (let i = 0; i < 8 && !pending.some(p => p.path === "/api/notifications/subscribe"); i++) await flush();
  const register = takePending("/api/notifications/subscribe");
  assert.equal(JSON.parse(register.options.body).endpoint, liveSub.endpoint,
    "the reopened panel registered another endpoint");
  assert.equal(state.push, null, "the reopened panel applied its state before the server answered");

  // The retired enable's browser call finishes while that request is pending.
  releaseSubscribe(liveSub);
  await firstEnabling;
  for (let i = 0; i < 8; i++) await flush();
  assert.equal(liveSub.unsubscribed, 0,
    "a retired enable detached the endpoint the live panel was registering");
  assert.equal(pending.filter(p => p.path === "/api/notifications/subscribe").length, 0,
    "the retired enable registered its subscription");

  // The live panel's own answer applies and its ordinary disable still works.
  register.resolve(reply(200, { settings: { leads: [15] } }));
  await opening;
  await flush();
  assert.equal(state.push && state.push.sub, liveSub, "the reopened panel did not apply its own subscription");
  assert.deepEqual(state.push && state.push.settings, { leads: [15] }, "the reopened panel did not apply its settings");
  const disableForm = app.notifyForm();
  const disable = walk(disableForm, el => el.tagName === "input" && el.attrs.type === "checkbox" && el.listeners.change ? el : null);
  assert.ok(disable, "the reopened notifications switch was not built");
  const disabling = disable.listeners.change[0]({ target: { checked: false } });
  for (let i = 0; i < 6 && !pending.some(p => p.path === "/api/notifications/unsubscribe"); i++) await flush();
  takePending("/api/notifications/unsubscribe").resolve(reply(200, {}));
  await disabling;
  await flush();
  assert.equal(liveSub.unsubscribed, 1, "the live panel could not detach its own endpoint once");

  context.Notification.permission = "default";
  context.Notification.requestPermission = async () => "denied";
  context.isSecureContext = false;
  delete context.PushManager;
  delete context.navigator.serviceWorker;
  state.notifyEdit = false;
  state.push = null;
  root.children = [];
  app.overrideRender(() => {});
}

// 43. The server unsubscribe settles before the browser subscription is
//     detached, even when the browser subscribe resolves while that response is
//     pending; the endpoint is dropped once and never registered.
{
  state.login = false;
  state.signingOut = false;
  state.sessionReady = true;
  state.scope = "today";
  state.search = "";
  state.overview = baseOverview();
  state.tasks = [];
  state.open.clear();
  state.details = {};
  state.fetching = {};
  state.tokensEdit = false;
  state.newToken = null;
  state.sel = null;
  state.drawer = false;
  state.filterEdit = null;
  state.exportEdit = false;
  state.typing = false;
  state.notifyEdit = false;
  state.push = null;
  pending.length = 0;
  const root = document.getElementById("root");
  app.overrideRender(originalRender);
  const liveSub = { endpoint: "https://push.example/ordered", unsubscribed: 0,
    toJSON: () => ({ endpoint: "https://push.example/ordered" }),
    unsubscribe: async () => { liveSub.unsubscribed++; } };
  let subscribeCalls = 0, releaseSubscribe;
  const registration = { pushManager: {
    getSubscription: async () => liveSub,
    subscribe: () => { subscribeCalls++; return new Promise(resolve => { releaseSubscribe = resolve; }); },
  } };
  context.isSecureContext = true;
  context.PushManager = function PushManager() {};
  context.Notification.permission = "granted";
  context.Notification.requestPermission = async () => "granted";
  context.navigator.serviceWorker = {
    register: async () => {},
    ready: Promise.resolve(registration),
    getRegistration: async () => registration,
  };

  // The panel enables, then disables while the browser subscribe is still open.
  state.notifyEdit = true;
  state.notifyEpoch = 130;
  state.push = { sub: liveSub, settings: { leads: [] } };
  const form = app.notifyForm();
  const enable = walk(form, el => el.tagName === "input" && el.attrs.type === "checkbox" && el.listeners.change ? el : null);
  assert.ok(enable, "the notifications switch was not built");
  const enabling = enable.listeners.change[0]({ target: { checked: true } });
  for (let i = 0; i < 6 && !pending.some(p => p.path === "/api/notifications/key"); i++) await flush();
  takePending("/api/notifications/key").resolve(reply(200, { key: "a2V5" }));
  for (let i = 0; i < 6 && !subscribeCalls; i++) await flush();
  assert.equal(subscribeCalls, 1, "the enable did not dispatch the browser subscription");
  const disabling = app.pushOff({ session: state.sessionEpoch, panel: state.notifyEpoch });
  for (let i = 0; i < 6 && !pending.some(p => p.path === "/api/notifications/unsubscribe"); i++) await flush();
  const server = takePending("/api/notifications/unsubscribe");
  assert.deepEqual(JSON.parse(server.options.body), { endpoint: liveSub.endpoint },
    "the disable named another subscription");

  // The browser subscribe resolves first: the browser must not be detached
  // until the server unsubscribe settled.
  releaseSubscribe(liveSub);
  for (let i = 0; i < 8; i++) await flush();
  assert.equal(liveSub.unsubscribed, 0,
    "the browser subscription was detached before the server unsubscribe settled");
  assert.equal(pending.filter(p => p.path === "/api/notifications/subscribe").length, 0,
    "the retired enable registered the subscription its push-off is dropping");

  server.resolve(reply(200, {}));
  await disabling;
  await enabling;
  for (let i = 0; i < 6; i++) await flush();
  assert.equal(liveSub.unsubscribed, 1, "the endpoint was not detached exactly once");
  assert.equal(state.push && state.push.sub, null, "the disable did not clear the push state");

  context.Notification.permission = "default";
  context.Notification.requestPermission = async () => "denied";
  context.isSecureContext = false;
  delete context.PushManager;
  delete context.navigator.serviceWorker;
  state.notifyEdit = false;
  state.push = null;
  root.children = [];
  app.overrideRender(() => {});
}

// 44. A disable whose browser read fails still removes the endpoint the panel
//     already owns: the server unsubscribe names it and settles before the
//     browser subscription is detached; the panel ends up off.
{
  state.login = false;
  state.signingOut = false;
  state.sessionReady = true;
  state.scope = "today";
  state.search = "";
  state.overview = baseOverview();
  state.tasks = [];
  state.open.clear();
  state.details = {};
  state.fetching = {};
  state.tokensEdit = false;
  state.newToken = null;
  state.sel = null;
  state.drawer = false;
  state.filterEdit = null;
  state.exportEdit = false;
  state.typing = false;
  state.notifyEdit = false;
  state.push = null;
  pending.length = 0;
  const root = document.getElementById("root");
  app.overrideRender(originalRender);
  const pushSub = { endpoint: "https://push.example/failed-read", unsubscribed: 0,
    toJSON: () => ({ endpoint: "https://push.example/failed-read" }),
    unsubscribe: async () => { pushSub.unsubscribed++; } };
  let reads = 0;
  const registration = { pushManager: {
    getSubscription: async () => { reads++; if (reads === 1) return pushSub; throw new Error("read failed"); },
  } };
  context.isSecureContext = true;
  context.PushManager = function PushManager() {};
  context.Notification.permission = "granted";
  context.Notification.requestPermission = async () => "granted";
  context.navigator.serviceWorker = {
    register: async () => {},
    ready: Promise.resolve(registration),
    getRegistration: async () => registration,
  };

  // The panel opens on the enabled subscription; its read holds the endpoint.
  const opening = app.openNotify();
  for (let i = 0; i < 8 && !pending.some(p => p.path === "/api/notifications/subscribe"); i++) await flush();
  takePending("/api/notifications/subscribe").resolve(reply(200, { settings: { leads: [] } }));
  await opening;
  await flush();
  assert.equal(state.push && state.push.sub, pushSub, "the panel did not show its subscription");

  // The read of the disable fails; the endpoint the page owns is still known.
  const disabling = app.pushOff({ session: state.sessionEpoch, panel: state.notifyEpoch });
  for (let i = 0; i < 8 && !pending.some(p => p.path === "/api/notifications/unsubscribe"); i++) await flush();
  assert.equal(pending.filter(p => p.path === "/api/notifications/unsubscribe").length, 1,
    "a failed browser read left the server registration behind");
  const server = takePending("/api/notifications/unsubscribe");
  assert.deepEqual(JSON.parse(server.options.body), { endpoint: pushSub.endpoint },
    "the unsubscribe named another subscription");
  assert.equal(pushSub.unsubscribed, 0, "the browser was detached before the server unsubscribe settled");
  server.resolve(reply(200, {}));
  await disabling;
  await flush();
  assert.equal(pushSub.unsubscribed, 1, "the owned endpoint was not detached exactly once");
  assert.equal(state.push && state.push.sub, null, "the disable did not clear the panel view");

  context.Notification.permission = "default";
  context.Notification.requestPermission = async () => "denied";
  context.isSecureContext = false;
  delete context.PushManager;
  delete context.navigator.serviceWorker;
  state.notifyEdit = false;
  state.push = null;
  root.children = [];
  app.overrideRender(() => {});
}

// 45. An enable that begins while a browser cleanup is still in flight waits
//     for it, rechecks its opening and then starts fresh tracked work: the
//     dispatched subscription the cleanup tracks is dropped, and the enable's
//     own browser call is registered and shown, not mistaken for the old one.
{
  state.login = false;
  state.signingOut = false;
  state.sessionReady = true;
  state.scope = "today";
  state.search = "";
  state.overview = baseOverview();
  state.tasks = [];
  state.open.clear();
  state.details = {};
  state.fetching = {};
  state.tokensEdit = false;
  state.newToken = null;
  state.sel = null;
  state.drawer = false;
  state.filterEdit = null;
  state.exportEdit = false;
  state.typing = false;
  state.notifyEdit = false;
  state.push = null;
  pending.length = 0;
  const root = document.getElementById("root");
  app.overrideRender(originalRender);
  const oldSub = { endpoint: "https://push.example/visible-old", unsubscribed: 0,
    toJSON: () => ({ endpoint: "https://push.example/visible-old" }),
    unsubscribe: async () => { oldSub.unsubscribed++; } };
  const firstSub = { endpoint: "https://push.example/tracked-first", unsubscribed: 0,
    toJSON: () => ({ endpoint: "https://push.example/tracked-first" }),
    unsubscribe: async () => { firstSub.unsubscribed++; } };
  const secondSub = { endpoint: "https://push.example/tracked-second", unsubscribed: 0,
    toJSON: () => ({ endpoint: "https://push.example/tracked-second" }),
    unsubscribe: async () => { secondSub.unsubscribed++; } };
  let subscribeCalls = 0, releaseFirst, releaseSecond;
  const registration = { pushManager: {
    getSubscription: async () => oldSub,
    subscribe: () => {
      subscribeCalls++;
      return new Promise(resolve => { if (subscribeCalls === 1) releaseFirst = resolve; else releaseSecond = resolve; });
    },
  } };
  context.isSecureContext = true;
  context.PushManager = function PushManager() {};
  context.Notification.permission = "granted";
  context.Notification.requestPermission = async () => "granted";
  context.navigator.serviceWorker = {
    register: async () => {},
    ready: Promise.resolve(registration),
    getRegistration: async () => registration,
  };

  state.notifyEdit = true;
  state.notifyEpoch = 150;
  state.push = { sub: null, settings: null };
  const form = app.notifyForm();
  const toggle = walk(form, el => el.tagName === "input" && el.attrs.type === "checkbox" && el.listeners.change ? el : null);
  assert.ok(toggle, "the notifications switch was not built");

  // The first enable dispatches its browser call; the disable then starts a
  // cleanup that still has to drop that dispatched call.
  const enabling = toggle.listeners.change[0]({ target: { checked: true } });
  for (let i = 0; i < 6 && !pending.some(p => p.path === "/api/notifications/key"); i++) await flush();
  takePending("/api/notifications/key").resolve(reply(200, { key: "a2V5" }));
  for (let i = 0; i < 6 && !subscribeCalls; i++) await flush();
  assert.equal(subscribeCalls, 1, "the first enable did not dispatch a browser subscription");
  const disabling = app.pushOff({ session: state.sessionEpoch, panel: state.notifyEpoch });
  for (let i = 0; i < 6 && !pending.some(p => p.path === "/api/notifications/unsubscribe"); i++) await flush();
  const server = takePending("/api/notifications/unsubscribe");

  // The second enable begins while that cleanup is still in flight.
  const again = toggle.listeners.change[0]({ target: { checked: true } });
  for (let i = 0; i < 6 && !pending.some(p => p.path === "/api/notifications/key"); i++) await flush();
  takePending("/api/notifications/key").resolve(reply(200, { key: "a2V5" }));
  for (let i = 0; i < 8; i++) await flush();
  assert.equal(subscribeCalls, 1,
    "an enable dispatched a second browser subscription while the cleanup was still in flight");

  // The cleanup still owns the dispatched subscription: it waits for it and
  // drops it once, together with the endpoint it observed.
  server.resolve(reply(200, {}));
  for (let i = 0; i < 8; i++) await flush();
  assert.equal(firstSub.unsubscribed, 0, "the cleanup detached before the dispatched browser call settled");
  releaseFirst(firstSub);
  for (let i = 0; i < 8; i++) await flush();
  assert.equal(firstSub.unsubscribed, 1, "the dispatched subscription the cleanup tracked was not dropped");
  assert.equal(oldSub.unsubscribed, 1, "the observed endpoint was not dropped");
  assert.equal(subscribeCalls, 2, "the enable did not start fresh work after the cleanup settled");

  // The fresh work is its own: its browser call is registered and shown.
  releaseSecond(secondSub);
  for (let i = 0; i < 8 && !pending.some(p => p.path === "/api/notifications/subscribe"); i++) await flush();
  const register = takePending("/api/notifications/subscribe");
  assert.equal(JSON.parse(register.options.body).endpoint, secondSub.endpoint,
    "the enable registered the subscription of the cleanup");
  register.resolve(reply(200, { settings: { leads: [15] } }));
  await again;
  await enabling;
  await disabling;
  await flush();
  assert.equal(firstSub.unsubscribed, 1, "the cleanup detached its subscription more than once");
  assert.equal(state.push && state.push.sub, secondSub, "the enable did not show its own subscription");

  context.Notification.permission = "default";
  context.Notification.requestPermission = async () => "denied";
  context.isSecureContext = false;
  delete context.PushManager;
  delete context.navigator.serviceWorker;
  state.notifyEdit = false;
  state.push = null;
  root.children = [];
  app.overrideRender(() => {});
}

// 46. A reply that began before a later successful disable of the same opening
//     does not revive the panel: the enable's server answer and a settings read
//     that was already pending both leave the cleared view in place.
{
  state.login = false;
  state.signingOut = false;
  state.sessionReady = true;
  state.scope = "today";
  state.search = "";
  state.overview = baseOverview();
  state.tasks = [];
  state.open.clear();
  state.details = {};
  state.fetching = {};
  state.tokensEdit = false;
  state.newToken = null;
  state.sel = null;
  state.drawer = false;
  state.filterEdit = null;
  state.exportEdit = false;
  state.typing = false;
  state.notifyEdit = false;
  state.push = null;
  pending.length = 0;
  const root = document.getElementById("root");
  app.overrideRender(originalRender);
  const enableSub = { endpoint: "https://push.example/revive-enable", unsubscribed: 0,
    toJSON: () => ({ endpoint: "https://push.example/revive-enable" }),
    unsubscribe: async () => { enableSub.unsubscribed++; } };
  const readSub = { endpoint: "https://push.example/revive-read", unsubscribed: 0,
    toJSON: () => ({ endpoint: "https://push.example/revive-read" }),
    unsubscribe: async () => { readSub.unsubscribed++; } };
  let visible = enableSub;
  const registration = { pushManager: {
    getSubscription: async () => visible,
    subscribe: async () => enableSub,
  } };
  context.isSecureContext = true;
  context.PushManager = function PushManager() {};
  context.Notification.permission = "granted";
  context.Notification.requestPermission = async () => "granted";
  context.navigator.serviceWorker = {
    register: async () => {},
    ready: Promise.resolve(registration),
    getRegistration: async () => registration,
  };

  // An enable registers its subscription on the server while the panel is off.
  state.notifyEdit = true;
  state.notifyEpoch = 160;
  state.push = { sub: null, settings: null };
  let form = app.notifyForm();
  let toggle = walk(form, el => el.tagName === "input" && el.attrs.type === "checkbox" && el.listeners.change ? el : null);
  assert.ok(toggle, "the notifications switch was not built");
  const enabling = toggle.listeners.change[0]({ target: { checked: true } });
  for (let i = 0; i < 6 && !pending.some(p => p.path === "/api/notifications/key"); i++) await flush();
  takePending("/api/notifications/key").resolve(reply(200, { key: "a2V5" }));
  for (let i = 0; i < 8 && !pending.some(p => p.path === "/api/notifications/subscribe"); i++) await flush();
  const enableRegister = takePending("/api/notifications/subscribe");
  assert.equal(JSON.parse(enableRegister.options.body).endpoint, enableSub.endpoint,
    "the enable registered another subscription");

  // The panel disables and succeeds while that registration is still pending.
  const disabling = app.pushOff({ session: state.sessionEpoch, panel: state.notifyEpoch });
  for (let i = 0; i < 6 && !pending.some(p => p.path === "/api/notifications/unsubscribe"); i++) await flush();
  takePending("/api/notifications/unsubscribe").resolve(reply(200, {}));
  await disabling;
  await flush();
  assert.equal(enableSub.unsubscribed, 1, "the disable did not detach the endpoint");
  assert.equal(state.push && state.push.sub, null, "the disable did not clear the panel view");

  // The enable's server answer arrives last and must not turn the panel on.
  enableRegister.resolve(reply(200, { settings: { leads: [5] } }));
  await enabling;
  await flush();
  assert.equal(state.push && state.push.sub, null, "a late enable reply revived a later disable");
  assert.equal(state.push && state.push.settings, null, "a late enable reply restored settings of a later disable");

  // A read of an enabled view stays pending through a disable and answers last.
  visible = readSub;
  state.push = { sub: readSub, settings: { leads: [] } };
  const opening = app.openNotify();
  for (let i = 0; i < 8 && !pending.some(p => p.path === "/api/notifications/subscribe"); i++) await flush();
  const readRegister = takePending("/api/notifications/subscribe");
  assert.equal(JSON.parse(readRegister.options.body).endpoint, readSub.endpoint,
    "the reopened panel read another subscription");
  const readDisabling = app.pushOff({ session: state.sessionEpoch, panel: state.notifyEpoch });
  for (let i = 0; i < 6 && !pending.some(p => p.path === "/api/notifications/unsubscribe"); i++) await flush();
  takePending("/api/notifications/unsubscribe").resolve(reply(200, {}));
  await readDisabling;
  await flush();
  readRegister.resolve(reply(200, { settings: { leads: [30] } }));
  await opening;
  await flush();
  assert.equal(readSub.unsubscribed, 1, "the read's endpoint was not detached");
  assert.equal(state.push && state.push.sub, null, "a late read reply revived a later disable");

  context.Notification.permission = "default";
  context.Notification.requestPermission = async () => "denied";
  context.isSecureContext = false;
  delete context.PushManager;
  delete context.navigator.serviceWorker;
  state.notifyEdit = false;
  state.push = null;
  root.children = [];
  app.overrideRender(() => {});
}

// 47. A disable that joins a cleanup another push-off already started applies
//     its own still-current view: the endpoint is detached once and the live
//     panel no longer shows it.
{
  state.login = false;
  state.signingOut = false;
  state.sessionReady = true;
  state.scope = "today";
  state.search = "";
  state.overview = baseOverview();
  state.tasks = [];
  state.open.clear();
  state.details = {};
  state.fetching = {};
  state.tokensEdit = false;
  state.newToken = null;
  state.sel = null;
  state.drawer = false;
  state.filterEdit = null;
  state.exportEdit = false;
  state.typing = false;
  state.notifyEdit = false;
  state.push = null;
  pending.length = 0;
  const root = document.getElementById("root");
  app.overrideRender(originalRender);
  const pushSub = { endpoint: "https://push.example/joined", unsubscribed: 0,
    toJSON: () => ({ endpoint: "https://push.example/joined" }),
    unsubscribe: async () => { pushSub.unsubscribed++; } };
  const registration = { pushManager: {
    getSubscription: async () => pushSub,
    subscribe: async () => pushSub,
  } };
  context.isSecureContext = true;
  context.PushManager = function PushManager() {};
  context.Notification.permission = "granted";
  context.Notification.requestPermission = async () => "granted";
  context.navigator.serviceWorker = {
    register: async () => {},
    ready: Promise.resolve(registration),
    getRegistration: async () => registration,
  };

  // An opening starts its disable; its server unsubscribe stays pending.
  state.notifyEdit = true;
  state.notifyEpoch = 170;
  state.push = { sub: pushSub, settings: { leads: [] } };
  const first = app.pushOff({ session: state.sessionEpoch, panel: state.notifyEpoch });
  for (let i = 0; i < 6 && !pending.some(p => p.path === "/api/notifications/unsubscribe"); i++) await flush();
  const server = takePending("/api/notifications/unsubscribe");

  // That opening closes; the next one reads and shows the same endpoint.
  state.notifyEpoch++;
  state.notifyEdit = false;
  state.push = null;
  const opening = app.openNotify();
  for (let i = 0; i < 8 && !pending.some(p => p.path === "/api/notifications/subscribe"); i++) await flush();
  takePending("/api/notifications/subscribe").resolve(reply(200, { settings: { leads: [] } }));
  await opening;
  await flush();
  assert.equal(state.push && state.push.sub, pushSub, "the reopened panel did not show its subscription");

  // Its disable joins the cleanup that is still in flight.
  const second = app.pushOff({ session: state.sessionEpoch, panel: state.notifyEpoch });
  for (let i = 0; i < 8; i++) await flush();
  assert.equal(pushSub.unsubscribed, 0, "the join detached before the in-flight cleanup settled");
  assert.equal(pending.filter(p => p.path === "/api/notifications/unsubscribe").length, 0,
    "the joining disable sent a second server unsubscribe");

  server.resolve(reply(200, {}));
  await first;
  await second;
  for (let i = 0; i < 8; i++) await flush();
  assert.equal(pushSub.unsubscribed, 1, "the joined endpoint was not detached exactly once");
  assert.equal(state.push && state.push.sub, null,
    "a disable that joined the cleanup left the panel showing the endpoint it removed");

  context.Notification.permission = "default";
  context.Notification.requestPermission = async () => "denied";
  context.isSecureContext = false;
  delete context.PushManager;
  delete context.navigator.serviceWorker;
  state.notifyEdit = false;
  state.push = null;
  root.children = [];
  app.overrideRender(() => {});
}

// 48. A panel disable that is still waiting for its registration or its
//     subscription lookup does not remove what a newer enable of the same
//     opening registered: no server unsubscribe, no browser detach, and the
//     panel keeps showing the newer subscription.
{
  state.login = false;
  state.signingOut = false;
  state.sessionReady = true;
  state.scope = "today";
  state.search = "";
  state.overview = baseOverview();
  state.tasks = [];
  state.open.clear();
  state.details = {};
  state.fetching = {};
  state.tokensEdit = false;
  state.newToken = null;
  state.sel = null;
  state.drawer = false;
  state.filterEdit = null;
  state.exportEdit = false;
  state.typing = false;
  state.notifyEdit = false;
  state.push = null;
  pending.length = 0;
  const root = document.getElementById("root");
  app.overrideRender(originalRender);
  const firstSub = { endpoint: "https://push.example/older-turn", unsubscribed: 0,
    toJSON: () => ({ endpoint: "https://push.example/older-turn" }),
    unsubscribe: async () => { firstSub.unsubscribed++; } };
  const secondSub = { endpoint: "https://push.example/newer-turn", unsubscribed: 0,
    toJSON: () => ({ endpoint: "https://push.example/newer-turn" }),
    unsubscribe: async () => { secondSub.unsubscribed++; } };
  let visible = firstSub;
  let regGate = null, releaseReg = null, readGate = null, releaseRead = null;
  const registration = { pushManager: {
    getSubscription: async () => (readGate ? await readGate : visible),
    subscribe: async () => visible,
  } };
  context.isSecureContext = true;
  context.PushManager = function PushManager() {};
  context.Notification.permission = "granted";
  context.Notification.requestPermission = async () => "granted";
  context.navigator.serviceWorker = {
    register: async () => {},
    ready: Promise.resolve(registration),
    getRegistration: async () => (regGate ? await regGate : registration),
  };

  // The panel shows a subscription; its disable waits for the registration read.
  state.notifyEdit = true;
  state.notifyEpoch = 180;
  state.push = { sub: firstSub, settings: { leads: [] } };
  const form = app.notifyForm();
  const toggle = walk(form, el => el.tagName === "input" && el.attrs.type === "checkbox" && el.listeners.change ? el : null);
  assert.ok(toggle, "the notifications switch was not built");
  regGate = new Promise(resolve => { releaseReg = resolve; });
  const disabling = app.pushOff({ session: state.sessionEpoch, panel: state.notifyEpoch });
  for (let i = 0; i < 6; i++) await flush();

  // The same opening enables again while that lookup is still pending.
  const enabling = toggle.listeners.change[0]({ target: { checked: true } });
  for (let i = 0; i < 6 && !pending.some(p => p.path === "/api/notifications/key"); i++) await flush();
  takePending("/api/notifications/key").resolve(reply(200, { key: "a2V5" }));
  for (let i = 0; i < 8 && !pending.some(p => p.path === "/api/notifications/subscribe"); i++) await flush();
  const register = takePending("/api/notifications/subscribe");
  assert.equal(JSON.parse(register.options.body).endpoint, firstSub.endpoint,
    "the newer enable registered another subscription");
  register.resolve(reply(200, { settings: { leads: [5] } }));
  await enabling;
  await flush();
  assert.equal(state.push && state.push.sub, firstSub, "the newer enable did not take the view");

  // The older disable's lookup now answers with the endpoint the enable owns.
  releaseReg(registration);
  for (let i = 0; i < 10; i++) await flush();
  assert.equal(pending.filter(p => p.path === "/api/notifications/unsubscribe").length, 0,
    "an older disable sent a server unsubscribe for a newer enable's endpoint");
  assert.equal(firstSub.unsubscribed, 0,
    "an older disable detached the subscription a newer enable registered");
  assert.equal(state.push && state.push.sub, firstSub, "an older disable cleared the newer view");
  await disabling;
  await flush();
  assert.equal(pending.filter(p => p.path === "/api/notifications/unsubscribe").length, 0,
    "the older disable sent its server unsubscribe once the lookup settled");

  // A second disable waits for the subscription read instead.
  visible = secondSub;
  state.push = { sub: secondSub, settings: { leads: [] } };
  readGate = new Promise(resolve => { releaseRead = resolve; });
  const disabling2 = app.pushOff({ session: state.sessionEpoch, panel: state.notifyEpoch });
  for (let i = 0; i < 8; i++) await flush();
  const enabling2 = toggle.listeners.change[0]({ target: { checked: true } });
  for (let i = 0; i < 6 && !pending.some(p => p.path === "/api/notifications/key"); i++) await flush();
  takePending("/api/notifications/key").resolve(reply(200, { key: "a2V5" }));
  for (let i = 0; i < 8 && !pending.some(p => p.path === "/api/notifications/subscribe"); i++) await flush();
  const register2 = takePending("/api/notifications/subscribe");
  assert.equal(JSON.parse(register2.options.body).endpoint, secondSub.endpoint,
    "the second enable registered another subscription");
  register2.resolve(reply(200, { settings: { leads: [15] } }));
  await enabling2;
  await flush();
  assert.equal(state.push && state.push.sub, secondSub, "the second enable did not take the view");
  releaseRead(secondSub);
  for (let i = 0; i < 10; i++) await flush();
  assert.equal(pending.filter(p => p.path === "/api/notifications/unsubscribe").length, 0,
    "a disable whose subscription read was pending unsubscribed the newer endpoint");
  assert.equal(secondSub.unsubscribed, 0,
    "a disable whose subscription read was pending detached the newer subscription");
  assert.equal(state.push && state.push.sub, secondSub, "the pending read cleared the newer view");
  await disabling2;
  await flush();

  // A disable of the current turn still removes that endpoint once.
  readGate = null;
  const disabling3 = app.pushOff({ session: state.sessionEpoch, panel: state.notifyEpoch });
  for (let i = 0; i < 8 && !pending.some(p => p.path === "/api/notifications/unsubscribe"); i++) await flush();
  const server = takePending("/api/notifications/unsubscribe");
  assert.equal(JSON.parse(server.options.body).endpoint, secondSub.endpoint,
    "the ordinary disable named another subscription");
  assert.equal(secondSub.unsubscribed, 0, "the ordinary disable detached before the server answer");
  server.resolve(reply(200, {}));
  await disabling3;
  for (let i = 0; i < 8; i++) await flush();
  assert.equal(secondSub.unsubscribed, 1, "the ordinary disable did not detach the endpoint exactly once");
  assert.equal(state.push && state.push.sub, null, "the ordinary disable did not clear the panel view");

  context.Notification.permission = "default";
  context.Notification.requestPermission = async () => "denied";
  context.isSecureContext = false;
  delete context.PushManager;
  delete context.navigator.serviceWorker;
  state.notifyEdit = false;
  state.push = null;
  root.children = [];
  app.overrideRender(() => {});
}

// 49. A disable whose registration lookup is rejected still removes the
//     endpoint the panel already owns, and the browser subscription is
//     detached only after that server unsubscribe settled.
{
  state.login = false;
  state.signingOut = false;
  state.sessionReady = true;
  state.scope = "today";
  state.search = "";
  state.overview = baseOverview();
  state.tasks = [];
  state.open.clear();
  state.details = {};
  state.fetching = {};
  state.tokensEdit = false;
  state.newToken = null;
  state.sel = null;
  state.drawer = false;
  state.filterEdit = null;
  state.exportEdit = false;
  state.typing = false;
  state.notifyEdit = false;
  state.push = null;
  pending.length = 0;
  const root = document.getElementById("root");
  app.overrideRender(originalRender);
  const ownedSub = { endpoint: "https://push.example/rejected-lookup", unsubscribed: 0,
    toJSON: () => ({ endpoint: "https://push.example/rejected-lookup" }),
    unsubscribe: async () => { ownedSub.unsubscribed++; } };
  let reads = 0;
  context.isSecureContext = true;
  context.PushManager = function PushManager() {};
  context.Notification.permission = "granted";
  context.Notification.requestPermission = async () => "granted";
  context.navigator.serviceWorker = {
    register: async () => {},
    ready: Promise.resolve({ pushManager: { getSubscription: async () => ownedSub, subscribe: async () => ownedSub } }),
    getRegistration: async () => { reads++; throw new Error("registration lookup failed"); },
  };

  // The panel owns the endpoint; the registration read of its disable fails.
  state.notifyEdit = true;
  state.notifyEpoch = 190;
  state.push = { sub: ownedSub, settings: { leads: [] } };
  const failed = app.pushOff({ session: state.sessionEpoch, panel: state.notifyEpoch }).catch(e => e);
  for (let i = 0; i < 8 && !pending.some(p => p.path === "/api/notifications/unsubscribe"); i++) await flush();
  assert.equal(reads, 1, "the disable did not read the registration");
  assert.equal(pending.filter(p => p.path === "/api/notifications/unsubscribe").length, 1,
    "a rejected registration lookup left the server registration behind");
  const server = takePending("/api/notifications/unsubscribe");
  assert.deepEqual(JSON.parse(server.options.body), { endpoint: ownedSub.endpoint },
    "the unsubscribe did not name the endpoint the panel owns");
  assert.equal(ownedSub.unsubscribed, 0, "the browser was detached before the server answer settled");
  server.resolve(reply(200, {}));
  const result = await failed;
  await flush();
  assert.equal(result, undefined, "the rejected lookup was reported as a failure of the push-off");
  assert.equal(ownedSub.unsubscribed, 1, "the owned endpoint was not detached exactly once");
  assert.equal(state.push && state.push.sub, null, "the disable did not clear the panel view");

  context.Notification.permission = "default";
  context.Notification.requestPermission = async () => "denied";
  context.isSecureContext = false;
  delete context.PushManager;
  delete context.navigator.serviceWorker;
  state.notifyEdit = false;
  state.push = null;
  root.children = [];
  app.overrideRender(() => {});
}

// 50. A list created by a retired session does not move the new session, close
//     its unrelated dialog or load the newer view; the new session's own list
//     still opens and loads.
{
  state.login = false;
  state.signingOut = false;
  state.sessionReady = true;
  state.scope = "today";
  state.search = "";
  state.overview = baseOverview();
  state.tasks = [];
  state.open = new Set();
  state.details = {};
  state.fetching = {};
  state.tokensEdit = false;
  state.tokens = null;
  state.newToken = null;
  state.filterEdit = null;
  state.notifyEdit = false;
  state.exportEdit = false;
  state.sel = null;
  state.drawer = false;
  state.typing = false;
  pending.length = 0;
  const root = document.getElementById("root");
  app.overrideRender(originalRender);
  app.render();

  const newList = walk(root, el => el.tagName === "button" && el.children.includes("+ New list") ? el : null);
  assert.ok(newList && newList.listeners.click, "the New list control was not built");
  context.prompt = () => "Retired list";
  newList.listeners.click[0]();
  const stale = takePending("/api/call");
  assert.equal(JSON.parse(stale.options.body).op, "createList", "the New list control sent another operation");

  app.beginSession();                 // the page that sent it is retired
  state.sessionReady = true;          // the new session has its own fresh view
  state.scope = "inbox";
  state.tokensEdit = true;            // and an unrelated dialog of its own
  state.tokens = [];
  const tokenEpoch = state.tokenEpoch;
  stale.resolve(reply(200, { id: "old-list" }));
  await flush();
  await flush();
  assert.equal(state.scope, "inbox", "a retired list reply moved the new session");
  assert.equal(state.tokensEdit, true, "a retired list reply closed the new session's dialog");
  assert.equal(state.tokenEpoch, tokenEpoch, "a retired list reply advanced the dialog generation");
  assert.equal(pending.filter(p => p.path === "/api/overview").length, 0,
    "a retired list reply loaded the newer view");

  // The same control in the current session still navigates and loads.
  state.tokensEdit = false;
  app.render();
  const currentList = walk(root, el => el.tagName === "button" && el.children.includes("+ New list") ? el : null);
  context.prompt = () => "Current list";
  currentList.listeners.click[0]();
  takePending("/api/call").resolve(reply(200, { id: "new-list" }));
  await flush();
  await flush();
  assert.equal(state.scope, "list:new-list", "a current-session list did not open");
  const overview = takePending("/api/overview");
  const tasks = takePending("/api/tasks?scope=list%3Anew-list");
  overview.resolve(reply(200, baseOverview()));
  tasks.resolve(reply(200, []));
  await flush();
  pending.length = 0;
  context.prompt = () => null;
  app.overrideRender(() => {});
}

// 51. A filter created by a retired session neither changes the new session's
//     view nor closes its form or dialog; the current session still saves a
//     new filter and leaves the form.
{
  state.login = false;
  state.signingOut = false;
  state.sessionReady = true;
  state.scope = "today";
  state.search = "";
  state.overview = baseOverview();
  state.tasks = [];
  state.open = new Set();
  state.details = {};
  state.fetching = {};
  state.tokensEdit = false;
  state.tokens = null;
  state.newToken = null;
  state.notifyEdit = false;
  state.exportEdit = false;
  state.sel = null;
  state.drawer = false;
  state.typing = false;
  pending.length = 0;
  const root = document.getElementById("root");
  app.overrideRender(originalRender);
  app.openPanel({ filterEdit: {} });
  app.render();

  const findSave = () => walk(root, el => el.tagName === "button" && el.children.includes("Save") ? el : null);
  const findName = () => walk(root, el => el.tagName === "input" && el.attrs.placeholder === "Title" ? el : null);
  findName().value = "Retired filter";
  const staleSave = findSave();
  assert.ok(staleSave && staleSave.listeners.click, "the filter Save control was not built");
  const saving = staleSave.listeners.click[0]();
  const stale = takePending("/api/call");
  assert.equal(JSON.parse(stale.options.body).op, "createFilter", "the Save control sent another operation");

  app.beginSession();
  state.sessionReady = true;
  state.scope = "inbox";
  const newForm = { id: "new-session-form", name: "New session filter", spec: {} };
  state.filterEdit = newForm;         // the new session's own filter form
  state.tokensEdit = true;            // and an unrelated dialog of its own
  state.tokens = [];
  const tokenEpoch = state.tokenEpoch;
  stale.resolve(reply(200, { id: "old-filter" }));
  await saving;
  await flush();
  assert.equal(state.scope, "inbox", "a retired filter reply moved the new session");
  assert.equal(state.filterEdit, newForm, "a retired filter reply closed or reset the new form");
  assert.equal(state.tokensEdit, true, "a retired filter reply closed the new session's dialog");
  assert.equal(state.tokenEpoch, tokenEpoch, "a retired filter reply advanced the dialog generation");
  assert.equal(pending.filter(p => p.path === "/api/overview").length, 0,
    "a retired filter reply loaded the newer view");

  // The current session's own save still changes the view and closes the form.
  state.tokensEdit = false;
  state.filterEdit = {};
  app.render();
  findName().value = "Current filter";
  const current = findSave().listeners.click[0]();
  takePending("/api/call").resolve(reply(200, { id: "new-filter" }));
  await current;
  await flush();
  assert.equal(state.scope, "filter:new-filter", "a current-session filter did not open");
  assert.equal(state.filterEdit, null, "a current-session save left the form open");
  const overview = takePending("/api/overview");
  const tasks = takePending("/api/tasks?scope=filter%3Anew-filter");
  overview.resolve(reply(200, baseOverview()));
  tasks.resolve(reply(200, []));
  await flush();
  pending.length = 0;
  app.overrideRender(() => {});
}

// 52. An edited filter whose reply belongs to a retired session does not close
//     the new session's form or load its view; a current-session edit still
//     closes the form.
{
  state.login = false;
  state.signingOut = false;
  state.sessionReady = true;
  state.scope = "today";
  state.search = "";
  state.overview = baseOverview();
  state.tasks = [];
  state.open = new Set();
  state.details = {};
  state.fetching = {};
  state.tokensEdit = false;
  state.tokens = null;
  state.newToken = null;
  state.notifyEdit = false;
  state.exportEdit = false;
  state.sel = null;
  state.drawer = false;
  state.typing = false;
  state.filterEdit = { id: "f-old", name: "Old filter", spec: {} };
  pending.length = 0;
  const root = document.getElementById("root");
  app.overrideRender(originalRender);
  app.render();

  const findSave = () => walk(root, el => el.tagName === "button" && el.children.includes("Save") ? el : null);
  const editing = findSave().listeners.click[0]();
  const stale = takePending("/api/call");
  assert.equal(JSON.parse(stale.options.body).op, "updateFilter", "the Save control sent another operation");

  app.beginSession();
  state.sessionReady = true;
  state.scope = "inbox";
  const newForm = { id: "f-new", name: "New form", spec: {} };
  state.filterEdit = newForm;
  stale.resolve(reply(200, {}));
  await editing;
  await flush();
  assert.equal(state.filterEdit, newForm, "a retired edit reply closed or reset the new form");
  assert.equal(state.scope, "inbox", "a retired edit reply moved the new session");
  assert.equal(pending.filter(p => p.path === "/api/overview").length, 0,
    "a retired edit reply loaded the newer view");

  // The current session's edit still closes its form.
  state.filterEdit = { id: "f-new", name: "New form", spec: {} };
  app.render();
  const current = findSave().listeners.click[0]();
  takePending("/api/call").resolve(reply(200, {}));
  await current;
  await flush();
  assert.equal(state.filterEdit, null, "a current-session edit left the form open");
  const overview = takePending("/api/overview");
  overview.resolve(reply(200, baseOverview()));
  const tasks = takePending("/api/tasks?scope=inbox");
  tasks.resolve(reply(200, []));
  await flush();
  pending.length = 0;
  app.overrideRender(() => {});
}

// 53. A filter deleted by a retired session does not move the new session or
//     close its form; the current session's delete still opens the Inbox.
{
  state.login = false;
  state.signingOut = false;
  state.sessionReady = true;
  state.scope = "filter:f-old";
  state.search = "";
  state.overview = baseOverview();
  state.tasks = [];
  state.open = new Set();
  state.details = {};
  state.fetching = {};
  state.tokensEdit = false;
  state.tokens = null;
  state.newToken = null;
  state.notifyEdit = false;
  state.exportEdit = false;
  state.sel = null;
  state.drawer = false;
  state.typing = false;
  state.filterEdit = { id: "f-old", name: "Old filter", spec: {} };
  pending.length = 0;
  const root = document.getElementById("root");
  app.overrideRender(originalRender);
  app.render();

  const findDelete = () => walk(root, el => el.tagName === "button" && el.children.includes("Delete filter") ? el : null);
  const removing = findDelete().listeners.click[0]();
  const stale = takePending("/api/call");
  assert.equal(JSON.parse(stale.options.body).op, "deleteFilter", "the Delete control sent another operation");

  app.beginSession();
  state.sessionReady = true;
  state.scope = "today";
  const newForm = { id: "f-new", name: "New form", spec: {} };
  state.filterEdit = newForm;
  stale.resolve(reply(200, {}));
  await removing;
  await flush();
  assert.equal(state.scope, "today", "a retired delete reply moved the new session");
  assert.equal(state.filterEdit, newForm, "a retired delete reply closed or reset the new form");
  assert.equal(pending.filter(p => p.path === "/api/overview").length, 0,
    "a retired delete reply loaded the newer view");

  // The current session's delete still navigates to the Inbox and closes the form.
  state.filterEdit = { id: "f-new", name: "New form", spec: {} };
  app.render();
  const current = findDelete().listeners.click[0]();
  takePending("/api/call").resolve(reply(200, {}));
  await current;
  await flush();
  assert.equal(state.scope, "inbox", "a current-session delete did not open the Inbox");
  assert.equal(state.filterEdit, null, "a current-session delete left the form open");
  const overview = takePending("/api/overview");
  const tasks = takePending("/api/tasks?scope=inbox");
  overview.resolve(reply(200, baseOverview()));
  tasks.resolve(reply(200, []));
  await flush();
  pending.length = 0;
  app.overrideRender(() => {});
}

const sidebarButton = text => walk(document.getElementById("root"),
  el => el.tagName === "button" && el.children.includes(text) ? el : null);
function openImport(button) {
  openedFilePicker = null;
  button.listeners.click[0]({ currentTarget: button });
  return openedFilePicker;
}
function selectImportFile(input, file = { name: "fixture.json" }) {
  input.files = [file];
  return input.listeners.change[0]({ target: input });
}

// 54. An import belongs to the session that started it, not to a render.
{
  Object.assign(state, { login: false, signingOut: false, sessionReady: true,
    scope: "inbox", search: "", overview: baseOverview(), tasks: [], filterEdit: null });
  const alerts = [];
  context.alert = text => alerts.push(text);
  app.overrideRender(originalRender);
  const chooseFile = () => selectImportFile(openImport(sidebarButton("Import…")));
  const importPath = "/api/import?name=fixture.json";
  const note = "A JSON export holds no attachment content: 2 attachments were not imported.";
  const report = { source: "Lists", lists: 1, tasks: 3, attachments: 0, notes: [note] };
  app.render();

  const current = chooseFile();
  app.render(); // a same-session rerender replaces the button, not the request owner
  takePending(importPath).resolve(reply(200, report));
  await current;
  assert.deepEqual(alerts.splice(0), [`Imported from Lists: 1 lists, 3 tasks, 0 attachments.\n\n${note}`]);
  const refreshed = { ...baseOverview(), lists: [{ id: "fixture", name: "Fixture", open: 0 }] };
  takePending("/api/overview").resolve(reply(200, refreshed));
  takePending("/api/tasks?scope=inbox").resolve(reply(200, []));
  await flush();
  assert.equal(state.overview, refreshed, "the current import did not refresh the view");

  const old = chooseFile();
  const stale = takePending(importPath);
  const session = state.sessionEpoch;
  const signingOut = app.signOut();
  assert.equal(app.effectLive(session, null), false, "sign-out did not retire the old owner synchronously");
  assert.equal(openImport(sidebarButton("Import…")), null, "a pending sign-out opened a picker");
  const dispatched = pending.some(p => p.path === importPath);
  await flush();
  takePending("/api/logout").resolve(reply(200));
  await signingOut;
  app.beginSession(); // model a fresh, ready view without an authentication request
  app.render();
  stale.resolve(reply(200, report));
  await old;
  assert.deepEqual({ alerts, refreshes: pending.filter(p => p.path !== importPath).length, dispatched },
    { alerts: [], refreshes: 0, dispatched: false }, "import effects escaped their session");
}

// 55. Only an attached picker opened in the active epoch can dispatch.
{
  const root = document.getElementById("root");
  const button = sidebarButton("Import…");
  const retired = openImport(button);
  app.beginSession(); // retire the picker but keep its sidebar attached
  assert.ok(app.sessionLive(), "the entry guard must allow the current session");
  const current = openImport(button);
  assert.ok(root.contains(retired) && current && retired !== current, "a new opening reused the pending picker");
  const requests = pending.length;
  const stale = selectImportFile(retired);
  assert.equal(pending.length, requests, "a retired file callback owner reached HTTP");
  await stale;

  state.sessionReady = false; // same owner and DOM, but no active authenticated view
  const inactive = selectImportFile(current);
  assert.equal(pending.length, requests, "an inactive file callback reached HTTP");
  await inactive;
  state.sessionReady = true;

  const replaced = openImport(button);
  app.render();
  assert.equal(openImport(button), null, "a replaced button opened a picker");
  const detached = selectImportFile(replaced);
  assert.equal(pending.length, requests, "a replaced file callback reached HTTP");
  await detached;
}

// 56. A failed logout while editing leaves the same sidebar usable.
{
  const task = { id: "editing", title: "Original title", notes: "", tags: [], list: "inbox" };
  const detail = { task, markdown: [], tables: [], attachments: [], subtasks: [] };
  Object.assign(state, { login: false, signingOut: false, sessionReady: true,
    scope: "inbox", search: "", overview: baseOverview(), typing: false,
    tasks: [task], open: new Set([task.id]), details: { [task.id]: detail } });
  const root = document.getElementById("root");
  const findTitle = () => walk(root, el => el.attrs.placeholder === "Title" ? el : null);
  const alerts = [];
  context.alert = text => alerts.push(text);
  app.render();

  const button = sidebarButton("Import…");
  const edit = findTitle();
  edit.listeners.focus[0]();
  edit.value = "Unsaved edit";
  const beforeLogout = state.sessionEpoch;
  const signingOut = sidebarButton("Sign out").listeners.click[0]();
  await flush();
  takePending("/api/logout").resolve(reply(500, { error: "Mock logout failed" }));
  await signingOut;
  assert.ok(app.sessionLive() && state.sessionEpoch > beforeLogout, "logout did not recover in a new epoch");
  assert.equal(sidebarButton("Import…"), button, "logout replaced the sidebar during editing");

  const input = openImport(button);
  assert.ok(input, "the retained button did not open a file picker after logout failed");
  const importing = selectImportFile(input, { name: "recovered.json" });
  const request = pending.find(p => p.path === "/api/import?name=recovered.json");
  assert.ok(request, "the retained sidebar discarded a fresh selection after logout failed");
  takePending(request.path).resolve(reply(200, { source: "Lists", lists: 1, tasks: 1, attachments: 0, notes: [] }));
  await importing;
  assert.deepEqual(alerts, ["Imported from Lists: 1 lists, 1 tasks, 0 attachments."]);
  takePending("/api/overview").resolve(reply(200, baseOverview()));
  takePending("/api/tasks?scope=inbox").resolve(reply(200, [task]));
  await flush();
  takePending("/api/task?id=editing").resolve(reply(200, detail));
  await flush();
  assert.equal(findTitle(), edit, "recovery or import refresh replaced the focused editor");
  assert.equal(edit.value, "Unsaved edit", "recovery or import refresh lost the edit");
  assert.equal(state.typing, true, "recovery or import refresh stopped editing");
}

console.log("token state/response-order check: ok (56 scenarios)");
