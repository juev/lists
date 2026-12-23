// Single-task W6 CalDAV sync runner and wire-format mapping.
// Pure mapping plus one bounded network/decision pass for one sidecar object.
// No UI, IndexedDB, credentials storage or automatic retries. The caller injects
// persistence for the exact attempt before a conditional write.

import { putVtodo, readVtodoReport } from "./caldav.mjs";
import { normalizeFields, planAck, reconcileVtodo } from "./caldav-merge.mjs";
import { decodeVtodo, encodeVtodo } from "./caldav-simple.mjs";
import { canonicalCollectionUrl, validateResourceHref } from "./caldav-store.mjs";

const BASIC_UTC_RE = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/;
const ISO_UTC_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{3}))?)?Z$/;
const STRONG_ETAG_RE = /^"[\x21\x23-\x7e\x80-\xff]+"$/;
const MAX_REQUESTS = 3;
const PRE_SEND_CODES = new Set([
  "invalid-endpoint", "invalid-href", "invalid-target", "invalid-mode",
  "invalid-etag", "invalid-ics", "request-too-large", "invalid-credentials", "aborted",
]);

const isStrongEtag = (value) => typeof value === "string" && STRONG_ETAG_RE.test(value);
const isLeapYear = (year) => year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
const daysInMonth = (year, month) =>
  [31, isLeapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];

function validYmd(year, month, day) {
  return Number.isInteger(year) && year >= 1 && year <= 9999
    && Number.isInteger(month) && month >= 1 && month <= 12
    && Number.isInteger(day) && day >= 1 && day <= daysInMonth(year, month);
}

function validTime(hour, minute, second) {
  return Number.isInteger(hour) && hour >= 0 && hour <= 23
    && Number.isInteger(minute) && minute >= 0 && minute <= 59
    && Number.isInteger(second) && second >= 0 && second <= 59;
}

// Wire COMPLETED is UTC basic YYYYMMDDTHHMMSSZ; merge fields use normalized ISO
// YYYY-MM-DDTHH:MM:SSZ. Conversion is explicit and validates real dates.
export function completionFromWire(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") throw new TypeError("completed must be null or a wire UTC timestamp");
  const match = BASIC_UTC_RE.exec(value);
  if (!match) throw new TypeError("completed must be an exact YYYYMMDDTHHMMSSZ UTC timestamp");
  const [year, month, day, hour, minute, second] = match.slice(1).map(Number);
  if (!validYmd(year, month, day) || !validTime(hour, minute, second)) {
    throw new TypeError("completed is not a real UTC date and time");
  }
  return `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}Z`;
}

export function completionToWire(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") throw new TypeError("completion must be null or an exact UTC ISO string");
  const match = ISO_UTC_RE.exec(value);
  if (!match) throw new TypeError("completion must be an exact UTC ISO string such as 2026-01-02T03:04:05Z");
  const [year, month, day, hour, minute] = match.slice(1, 6).map(Number);
  const secondText = match[6] ?? "00";
  const millis = match[7] ?? "000";
  if (!validYmd(year, month, day) || hour > 23 || minute > 59 || Number(secondText) > 59) {
    throw new TypeError("completion is not a real UTC date and time");
  }
  if (millis !== "000") {
    throw new TypeError("completion fractional seconds are not supported; use whole UTC seconds");
  }
  return `${match[1]}${match[2]}${match[3]}T${match[4]}${match[5]}${secondText}Z`;
}

// Decode a codec record into the plain field shape used by reconcileVtodo/planAck.
export function recordToFields(record) {
  if (record === null || typeof record !== "object" || Array.isArray(record)) {
    throw new TypeError("decoded VTODO record must be a plain object");
  }
  if (typeof record.uid !== "string" || !record.uid) {
    throw new TypeError("decoded VTODO record must have a UID");
  }
  const completion = completionFromWire(record.completed);
  if (record.status !== "COMPLETED" && record.status !== "NEEDS-ACTION") {
    throw new TypeError("decoded VTODO record has an unsupported STATUS");
  }
  if (record.status === "COMPLETED" && completion === null) {
    throw new TypeError("completed VTODO is missing COMPLETED");
  }
  if (record.status === "NEEDS-ACTION" && completion !== null) {
    throw new TypeError("open VTODO carries COMPLETED");
  }
  return normalizeFields({
    title: record.title,
    notes: record.notes,
    start: record.start ?? null,
    due: record.due ?? null,
    completion,
  });
}

