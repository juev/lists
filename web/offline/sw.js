"use strict";

// The cache is private to this worker's scope and version. Other caches on the
// origin belong to other apps or workers and are never read or deleted here.
const scopeUrl = new URL(self.registration.scope);
const scopePath = scopeUrl.pathname;
const CACHE_PREFIX = `lists-offline:${scopeUrl.origin}${scopePath}:`;
const CACHE_NAME = `${CACHE_PREFIX}shell-v10`;
const SHELL = [
  "./",
  "./index.html",
  "./app.css",
  "./app.js",
  "./caldav-panel.mjs",
  "./caldav.mjs",
  "./caldav-store.mjs",
  "./caldav-run.mjs",
  "./caldav-bindings.mjs",
  "./caldav-sync.mjs",
  "./caldav-merge.mjs",
  "./caldav-simple.mjs",
  "./webdav-store.mjs",
  "./webdav-map.mjs",
  "./webdav-append.mjs",
  "./webdav-read.mjs",
  "./webdav-seal.mjs",
  "./vendor/noble/ciphers-2.5.0.mjs",
  "./vendor/noble/hashes-2.5.1.mjs",
  "./webdav-panel.mjs",
  "./webdav-run.mjs",
  "./webdav-migration.mjs",
  "./webdav-migration-bindings.mjs",
  "./webdav-migration-panel.mjs",
  "./webdav-attachment.mjs",
  "./webdav-attachment-create.mjs",
  "./webdav-attachment-map.mjs",
  "./webdav-attachment-panel.mjs",
  "./webdav-attachment-store.mjs",
  "./browser-return.mjs",
  "./browser-return-run.mjs",
  "./browser-return-panel.mjs",
  "./manifest.webmanifest",
].map(path => new URL(path, scopeUrl).href);
const SHELL_BY_PATH = new Map(SHELL.map(href => [new URL(href).pathname, href]));
const INDEX_PATH = new URL("./index.html", scopeUrl).pathname;

self.addEventListener("install", event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => cache.addAll(SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys
        .filter(key => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
        .map(key => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", event => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== scopeUrl.origin) return;

  if (request.mode === "navigate") {
    if (url.pathname !== scopePath && url.pathname !== INDEX_PATH) return;
    event.respondWith(
      caches.open(CACHE_NAME)
        .then(cache => cache.match(SHELL_BY_PATH.get(INDEX_PATH)))
        .then(hit => hit || fetch(request))
    );
    return;
  }

  const shellHref = SHELL_BY_PATH.get(url.pathname);
  if (!shellHref) return;
  event.respondWith(
    caches.open(CACHE_NAME)
      .then(cache => cache.match(shellHref))
      .then(hit => hit || fetch(request))
  );
});
