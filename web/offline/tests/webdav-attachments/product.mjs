// End-to-end product-path acceptance checks for verified WebDAV attachment
// download, offline reopen and missing/corrupt/interrupted refusal (WW5).
// Drives the actual web/offline attachment panel and local-copy cache in
// Chromium against a disposable Rust v0.8.10-created vault through a
// harness-owned loopback WsgiDAV proxy. No product runtime patch or test-only
// mode is used; when the attachment UI/cache is not wired, it fails RED.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

export const HOME = "01a2a4ce-fe89-7480-b50d-ce2b59ab569a";
export const READ_METHODS = ["GET", "HEAD", "OPTIONS", "PROPFIND"];

export class ProductRedError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = "ProductRedError";
    this.code = code;
    this.details = details;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function withTimeout(promise, ms, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout: ${label}`)), ms);
    Promise.resolve(promise).then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

function timingLog(label, started) {
  if (process.env.WEBDAV_ATTACHMENT_TIMING) {
    console.log(`[timing] ${label}: ${((Date.now() - started) / 1000).toFixed(1)}s`);
  }
}

export async function waitReady(page, { serviceWorker = true } = {}) {
  await page.waitForFunction(() => document.documentElement.dataset.ready === "1", null, {
    timeout: 15000,
  });
  if (serviceWorker) {
    await page.waitForFunction(() => Boolean(navigator.serviceWorker?.controller)
      && (document.querySelector("#offline-status")?.textContent || "").includes("Ready offline"),
    null, { timeout: 15000 });
  }
}

export async function openApp(context, appOrigin, { serviceWorker = true } = {}) {
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`${appOrigin}/`, { waitUntil: "load" });
  await waitReady(page, { serviceWorker });
  return { page, errors };
}

export async function assertAttachmentPanelWired(page) {
  try {
    await page.waitForFunction(() => Boolean(document.querySelector("details.webdav-attachment-panel")), null, {
      timeout: 10000,
    });
  } catch { /* evaluated below with evidence */ }
  const info = await page.evaluate(() => {
    const panel = document.querySelector("details.webdav-attachment-panel");
    return {
      ready: document.documentElement.dataset.ready || null,
      panelCount: document.querySelectorAll("details.webdav-attachment-panel").length,
      summary: panel?.querySelector(":scope > summary")?.textContent ?? null,
      containerText: document.getElementById("webdav-attachment-panel")?.textContent?.trim().slice(0, 200) ?? null,
    };
  });
  if (info.panelCount < 1) {
    throw new ProductRedError(
      "attachment-ui-not-wired",
      "Actual app does not mount details.webdav-attachment-panel; the attachment panel/cache "
        + "is not wired yet, so attachment acceptance is RED.",
      info,
    );
  }
  if (info.summary !== "WebDAV attachments") {
    throw new ProductRedError(
      "attachment-panel-unexpected",
      `details.webdav-attachment-panel has an unexpected summary: ${JSON.stringify(info.summary)}`,
      info,
    );
  }
  return info;
}

export async function openAttachmentPanel(page) {
  const details = page.locator("details.webdav-attachment-panel").first();
  await details.waitFor({ state: "visible", timeout: 10000 });
  if (!(await details.evaluate((element) => element.open))) {
    await details.locator(":scope > summary").click();
  }
  await page.waitForFunction(() => document.querySelector("details.webdav-attachment-panel")?.open === true, null, {
    timeout: 5000,
  });
  // Opening the disclosure triggers refreshLocal() asynchronously.
  await sleep(100);
}

export async function attachmentPanelInfo(page) {
  return page.evaluate(() => {
    const panel = document.querySelector("details.webdav-attachment-panel");
    if (!panel) return null;
    const text = (selector) => (panel.querySelector(selector)?.textContent ?? "").trim();
    const items = [...panel.querySelectorAll("li.webdav-attachment-item")].map((li) => ({
      id: li.dataset.attachmentId || null,
      sha256: li.dataset.sha256 || null,
      size: li.dataset.size || null,
      available: li.dataset.available || null,
      text: (li.textContent || "").trim().replace(/\s+/g, " "),
      name: li.querySelector(".webdav-attachment-name")?.textContent?.trim() ?? null,
      meta: li.querySelector(".webdav-attachment-meta")?.textContent?.trim() ?? null,
      badge: li.querySelector(".webdav-attachment-badge")?.textContent?.trim() ?? null,
      downloadDisabled: li.querySelector("button.webdav-attachment-download")?.disabled ?? null,
      buttons: [...li.querySelectorAll("button")].map((button) => ({
        class: button.className,
        text: (button.textContent || "").trim(),
        ariaLabel: button.getAttribute("aria-label"),
        disabled: button.disabled,
      })),
    }));
    const locals = [...panel.querySelectorAll("li.webdav-attachment-local-item")].map((li) => ({
      key: li.dataset.key || null,
      attachmentId: li.dataset.attachmentId || null,
      sha256: li.dataset.sha256 || null,
      size: li.dataset.size || null,
      vaultId: li.dataset.vaultId || null,
      listId: li.dataset.listId || null,
      text: (li.textContent || "").trim().replace(/\s+/g, " "),
      name: li.querySelector(".webdav-attachment-local-name")?.textContent?.trim() ?? null,
      meta: li.querySelector(".webdav-attachment-meta")?.textContent?.trim() ?? null,
      buttons: [...li.querySelectorAll("button")].map((button) => ({
        class: button.className,
        text: (button.textContent || "").trim(),
        ariaLabel: button.getAttribute("aria-label"),
        disabled: button.disabled,
      })),
    }));
    return {
      open: panel.open,
      status: text(".webdav-attachment-status"),
      error: text(".webdav-attachment-error"),
      localStatus: text(".webdav-attachment-local-status"),
      localError: text(".webdav-attachment-local-error"),
      inspectDisabled: panel.querySelector("button.webdav-attachment-inspect")?.disabled ?? null,
      options: [...panel.querySelectorAll("select.webdav-attachment-list option")]
        .map((option) => ({ value: option.value, text: option.textContent })),
      items,
      locals,
      remoteHidden: panel.querySelector(".webdav-attachment-list-items")?.hidden ?? null,
      localHidden: panel.querySelector(".webdav-attachment-local-list")?.hidden ?? null,
      passwordValue: panel.querySelector("input.webdav-attachment-password")?.value ?? null,
      usernameValue: panel.querySelector("input.webdav-attachment-username")?.value ?? null,
      endpointValue: panel.querySelector("input.webdav-attachment-endpoint")?.value ?? null,
      panelText: (panel.textContent || "").trim().replace(/\s+/g, " ").slice(0, 1500),
    };
  });
}

export async function inspectAndSelectAttachmentList(page, ctx, endpoint, rust, listId = HOME) {
  await openAttachmentPanel(page);
  const panel = page.locator("details.webdav-attachment-panel").first();
  await page.waitForFunction(() => {
    const button = document.querySelector("details.webdav-attachment-panel button.webdav-attachment-inspect");
    return button && !button.disabled;
  }, null, { timeout: 10000 });
  await panel.locator("input.webdav-attachment-endpoint").fill(endpoint);
  await panel.locator("input.webdav-attachment-username").fill(ctx.username);
  await panel.locator("input.webdav-attachment-password").fill(ctx.password);
  await panel.locator("button.webdav-attachment-inspect").click();
  await page.waitForFunction(() => {
    const root = document.querySelector("details.webdav-attachment-panel");
    if (!root || !root.open) return false;
    const error = (root.querySelector(".webdav-attachment-error")?.textContent ?? "").trim();
    const status = (root.querySelector(".webdav-attachment-status")?.textContent ?? "").trim();
    const button = root.querySelector("button.webdav-attachment-inspect");
    return Boolean(button && !button.disabled && (error.length > 0 || status.startsWith("Inspected vault")));
  }, null, { timeout: 30000 });
  let info = await attachmentPanelInfo(page);
  if (info.error) throw new Error(`Attachment inspection failed: ${info.error}`);
  assert.ok(info.status.startsWith("Inspected vault"), `unexpected inspection status: ${info.status}`);
  assert.ok(info.options.some((option) => option.value === listId),
    `attachment panel did not offer native list ${listId}: ${JSON.stringify(info.options)}`);
  await panel.locator("select.webdav-attachment-list").selectOption(listId);
  await page.waitForFunction(({ attachmentId, name }) => {
    const root = document.querySelector("details.webdav-attachment-panel");
    if (!root || !root.open) return false;
    const error = (root.querySelector(".webdav-attachment-error")?.textContent ?? "").trim();
    const status = (root.querySelector(".webdav-attachment-status")?.textContent ?? "").trim();
    const item = root.querySelector(`li.webdav-attachment-item[data-attachment-id="${attachmentId}"]`);
    return Boolean(error.length > 0 || (status.startsWith("Found ") && item));
  }, { attachmentId: rust.attachmentId, name: rust.name }, { timeout: 30000 });
  info = await attachmentPanelInfo(page);
  if (info.error) throw new Error(`Attachment list failed: ${info.error}`);
  assert.ok(info.status.startsWith("Found "), `unexpected attachment status: ${info.status}`);
  const item = info.items.find((entry) => entry.id === rust.attachmentId);
  assert.ok(item, `Rust attachment not listed: ${JSON.stringify(info)}`);
  assert.equal(item.sha256, rust.sha256);
  assert.equal(item.size, String(rust.size));
  assert.equal(item.name, rust.name);
  assert.equal(item.available, null, "fresh scenario must not have a local copy yet");
  assert.equal(item.badge, null, "fresh scenario must not be marked available yet");
  const expectedTaskTitle = rust.taskTitle ?? "Call electrician about outlets";
  assert.ok(item.meta?.includes(expectedTaskTitle), `attachment metadata lacks task title: ${item.meta}`);
  assert.ok(item.meta?.includes(`${rust.size} bytes`), `attachment metadata lacks byte count: ${item.meta}`);
  assert.ok(item.buttons.some((button) => button.class.includes("webdav-attachment-download")
    && button.ariaLabel === `Download ${rust.name}` && button.disabled === false),
  `attachment download control missing: ${JSON.stringify(item.buttons)}`);
  return info;
}

export async function dumpStorage(page, secret) {
  return page.evaluate(async (secretValue) => {
    const secret = String(secretValue ?? "");
    let secretFound = false;
    const binaryEntries = [];
    const cacheEntries = [];
    const stores = {};
    const encoder = new TextEncoder();
    const decoder = new TextDecoder("utf-8", { fatal: false });

    const toBase64 = (bytes) => {
      let out = "";
      for (let index = 0; index < bytes.length; index += 0x8000) {
        out += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
      }
      return btoa(out);
    };
    const sha256Hex = async (bytes) => {
      if (!globalThis.crypto?.subtle) return null;
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
      return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    };
    const checkSecretString = (text) => {
      if (secret && typeof text === "string" && text.includes(secret)) secretFound = true;
    };
    async function summarizeBytes(bytes, where) {
      const digest = await sha256Hex(bytes);
      let decoded = "";
      try { decoded = decoder.decode(bytes); } catch { /* binary */ }
      checkSecretString(decoded);
      const entry = {
        where,
        size: bytes.length,
        sha256: digest,
        b64: bytes.length <= 16 * 1024 ? toBase64(bytes) : null,
        text: decoded.length <= 16 * 1024 && /^[\x09\x0a\x0d\x20-\x7e]*$/.test(decoded) ? decoded : null,
      };
      binaryEntries.push(entry);
      return { __bytes: true, size: bytes.length, sha256: digest, where };
    }
    async function summarize(value, where, depth = 0) {
      if (value === null || value === undefined) return value;
      const kind = typeof value;
      if (kind === "string") { checkSecretString(value); return value; }
      if (kind === "number" || kind === "boolean") return value;
      if (kind === "bigint") return String(value);
      if (value instanceof Blob) {
        const bytes = new Uint8Array(await value.arrayBuffer());
        const summary = await summarizeBytes(bytes, where);
        return { ...summary, kind: "Blob", type: value.type };
      }
      if (value instanceof ArrayBuffer) {
        return summarizeBytes(new Uint8Array(value), where);
      }
      if (ArrayBuffer.isView(value)) {
        return summarizeBytes(new Uint8Array(value.buffer, value.byteOffset, value.byteLength), where);
      }
      if (Array.isArray(value)) {
        if (depth > 4) return `[array:${value.length}]`;
        const sample = value.slice(0, 200);
        const out = [];
        for (let index = 0; index < sample.length; index += 1) {
          out.push(await summarize(sample[index], `${where}[${index}]`, depth + 1));
        }
        if (value.length > sample.length) out.push(`[…${value.length - sample.length} more]`);
        return out;
      }
      if (value instanceof Date) return value.toISOString();
      if (depth > 5) return "[object]";
      const out = {};
      for (const [key, item] of Object.entries(value)) {
        checkSecretString(key);
        out[key] = await summarize(item, `${where}.${key}`, depth + 1);
      }
      return out;
    }

    const dbNames = (await indexedDB.databases()).map((entry) => entry.name).filter(Boolean);
    for (const dbName of dbNames) {
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open(dbName);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error || new Error(`open ${dbName} failed`));
      });
      const names = [...db.objectStoreNames].sort();
      stores[dbName] = {};
      for (const name of names) {
        const records = await new Promise((resolve, reject) => {
          const tx = db.transaction(name, "readonly");
          const request = tx.objectStore(name).getAll();
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error || new Error(`read ${dbName}/${name} failed`));
        });
        const summarized = [];
        for (let index = 0; index < records.length; index += 1) {
          const record = records[index];
          const key = record && typeof record === "object"
            ? (record.id ?? record.key ?? record.name ?? index)
            : index;
          summarized.push(await summarize(record, `${dbName}/${name}/${String(key)}`));
        }
        stores[dbName][name] = summarized;
      }
      db.close();
    }

    const cacheNames = "caches" in window ? await caches.keys() : [];
    for (const cacheName of cacheNames) {
      const cache = await caches.open(cacheName);
      const requests = await cache.keys();
      for (const request of requests) {
        const response = await cache.match(request);
        if (!response) continue;
        const bytes = new Uint8Array(await response.arrayBuffer());
        const digest = await sha256Hex(bytes);
        let decoded = "";
        try { decoded = decoder.decode(bytes); } catch { /* binary */ }
        checkSecretString(decoded);
        const contentType = response.headers.get("content-type") || "";
        const entry = {
          where: `${cacheName}:${request.url}`,
          cacheName,
          url: request.url,
          size: bytes.length,
          sha256: digest,
          contentType,
          b64: bytes.length <= 16 * 1024 ? toBase64(bytes) : null,
        };
        cacheEntries.push(entry);
        if (!/^(text\/|application\/(?:javascript|json|manifest))/i.test(contentType)) {
          binaryEntries.push({ ...entry, text: null });
        }
      }
    }

    const localStorageDump = { ...localStorage };
    const sessionStorageDump = { ...sessionStorage };
    for (const [key, value] of [...Object.entries(localStorageDump), ...Object.entries(sessionStorageDump)]) {
      checkSecretString(key);
      checkSecretString(String(value));
    }
    checkSecretString(document.cookie);

    return {
      dbNames,
      stores,
      binaryEntries,
      cacheEntries,
      localStorage: localStorageDump,
      sessionStorage: sessionStorageDump,
      cookie: document.cookie,
      secretFound,
    };
  }, secret);
}

async function findStoredBytes(page, expectedSha) {
  return page.evaluate(async (sha) => {
    const sha256Hex = async (bytes) => {
      if (!globalThis.crypto?.subtle) return null;
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
      return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    };
    const toBase64 = (bytes) => {
      let out = "";
      for (let index = 0; index < bytes.length; index += 0x8000) {
        out += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
      }
      return btoa(out);
    };
    async function inspectValue(value, where, found, depth = 0) {
      if (value === null || value === undefined || depth > 6) return;
      if (value instanceof Blob) {
        const bytes = new Uint8Array(await value.arrayBuffer());
        if (bytes.length && await sha256Hex(bytes) === sha) {
          found.push({ where, size: bytes.length, sha256: sha, b64: toBase64(bytes) });
        }
        return;
      }
      if (value instanceof ArrayBuffer) {
        const bytes = new Uint8Array(value);
        if (bytes.length && await sha256Hex(bytes) === sha) {
          found.push({ where, size: bytes.length, sha256: sha, b64: toBase64(bytes) });
        }
        return;
      }
      if (ArrayBuffer.isView(value)) {
        const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
        if (bytes.length && await sha256Hex(bytes) === sha) {
          found.push({ where, size: bytes.length, sha256: sha, b64: toBase64(bytes) });
        }
        return;
      }
      if (Array.isArray(value)) {
        if (value.length > 1024 && value.every((item) => typeof item === "number")) {
          const bytes = Uint8Array.from(value);
          if (await sha256Hex(bytes) === sha) {
            found.push({ where, size: bytes.length, sha256: sha, b64: toBase64(bytes) });
          }
          return;
        }
        for (let index = 0; index < Math.min(value.length, 200); index += 1) {
          await inspectValue(value[index], `${where}[${index}]`, found, depth + 1);
        }
        return;
      }
      if (typeof value === "object" && !(value instanceof Date)) {
        for (const [key, item] of Object.entries(value)) {
          await inspectValue(item, `${where}.${key}`, found, depth + 1);
        }
      }
    }
    const found = [];
    const dbNames = (await indexedDB.databases()).map((entry) => entry.name).filter(Boolean);
    for (const dbName of dbNames) {
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open(dbName);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      for (const storeName of [...db.objectStoreNames]) {
        const records = await new Promise((resolve, reject) => {
          const tx = db.transaction(storeName, "readonly");
          const request = tx.objectStore(storeName).getAll();
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        for (let index = 0; index < records.length; index += 1) {
          const record = records[index];
          const key = record && typeof record === "object"
            ? (record.id ?? record.key ?? record.name ?? index)
            : index;
          await inspectValue(record, `${dbName}/${storeName}/${String(key)}`, found);
        }
      }
      db.close();
    }
    for (const cacheName of "caches" in window ? await caches.keys() : []) {
      const cache = await caches.open(cacheName);
      for (const request of await cache.keys()) {
        const response = await cache.match(request);
        if (!response) continue;
        const contentType = response.headers.get("content-type") || "";
        if (/^(text\/|application\/(?:javascript|json|manifest))/i.test(contentType)) continue;
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (await sha256Hex(bytes) === sha) {
          found.push({ where: `${cacheName}:${request.url}`, size: bytes.length, sha256: sha, b64: toBase64(bytes) });
        }
      }
    }
    return found;
  }, expectedSha);
}

export function storedExactBytes(snapshot, expectedSha, expectedBytes) {
  const matches = snapshot.binaryEntries.filter((entry) => entry.sha256 === expectedSha && entry.b64);
  if (!matches.length) return null;
  for (const match of matches) {
    const bytes = Buffer.from(match.b64, "base64");
    if (bytes.length === expectedBytes.length && bytes.equals(expectedBytes)) return match;
  }
  return null;
}

export function assertNoSecret(snapshot, password, label) {
  assert.equal(snapshot.secretFound, false, `${label}: password found in browser storage or cache`);
  for (const [key, value] of Object.entries(snapshot.localStorage)) {
    assert.ok(!key.includes(password) && !String(value).includes(password), `${label}: localStorage secret`);
  }
  for (const [key, value] of Object.entries(snapshot.sessionStorage)) {
    assert.ok(!key.includes(password) && !String(value).includes(password), `${label}: sessionStorage secret`);
  }
  assert.ok(!snapshot.cookie.includes(password), `${label}: cookie secret`);
}


export function assertReadOnlyBrowserEvents(events, scenario, label) {
  const scenarioEvents = events.filter((event) => event.path.startsWith(`/${scenario}/`));
  for (const event of scenarioEvents) {
    assert.ok(READ_METHODS.includes(event.method),
      `${label}: browser issued non-read method ${event.method} ${event.path}`);
  }
  return scenarioEvents;
}

export function assertNoLocalAttachmentRecord(snapshot, rust, label) {
  const db = snapshot.stores["lists-offline"] || {};
  const store = db.webdavAttachments;
  assert.ok(Array.isArray(store), `${label}: webdavAttachments store missing`);
  assert.equal(store.length, 0, `${label}: failed download must leave no local attachment record`);
  assert.equal(snapshot.binaryEntries.some((entry) => entry.sha256 === rust.sha256), false,
    `${label}: exact Rust bytes must not be stored`);
  for (const entry of snapshot.binaryEntries) {
    if (entry.size === rust.size && entry.sha256 !== rust.sha256) {
      assert.ok(false, `${label}: attachment-sized bytes stored at ${entry.where}`);
    }
  }
}

async function openVerifiedScenario(ctx) {
  const scenario = "verified";
  const started = Date.now();
  const context = await ctx.browser.newContext();
  try {
    const eventIndex = ctx.proxy.events.length;
    const opened = await openApp(context, ctx.appOrigin);
    await assertAttachmentPanelWired(opened.page);
    const endpoint = `${ctx.proxy.origin}/${scenario}/`;
    const root = path.join(ctx.davRoot, scenario);
    let info = await inspectAndSelectAttachmentList(opened.page, ctx, endpoint, ctx.rust);
    timingLog("verified inspect", started);

    const beforeSnapshot = await dumpStorage(opened.page, ctx.password);
    assertNoSecret(beforeSnapshot, ctx.password, "verified before download");
    assertNoLocalAttachmentRecord(beforeSnapshot, ctx.rust, "verified before download");
    const blobPath = `/${scenario}/lists/blobs/${ctx.rust.sha256.slice(0, 2)}/${ctx.rust.sha256}`;
    assert.equal(ctx.proxy.events.slice(eventIndex).some((event) => event.path === blobPath),
      false, "attachment blob must not be fetched before explicit download");

    await opened.page.locator(
      `li.webdav-attachment-item[data-attachment-id="${ctx.rust.attachmentId}"] button.webdav-attachment-download`,
    ).click();
    await opened.page.waitForFunction(({ name, attachmentId }) => {
      const root = document.querySelector("details.webdav-attachment-panel");
      if (!root || !root.open) return false;
      const error = (root.querySelector(".webdav-attachment-error")?.textContent ?? "").trim();
      const status = (root.querySelector(".webdav-attachment-status")?.textContent ?? "").trim();
      const badge = root.querySelector(
        `li.webdav-attachment-item[data-attachment-id="${attachmentId}"] .webdav-attachment-badge`,
      )?.textContent?.trim() ?? "";
      const local = root.querySelector("li.webdav-attachment-local-item");
      const localStatus = (root.querySelector(".webdav-attachment-local-status")?.textContent ?? "").trim();
      return Boolean(error.length > 0
        || (status === `Downloaded and verified ${name}.` && badge === "Verified local copy" && local
          && localStatus.includes("1 verified local copy")));
    }, { name: ctx.rust.name, attachmentId: ctx.rust.attachmentId }, { timeout: 30000 });
    info = await attachmentPanelInfo(opened.page);
    assert.equal(info.error, "", `verified download panel error: ${info.error}`);
    assert.equal(info.status, `Downloaded and verified ${ctx.rust.name}.`);
    const item = info.items.find((entry) => entry.id === ctx.rust.attachmentId);
    assert.ok(item, "verified attachment item vanished");
    assert.equal(item.available, "true");
    assert.equal(item.badge, "Verified local copy");
    assert.equal(info.locals.length, 1, `expected one local copy: ${JSON.stringify(info.locals)}`);
    const local = info.locals[0];
    assert.equal(local.attachmentId, ctx.rust.attachmentId);
    assert.equal(local.sha256, ctx.rust.sha256);
    assert.equal(local.size, String(ctx.rust.size));
    assert.equal(local.name, ctx.rust.name);
    assert.ok(local.text.includes("Call electrician about outlets"), "local copy lacks task title");
    assert.ok(local.buttons.some((button) => button.ariaLabel === `Open local copy ${ctx.rust.name}`));
    assert.ok(local.buttons.some((button) => button.ariaLabel === `Download local copy ${ctx.rust.name}`));
    timingLog("verified download", started);

    const afterSnapshot = await dumpStorage(opened.page, ctx.password);
    assertNoSecret(afterSnapshot, ctx.password, "verified after download");
    const exact = storedExactBytes(afterSnapshot, ctx.rust.sha256, ctx.rust.bytes);
    assert.ok(exact, "verified Rust bytes must be committed in local storage");
    assert.equal(afterSnapshot.stores["lists-offline"].webdavAttachments.length, 1);
    const storedRecord = afterSnapshot.stores["lists-offline"].webdavAttachments[0];
    assert.equal(storedRecord.attachmentId, ctx.rust.attachmentId);
    assert.equal(storedRecord.taskId, ctx.rust.taskId);
    assert.equal(storedRecord.name, ctx.rust.name);
    assert.equal(storedRecord.size, ctx.rust.size);
    assert.equal(storedRecord.sha256, ctx.rust.sha256);
    assert.equal(storedRecord.mime, "application/octet-stream");

    const events = ctx.proxy.events.slice(eventIndex);
    const blobGets = events.filter((event) => event.path === blobPath && event.method === "GET");
    assert.ok(blobGets.length >= 1, `no browser GET for blob: ${JSON.stringify(events)}`);
    const delivered = blobGets.find((event) => event.delivered && event.status === 200);
    assert.ok(delivered, `blob GET not delivered: ${JSON.stringify(blobGets)}`);
    assert.equal(delivered.origin, ctx.appOrigin);
    assert.equal(delivered.hasAuthorization, true);
    assert.equal(delivered.upstreamBodySha256, ctx.rust.sha256);
    assert.equal(delivered.deliveredBodySha256, ctx.rust.sha256);
    assert.equal(delivered.deliveredBodyLength, ctx.rust.size);
    assert.deepEqual(ctx.tree(root), ctx.rustTree, "verified browser flow must not mutate remote vault");
    const scenarioEvents = assertReadOnlyBrowserEvents(ctx.proxy.events, scenario, "verified");
    assert.ok(scenarioEvents.every((event) => !event.path.includes("/blobs/")
      || ["GET", "HEAD", "OPTIONS"].includes(event.method)),
    "browser must only read remote blobs");
    assert.equal(scenarioEvents.filter((event) => event.method === "PUT").length, 0);

    // Offline restart: close the page, go offline, reopen the actual app and
    // open/save the verified local copy with zero network requests.
    const proxyCountBeforeOffline = ctx.proxy.events.length;
    const appRequestCountBeforeOffline = ctx.app.requests.length;
    await context.setOffline(true);
    await opened.page.reload({ waitUntil: "load" });
    await waitReady(opened.page, { serviceWorker: true });
    assert.equal(ctx.proxy.events.length, proxyCountBeforeOffline, "offline reload must make zero DAV requests");
    assert.equal(ctx.app.requests.length, appRequestCountBeforeOffline,
      "offline reload must make zero app server requests");
    await opened.page.close();
    const offline = await openApp(context, ctx.appOrigin);
    await assertAttachmentPanelWired(offline.page);
    await openAttachmentPanel(offline.page);
    await offline.page.waitForFunction(({ attachmentId, name }) => {
      const root = document.querySelector("details.webdav-attachment-panel");
      if (!root || !root.open) return false;
      const item = root.querySelector(
        `li.webdav-attachment-local-item[data-attachment-id="${attachmentId}"]`,
      );
      const localStatus = (root.querySelector(".webdav-attachment-local-status")?.textContent ?? "").trim();
      return Boolean(item && item.querySelector(".webdav-attachment-local-name")?.textContent?.trim() === name
        && localStatus.includes("1 verified local copy"));
    }, { attachmentId: ctx.rust.attachmentId, name: ctx.rust.name }, { timeout: 15000 });
    let offlineInfo = await attachmentPanelInfo(offline.page);
    assert.equal(offlineInfo.open, true);
    assert.equal(offlineInfo.localError, "");
    assert.equal(offlineInfo.passwordValue, "", "password input must be cleared after reload");
    assert.equal(offlineInfo.usernameValue, "", "username input must be cleared after reload");
    assert.equal(offlineInfo.locals.length, 1);
    const offlineLocal = offlineInfo.locals[0];
    assert.equal(offlineLocal.sha256, ctx.rust.sha256);
    assert.equal(offlineLocal.name, ctx.rust.name);

    const popupPromise = offline.page.waitForEvent("popup", { timeout: 8000 });
    await offline.page.locator(
      `li.webdav-attachment-local-item[data-attachment-id="${ctx.rust.attachmentId}"] button.webdav-attachment-open`,
    ).click();
    await offline.page.waitForFunction((name) => {
      const root = document.querySelector("details.webdav-attachment-panel");
      const error = (root?.querySelector(".webdav-attachment-local-error")?.textContent ?? "").trim();
      const status = (root?.querySelector(".webdav-attachment-local-status")?.textContent ?? "").trim();
      return error.length > 0 || status === `Opened local copy ${name}.`;
    }, ctx.rust.name, { timeout: 10000 });
    offlineInfo = await attachmentPanelInfo(offline.page);
    assert.equal(offlineInfo.localError, "", `offline open failed: ${offlineInfo.localError}`);
    assert.equal(offlineInfo.localStatus, `Opened local copy ${ctx.rust.name}.`);
    const popup = await popupPromise;
    assert.equal(await popup.locator("h1").textContent({ timeout: 8000 }), ctx.rust.name);
    assert.equal(await popup.locator("pre").textContent(), new TextDecoder().decode(ctx.rust.bytes));
    const openEvidence = { kind: "inert-text", bytes: ctx.rust.bytes.length };
    await popup.close();

    // Capture exact bytes through the explicit local download control too.
    const saveDownloadPromise = offline.page.waitForEvent("download", { timeout: 8000 });
    await offline.page.locator(
      `li.webdav-attachment-local-item[data-attachment-id="${ctx.rust.attachmentId}"] button.webdav-attachment-save`,
    ).click();
    const saveDownload = await saveDownloadPromise;
    const savePath = await saveDownload.path();
    assert.ok(savePath, "offline local download had no file");
    const savedBytes = fs.readFileSync(savePath);
    assert.deepEqual(savedBytes, ctx.rust.bytes, "offline saved bytes must equal Rust bytes");
    await offline.page.waitForFunction((name) => {
      const root = document.querySelector("details.webdav-attachment-panel");
      return (root?.querySelector(".webdav-attachment-local-status")?.textContent ?? "").trim()
        === `Downloaded local copy ${name}.`;
    }, ctx.rust.name, { timeout: 10000 });
    timingLog("verified offline", started);

    assert.equal(ctx.proxy.events.length, proxyCountBeforeOffline, "offline reopen must make zero DAV requests");
    const appRequestsAfter = ctx.app.requests.slice(appRequestCountBeforeOffline);
    assert.ok(appRequestsAfter.every((entry) => entry.path === "/sw.js"),
      `offline reopen may only issue the browser service-worker update check; got ${JSON.stringify(appRequestsAfter)}`);
    assert.deepEqual(ctx.tree(root), ctx.rustTree, "offline reopen must not mutate remote vault");
    const finalSnapshot = await dumpStorage(offline.page, ctx.password);
    assertNoSecret(finalSnapshot, ctx.password, "verified offline");
    assert.ok(storedExactBytes(finalSnapshot, ctx.rust.sha256, ctx.rust.bytes),
      "verified local bytes must survive offline restart");
    assert.deepEqual(offline.errors, [], "no page errors during offline reopen");
    assert.deepEqual(opened.errors, [], "no page errors during verified flow");
    return {
      cached: true,
      offline: openEvidence,
      savedBytes: savedBytes.length,
      localKey: offlineLocal.key,
      blobPath,
      badge: item.badge,
    };
  } finally {
    await context.close();
  }
}

async function openFailureScenario(ctx, scenario, kind) {
  const label = scenario;
  const started = Date.now();
  const context = await ctx.browser.newContext();
  try {
    const eventIndex = ctx.proxy.events.length;
    const opened = await openApp(context, ctx.appOrigin);
    await assertAttachmentPanelWired(opened.page);
    const endpoint = `${ctx.proxy.origin}/${scenario}/`;
    const root = path.join(ctx.davRoot, scenario);
    const beforeInfo = await inspectAndSelectAttachmentList(opened.page, ctx, endpoint, ctx.rust);
    timingLog(`${label} inspect`, started);
    const beforeSnapshot = await dumpStorage(opened.page, ctx.password);
    assertNoSecret(beforeSnapshot, ctx.password, `${label} before`);
    assertNoLocalAttachmentRecord(beforeSnapshot, ctx.rust, `${label} before`);

    const blobPath = `/${scenario}/lists/blobs/${ctx.rust.sha256.slice(0, 2)}/${ctx.rust.sha256}`;
    assert.equal(ctx.proxy.events.slice(eventIndex).some((event) => event.path === blobPath),
      false, `${label}: blob must not be fetched before explicit download`);
    const arm = ctx.proxy.injectNextGet(kind, blobPath);
    await opened.page.locator(
      `li.webdav-attachment-item[data-attachment-id="${ctx.rust.attachmentId}"] button.webdav-attachment-download`,
    ).click();
    let record;
    try {
      record = await withTimeout(arm, 15000, `${label}: proxy injection did not fire`);
    } catch (error) {
      throw new Error(`${error.message}; panel=${JSON.stringify(await attachmentPanelInfo(opened.page))}`);
    }
    assert.equal(record.record?.injected, kind, `${label}: proxy injection record`);

    await opened.page.waitForFunction(() => {
      const root = document.querySelector("details.webdav-attachment-panel");
      if (!root || !root.open) return false;
      const error = (root.querySelector(".webdav-attachment-error")?.textContent ?? "").trim();
      const button = root.querySelector("button.webdav-attachment-inspect");
      return error.startsWith("Download failed:") && Boolean(button && !button.disabled);
    }, null, { timeout: 20000 });
    const afterInfo = await attachmentPanelInfo(opened.page);
    const expectedFailure = {
      missing: /missing in the vault/i,
      corrupt: /do not match the SHA-256 metadata/i,
      interrupted: /network or CORS|truncated|timed out|missing in the vault/i,
    }[kind];
    assert.match(afterInfo.error, expectedFailure, `${label}: unexpected UI error`);
    assert.equal(afterInfo.status, "", `${label}: failed download must not report success status`);
    assert.equal(afterInfo.items.length, 1, `${label}: attachment item must remain listed`);
    assert.equal(afterInfo.items[0].available, null, `${label}: failed download must not mark available`);
    assert.equal(afterInfo.items[0].badge, null, `${label}: failed download must not show verified badge`);
    assert.equal(afterInfo.locals.length, 0, `${label}: failed download must not add local copy`);
    assert.equal(afterInfo.localError, "", `${label}: local list error`);
    assert.ok(afterInfo.localStatus === "No verified local copies yet."
      || afterInfo.localStatus.includes("0 verified local copies"),
    `${label}: unexpected local status ${JSON.stringify(afterInfo.localStatus)}`);

    const afterSnapshot = await dumpStorage(opened.page, ctx.password);
    assertNoSecret(afterSnapshot, ctx.password, `${label} after`);
    assertNoLocalAttachmentRecord(afterSnapshot, ctx.rust, `${label} after`);
    assert.equal(afterSnapshot.stores["lists-offline"].webdavAttachments.length, 0);
    assert.equal(afterSnapshot.binaryEntries.some((entry) => entry.sha256 === ctx.rust.sha256), false);
    if (record.record.deliveredBodySha256) {
      assert.equal(afterSnapshot.binaryEntries.some((entry) => entry.sha256 === record.record.deliveredBodySha256),
        false, `${label}: corrupted/partial bytes were persisted`);
    }

    assert.deepEqual(ctx.tree(root), ctx.rustTree, `${label}: browser must not mutate remote vault`);
    const scenarioEvents = assertReadOnlyBrowserEvents(ctx.proxy.events, scenario, label);
    const blobGets = scenarioEvents.filter((event) => event.path === blobPath && event.method === "GET");
    assert.ok(blobGets.length >= 1, `${label}: missing blob GET`);
    assert.ok(blobGets.some((event) => event.injected === kind), `${label}: missing injected blob GET`);
    assert.ok(scenarioEvents.every((event) => !event.path.includes("/blobs/")
      || ["GET", "HEAD", "OPTIONS"].includes(event.method)),
    `${label}: browser must only read remote blobs`);
    assert.equal(scenarioEvents.filter((event) => event.method === "PUT").length, 0);
    if (kind === "missing") {
      assert.equal(record.record.upstreamStatus, null, "missing injection must not hit upstream");
      assert.equal(record.record.status, 404);
    } else if (kind === "corrupt") {
      assert.equal(record.record.upstreamStatus, 200);
      assert.equal(record.record.upstreamBodySha256, ctx.rust.sha256);
      assert.notEqual(record.record.deliveredBodySha256, ctx.rust.sha256);
      assert.equal(record.record.deliveredBodyLength, ctx.rust.size);
      assert.equal(record.record.delivered, true);
    } else if (kind === "interrupted") {
      assert.equal(record.record.upstreamStatus, 200);
      assert.equal(record.record.upstreamBodySha256, ctx.rust.sha256);
      assert.equal(record.record.delivered, false);
    }
    assert.equal(beforeInfo.items.length, 1);
    assert.deepEqual(opened.errors, [], `no page errors during ${label}`);
    timingLog(`${label} failure`, started);
    return {
      kind,
      error: afterInfo.error,
      event: {
        status: record.record.status,
        injected: record.record.injected,
        delivered: record.record.delivered,
        deliveredBodyLength: record.record.deliveredBodyLength,
      },
    };
  } finally {
    await context.close();
  }
}

export async function runProductAcceptance(ctx) {
  const started = Date.now();
  const verified = await openVerifiedScenario(ctx);
  timingLog("verified total", started);
  console.log(
    "PASS attachment control: actual UI verifies Rust bytes, caches locally, "
      + "reopens offline after restart with zero requests and no remote writes",
  );
  const missing = await openFailureScenario(ctx, "missing", "missing");
  console.log("PASS attachment control: missing blob refused, nothing cached or marked available");
  const corrupt = await openFailureScenario(ctx, "corrupt", "corrupt");
  console.log("PASS attachment control: corrupt same-length blob rejected by SHA-256, nothing cached or marked available");
  const interrupted = await openFailureScenario(ctx, "interrupted", "interrupted");
  console.log("PASS attachment control: interrupted download rejected, nothing cached or marked available");
  return { verified, missing, corrupt, interrupted };
}