const fieldsEqual = (a, b) => a.title === b.title && a.notes === b.notes
  && a.start === b.start && a.due === b.due && a.completion === b.completion;

// Encode merge fields into a complete VTODO. With source, the supported optional
// fields (priority, tags, created, lastModified, sequence, prodId, dtstamp) are
// inherited from that source; unsupported source data is rejected by decodeVtodo.
// The result is decoded back and checked before any write is attempted.
export function fieldsToVtodo({ uid, fields, source, dtstamp } = {}) {
  if (typeof uid !== "string" || !uid) throw new TypeError("uid must be a non-empty string");
  const normalized = normalizeFields(fields);
  const completed = completionToWire(normalized.completion);
  const status = normalized.completion === null ? "NEEDS-ACTION" : "COMPLETED";
  let base = null;
  if (source !== undefined && source !== null) {
    if (typeof source !== "string") throw new TypeError("source must be an iCalendar string");
    base = decodeVtodo(source);
    if (base.uid !== uid) throw new TypeError("source UID does not match uid");
  }
  if (dtstamp !== undefined && dtstamp !== null && typeof dtstamp !== "string") {
    throw new TypeError("dtstamp must be a wire UTC timestamp string");
  }
  if (!base && (typeof dtstamp !== "string" || !dtstamp)) {
    throw new TypeError("dtstamp is required when encoding a new VTODO");
  }
  const record = base
    ? {
      ...base,
      uid,
      title: normalized.title,
      notes: normalized.notes,
      start: normalized.start,
      due: normalized.due,
      status,
      completed,
      ...(dtstamp !== undefined && dtstamp !== null ? { dtstamp } : {}),
    }
    : {
      uid,
      title: normalized.title,
      notes: normalized.notes,
      start: normalized.start,
      due: normalized.due,
      status,
      completed,
      dtstamp,
    };
  const calendarData = encodeVtodo(record, base ? { source } : {});
  const check = decodeVtodo(calendarData);
  if (check.uid !== uid) throw new TypeError("encoded VTODO UID mismatch");
  if (!fieldsEqual(recordToFields(check), normalized)) {
    throw new TypeError("encoded VTODO fields do not round-trip");
  }
  return calendarData;
}

// Validate an inventory report and pick the object at the exact stored wire
// resource URL, checking the returned UID as well. The href is never rewritten
// from the UID: imported resources may keep any strict canonical direct-child
// URL. Unsupported objects are reported separately from absence.
export function resolveInventoryTarget(report, { collection, uid, href } = {}) {
  if (!report || typeof report !== "object" || report.strict !== true || !Array.isArray(report.items)) {
    return { kind: "error", reason: "incomplete-inventory" };
  }
  if (!report.collection || report.collection.url !== collection) {
    return { kind: "error", reason: "inventory-collection-mismatch" };
  }
  let expectedHref;
  try {
    expectedHref = validateWireHref(collection, href);
  } catch {
    return { kind: "error", reason: "non-canonical-href" };
  }
  if (!expectedHref) return { kind: "error", reason: "non-canonical-href" };
  let expectedPath;
  try {
    expectedPath = new URL(expectedHref).pathname;
  } catch {
    return { kind: "error", reason: "non-canonical-href" };
  }
  for (const item of report.items) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { kind: "error", reason: "malformed-inventory-item" };
    }
    if (item.href === expectedPath && item.url !== expectedHref) {
      return { kind: "error", reason: "inventory-href-mismatch" };
    }
    if (item.url === expectedHref && item.href !== expectedPath) {
      return { kind: "error", reason: "inventory-href-mismatch" };
    }
    if (item.preview && typeof item.preview === "object" && item.preview.uid === uid
      && item.url !== expectedHref) {
      return { kind: "error", reason: "uid-at-other-href" };
    }
  }
  const matches = report.items.filter((item) => item.url === expectedHref);
  if (matches.length > 1) return { kind: "error", reason: "duplicate-href" };
  if (matches.length === 0) return { kind: "missing" };
  const item = matches[0];
  if (item.skipped !== null && item.skipped !== undefined) {
    return { kind: "unsupported", reason: `remote-skipped:${item.skipped}` };
  }
  if (item.supported === false) {
    return { kind: "unsupported", reason: `remote-unsupported:${item.skipped ?? "unsupported"}` };
  }
  if (item.preview && typeof item.preview === "object"
    && item.preview.uid !== null && item.preview.uid !== undefined && item.preview.uid !== uid) {
    return { kind: "error", reason: "remote-uid-mismatch" };
  }
  if (!isStrongEtag(item.etag)) return { kind: "error", reason: "missing-strong-etag" };
  if (typeof item.calendarData !== "string" || !item.calendarData.trim()) {
    return { kind: "unsupported", reason: "remote-missing-calendar-data" };
  }
  let record;
  try {
    record = decodeVtodo(item.calendarData);
  } catch (error) {
    const code = typeof error?.code === "string" ? error.code : "decode-error";
    const property = typeof error?.property === "string" && error.property ? `:${error.property}` : "";
    return { kind: "unsupported", reason: `remote-unsupported:${code}${property}` };
  }
  if (record.uid !== uid) return { kind: "error", reason: "remote-uid-mismatch" };
  if (item.preview && typeof item.preview === "object"
    && item.preview.uid !== null && item.preview.uid !== undefined && item.preview.uid !== record.uid) {
    return { kind: "error", reason: "remote-uid-mismatch" };
  }
  let fields;
  try {
    fields = recordToFields(record);
  } catch (error) {
    const code = error?.field ?? error?.code ?? "fields";
    return { kind: "unsupported", reason: `remote-unsupported:${code}` };
  }
  return { kind: "present", href: expectedHref, uid: record.uid, etag: item.etag, fields, item };
}

function validateWireHref(collection, href) {
  try {
    const canonical = validateResourceHref(collection, href);
    const encoded = canonical.slice(collection.length);
    for (const match of encoded.matchAll(/%([0-9a-fA-F]{2})/g)) {
      const hex = match[1];
      if (hex !== hex.toUpperCase()) return null;
      const code = Number.parseInt(hex, 16);
      if (code < 0x80) {
        const char = String.fromCharCode(code);
        // A percent escape for a character allowed literally is an alias.
        if (encodeURI(char) === char) return null;
      }
    }
    return canonical;
  } catch {
    return null;
  }
}

function freshForAck(target, identity) {
  if (target.kind === "missing") return null;
  if (target.kind === "present") {
    return { uid: target.uid, href: target.href, etag: target.etag, fields: target.fields };
  }
  const reason = target.kind === "unsupported" ? target.reason : `unreadable:${target.reason}`;
  return { uid: identity.uid, href: identity.href, unsupported: reason };
}

function publicFresh(target, identity) {
  if (target.kind === "missing") return null;
  if (target.kind === "present") {
    return { href: target.href, uid: target.uid, etag: target.etag, fields: target.fields };
  }
  if (target.kind === "unsupported") {
    return { href: identity.href, uid: identity.uid, unsupported: target.reason };
  }
  return { href: identity.href, uid: identity.uid, unreadable: target.reason };
}

function endpointValid(endpoint) {
  if (typeof endpoint !== "string" || !endpoint.trim()) return false;
  try {
    const url = new URL(endpoint.trim());
    if (url.username || url.password || url.hash) return false;
    const loopback = ["localhost", "[::1]", "::1"].includes(url.hostname.toLowerCase())
      || /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.test(url.hostname)
        && url.hostname.split(".").slice(1).every((part) => Number(part) <= 255);
    return url.protocol === "https:" || (url.protocol === "http:" && loopback);
  } catch {
    return false;
  }
}

function errorInfo(error) {
  return {
    name: typeof error?.name === "string" ? error.name : null,
    code: typeof error?.code === "string" ? error.code : null,
    field: typeof error?.field === "string" ? error.field : null,
    status: Number.isInteger(error?.status) ? error.status : null,
  };
}

function outcome(overrides = {}) {
  return {
    status: "error",
    action: null,
    wrote: false,
    requests: 0,
    uid: null,
    href: null,
    fields: null,
    conflicts: [],
    applyLocal: false,
    writeRemote: null,
    missing: null,
    reason: null,
    baseETag: null,
    baseFields: null,
    fresh: null,
    attempt: null,
    ack: null,
    clearAttempt: false,
    put: null,
    error: null,
    ...overrides,
  };
}

// Run one manual sync pass for one sidecar object.
//
// Required options: endpoint, collection, sidecar, local.
// local is the normalized-field shape {title, notes, start, due, completion}.
// sidecar: {uid, href, baseETag, baseFields, attempt, ...} (other fields ignored).
// persistAttempt(attempt) MUST durably store the exact frozen attempt before the
// PUT; the runner awaits it and does not send if it fails.
// readInventory/writeVtodo may be injected; defaults are the real DAV adapter.
// One run uses at most 3 requests: initial inventory read, one PUT, one verify
// read. A pending sidecar.attempt is verified with one read and never retried.
export async function syncVtodo(options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  let collection;
  try {
    collection = canonicalCollectionUrl(opts.collection);
  } catch {
    return outcome({ reason: "invalid-collection" });
  }
  if (!endpointValid(opts.endpoint)) {
    return outcome({ reason: "invalid-endpoint" });
  }
  const sidecar = opts.sidecar;
  if (!sidecar || typeof sidecar !== "object" || Array.isArray(sidecar)) {
    return outcome({ reason: "invalid-sidecar" });
  }
  const { uid, href } = sidecar;
  if (typeof uid !== "string" || !uid || typeof href !== "string" || !href) {
    return outcome({ reason: "invalid-sidecar-identity" });
  }
  let expectedHref;
  try {
    expectedHref = validateWireHref(collection, href);
  } catch {
    return outcome({ reason: "non-canonical-href", uid, href });
  }
  if (!expectedHref) return outcome({ reason: "non-canonical-href", uid, href });

  let requests = 0;
  const readInventory = typeof opts.readInventory === "function"
    ? opts.readInventory
    : (args) => readVtodoReport({ ...args, mode: "inventory" });
  const writeVtodo = typeof opts.writeVtodo === "function" ? opts.writeVtodo : putVtodo;
  const identity = { collection, uid, href: expectedHref };
  const read = async () => {
    if (requests >= MAX_REQUESTS) throw new Error("CalDAV request budget exceeded");
    requests += 1;
    return readInventory({
      endpoint: opts.endpoint,
      collection,
      username: opts.username,
      password: opts.password,
      signal: opts.signal,
    });
  };

  const pendingAttempt = sidecar.attempt ?? null;
  if (pendingAttempt !== null) {
    if (typeof pendingAttempt !== "object" || Array.isArray(pendingAttempt)
      || pendingAttempt.uid !== uid || pendingAttempt.href !== expectedHref) {
      return outcome({
        status: "unverified", action: "recover", reason: "attempt-identity-mismatch",
        requests, uid, href: expectedHref,
        baseETag: sidecar.baseETag ?? null, baseFields: sidecar.baseFields ?? null,
      });
    }
    let report;
    try {
      report = await read();
    } catch (error) {
      return outcome({
        status: "unverified", action: "recover", reason: "inventory-read-failed",
        requests, uid, href: expectedHref,
        baseETag: sidecar.baseETag ?? null, baseFields: sidecar.baseFields ?? null,
        attempt: pendingAttempt, error: errorInfo(error),
      });
    }
    const target = resolveInventoryTarget(report, identity);
    let plan;
    try {
      plan = planAck({ attempt: pendingAttempt, fresh: freshForAck(target, identity) });
    } catch (error) {
      return outcome({
        status: "unverified", action: "recover", reason: "attempt-invalid",
        requests, uid, href: expectedHref,
        baseETag: sidecar.baseETag ?? null, baseFields: sidecar.baseFields ?? null,
        attempt: pendingAttempt, fresh: publicFresh(target, identity), error: errorInfo(error),
      });
    }
    const fresh = publicFresh(target, identity);
    if (plan.ack) {
      return outcome({
        status: "synced", action: "recover", wrote: false, requests, uid, href: expectedHref,
        fields: plan.freshFields, baseETag: plan.freshEtag, baseFields: plan.freshFields,
        fresh, attempt: pendingAttempt, ack: plan, clearAttempt: true,
      });
    }
    return outcome({
      status: plan.status === "divergent" ? "conflict" : plan.status === "missing" ? "missing" : "unverified",
      action: "recover", wrote: false, requests, uid, href: expectedHref,
      reason: plan.reason, baseETag: sidecar.baseETag ?? null, baseFields: sidecar.baseFields ?? null,
      missing: plan.status === "missing" ? "remote" : null,
      fresh, attempt: pendingAttempt, ack: plan, clearAttempt: false,
    });
  }

  const rawBase = sidecar.baseFields ?? null;
  const rawBaseETag = sidecar.baseETag ?? null;
  let baseFields = null;
  if (rawBase !== null) {
    if (!isStrongEtag(rawBaseETag)) {
      return outcome({ reason: "invalid-base-etag", requests, uid, href: expectedHref });
    }
    try {
      baseFields = normalizeFields(rawBase);
    } catch (error) {
      return outcome({
        status: "unsupported", reason: `invalid-base-fields:${error.field ?? "fields"}`,
        requests, uid, href: expectedHref,
      });
    }
  } else if (rawBaseETag !== null) {
    return outcome({ reason: "inconsistent-base", requests, uid, href: expectedHref });
  }

  let local;
  try {
    local = normalizeFields(opts.local);
  } catch (error) {
    return outcome({
      status: "unsupported", reason: `invalid-local-fields:${error.field ?? "fields"}`,
      requests, uid, href: expectedHref, baseETag: rawBaseETag, baseFields,
    });
  }

  let report;
  try {
    report = await read();
  } catch (error) {
    return outcome({
      status: "error", reason: "inventory-read-failed", requests, uid, href: expectedHref,
      baseETag: rawBaseETag, baseFields, error: errorInfo(error),
    });
  }
  const target = resolveInventoryTarget(report, identity);
  const fresh = publicFresh(target, identity);
  if (target.kind === "error") {
    return outcome({
      status: "error", reason: target.reason, requests, uid, href: expectedHref,
      baseETag: rawBaseETag, baseFields, fresh,
    });
  }
  const remoteFields = target.kind === "present" ? target.fields : null;
  const unsupportedReason = target.kind === "unsupported" ? target.reason : null;
  let decision;
  try {
    decision = reconcileVtodo({
      base: baseFields, local, remote: remoteFields, unsupported: unsupportedReason,
    });
  } catch (error) {
    return outcome({
      status: "error", reason: "reconcile-failed", requests, uid, href: expectedHref,
      baseETag: rawBaseETag, baseFields, fresh, error: errorInfo(error),
    });
  }

  if (decision.status === "unsupported" || decision.status === "conflict" || decision.status === "missing") {
    return outcome({
      status: decision.status, requests, uid, href: expectedHref,
      fields: decision.fields, conflicts: decision.conflicts,
      applyLocal: decision.applyLocal, writeRemote: decision.writeRemote,
      missing: decision.missing, reason: decision.reason,
      baseETag: rawBaseETag, baseFields, fresh,
    });
  }

  if (!decision.writeRemote) {
    return outcome({
      status: decision.status, requests, uid, href: expectedHref,
      fields: decision.fields, conflicts: decision.conflicts,
      applyLocal: decision.applyLocal, writeRemote: null,
      missing: decision.missing, reason: decision.reason,
      baseETag: target.kind === "present" ? target.etag : rawBaseETag,
      baseFields: target.kind === "present" ? decision.fields : baseFields,
      fresh,
    });
  }

  const mode = decision.writeRemote;
  if (mode === "update" && target.kind !== "present") {
    return outcome({
      status: "error", reason: "update-without-remote", requests, uid, href: expectedHref,
      baseETag: rawBaseETag, baseFields, fresh,
    });
  }
  if (mode === "create" && target.kind === "present") {
    return outcome({
      status: "error", reason: "create-with-remote", requests, uid, href: expectedHref,
      baseETag: rawBaseETag, baseFields, fresh,
    });
  }

  let calendarData;
  try {
    calendarData = fieldsToVtodo({
      uid,
      fields: decision.fields,
      source: mode === "update" ? target.item.calendarData : undefined,
      dtstamp: opts.dtstamp,
    });
  } catch (error) {
    return outcome({
      status: "unsupported", reason: `encode-failed:${error?.code ?? error?.field ?? error?.name ?? "unknown"}`,
      requests, uid, href: expectedHref,
      baseETag: rawBaseETag, baseFields, fresh, error: errorInfo(error),
    });
  }

  const attemptFields = normalizeFields(decision.fields);
  const attempt = Object.freeze({
    uid,
    href: expectedHref,
    body: calendarData,
    fields: Object.freeze({ ...attemptFields }),
    baseETag: mode === "update" ? target.etag : null,
    resultEtag: null,
  });
  if (typeof opts.persistAttempt !== "function") {
    return outcome({
      status: "error", reason: "persist-attempt-required", requests, uid, href: expectedHref,
      baseETag: rawBaseETag, baseFields, fresh,
    });
  }
  try {
    const saved = await opts.persistAttempt(attempt);
    if (saved === false) throw new Error("persistAttempt returned false");
  } catch (error) {
    return outcome({
      status: "error", reason: "persist-attempt-failed", requests, uid, href: expectedHref,
      baseETag: rawBaseETag, baseFields, fresh, error: errorInfo(error),
    });
  }

  if (requests >= MAX_REQUESTS) {
    return outcome({
      status: "error", reason: "request-budget-exceeded", requests, uid, href: expectedHref,
      baseETag: rawBaseETag, baseFields, fresh, attempt,
    });
  }
  requests += 1;
  let responseEtag = null;
  let resultKind;
  let putInfo;
  try {
    const result = await writeVtodo({
      endpoint: opts.endpoint,
      collection,
      href: expectedHref,
      calendarData: attempt.body,
      mode,
      etag: attempt.baseETag,
      username: opts.username,
      password: opts.password,
      signal: opts.signal,
    });
    responseEtag = isStrongEtag(result?.etag) ? result.etag : null;
    resultKind = "sent";
    putInfo = { status: resultKind, httpStatus: Number.isInteger(result?.status) ? result.status : null, etag: responseEtag };
  } catch (error) {
    const code = typeof error?.code === "string" ? error.code : null;
    if (code && PRE_SEND_CODES.has(code)) {
      return outcome({
        status: "error", action: mode, wrote: false, requests, uid, href: expectedHref,
        reason: `put-rejected:${code}`, baseETag: rawBaseETag, baseFields, fresh,
        attempt, clearAttempt: true, error: errorInfo(error),
      });
    }
    resultKind = code === "conflict" ? "conflict" : "lost";
    putInfo = { status: resultKind, httpStatus: Number.isInteger(error?.status) ? error.status : null, etag: null };
  }

  if (resultKind !== "lost" && opts.persistPutResult) {
    try {
      await opts.persistPutResult(putInfo);
    } catch (error) {
      return outcome({
        status: "unverified", action: mode, wrote: true, requests, uid, href: expectedHref,
        reason: "put-result-not-persisted", baseETag: rawBaseETag, baseFields, fresh,
        attempt, put: putInfo, clearAttempt: resultKind === "conflict", error: errorInfo(error),
      });
    }
  }

  let verifyReport;
  try {
    verifyReport = await read();
  } catch (error) {
    return outcome({
      status: resultKind === "conflict" ? "conflict" : "unverified", action: mode, wrote: true, requests, uid, href: expectedHref,
      reason: resultKind === "conflict" ? "precondition-failed" : "verification-read-failed", baseETag: rawBaseETag, baseFields, fresh,
      attempt, put: putInfo, clearAttempt: resultKind === "conflict", error: errorInfo(error),
    });
  }
  const verifiedTarget = resolveInventoryTarget(verifyReport, identity);
  const verifiedFresh = publicFresh(verifiedTarget, identity);
  if (resultKind === "conflict") {
    // 412 proves this conditional write was rejected. Never acknowledge it even
    // if the fresh fields happen to equal the attempt (planAck cannot represent
    // that distinction); clear only this rejected attempt and report the race.
    return outcome({
      status: "conflict", action: mode, wrote: true, requests, uid, href: expectedHref,
      reason: "precondition-failed", baseETag: rawBaseETag, baseFields,
      fresh: verifiedFresh, attempt, put: putInfo, clearAttempt: true,
      conflicts: [], fields: null, applyLocal: false, writeRemote: null,
    });
  }
  let plan;
  try {
    const ackAttempt = { ...attempt, resultEtag: resultKind === "sent" ? responseEtag : null };
    plan = planAck({ attempt: ackAttempt, fresh: freshForAck(verifiedTarget, identity) });
  } catch (error) {
    return outcome({
      status: "unverified", action: mode, wrote: true, requests, uid, href: expectedHref,
      reason: "ack-plan-failed", baseETag: rawBaseETag, baseFields, fresh: verifiedFresh,
      attempt, put: putInfo, clearAttempt: false, error: errorInfo(error),
    });
  }
  if (plan.ack) {
    return outcome({
      status: "synced", action: mode, wrote: true, requests, uid, href: expectedHref,
      fields: plan.freshFields, baseETag: plan.freshEtag, baseFields: plan.freshFields,
      fresh: verifiedFresh, attempt, ack: plan, clearAttempt: true, put: putInfo,
    });
  }
  const failStatus = plan.status === "divergent" ? "conflict"
    : plan.status === "missing" ? "missing" : "unverified";
  return outcome({
    status: failStatus, action: mode, wrote: true, requests, uid, href: expectedHref,
    reason: plan.reason, baseETag: rawBaseETag, baseFields, fresh: verifiedFresh,
    missing: plan.status === "missing" ? "remote" : null,
    attempt, ack: plan, clearAttempt: false, put: putInfo,
  });
}
