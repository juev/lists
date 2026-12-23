// Pure CalDAV reconciliation and durable-attempt ack planner.
// No clocks, retries, network, storage, DOM or side effects.

const FIELDS = ["title", "notes", "start", "due", "completion"];
const UTC_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{3}))?)?Z$/;
const APP_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const APP_MINUTE_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/;
const STRONG_ETAG_RE = /^"[\x21\x23-\x7e\x80-\xff]+"$/;
const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

const fail = (field, message) => {
  const error = new TypeError(message);
  error.field = field;
  return error;
};

const unsupportedText = (value) => {
  if (value === null || value === undefined || value === false || value === "") return null;
  if (typeof value === "string") return value;
  if (typeof value === "object") {
    if (typeof value.reason === "string" && value.reason) return value.reason;
    if (typeof value.skipped === "string" && value.skipped) return value.skipped;
    if (typeof value.code === "string" && value.code) return value.code;
  }
  return "unsupported";
};

function normalizeText(value, field) {
  if (value === null || value === undefined) return "";
  if (typeof value !== "string") throw fail(field, `${field} must be a string`);
  return value.replace(/\r\n?/g, "\n");
}

function normalizeOptionalText(value, field) {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") throw fail(field, `${field} must be null or a string`);
  return value;
}

// completion is one atomic field: null (open) or canonical whole-second UTC ISO.
// ".000Z" is the same instant as "Z" and normalizes to "Z". Nonzero fractional
// seconds are rejected rather than truncated, preserving wire precision.
function normalizeCompletion(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") throw fail("completion", "completion must be null or an exact UTC string");
  const match = UTC_RE.exec(value);
  if (!match) throw fail("completion", "completion must be an exact UTC string such as 2026-01-02T03:04:05Z");
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const secondText = match[6] ?? "00";
  const second = Number(secondText);
  const millis = match[7] ?? "000";
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) {
    throw fail("completion", "completion contains an out-of-range UTC component");
  }
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const monthDays = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (day < 1 || day > monthDays[month - 1]) {
    throw fail("completion", "completion contains an invalid UTC calendar date");
  }
  if (millis !== "000") {
    throw fail("completion", "completion fractional seconds are not supported; use whole UTC seconds");
  }
  return `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${secondText}Z`;
}

// Returns a fresh plain {title, notes, start, due, completion} object.
// Throws TypeError with .field for malformed values; callers stop that item.
export function normalizeFields(input) {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw fail(null, "task fields must be a plain object");
  }
  return {
    title: normalizeText(input.title, "title"),
    notes: normalizeText(input.notes, "notes"),
    start: normalizeOptionalText(input.start, "start"),
    due: normalizeOptionalText(input.due, "due"),
    completion: normalizeCompletion(input.completion),
  };
}

const emptyResult = (status, extra = {}) => ({
  status,
  fields: null,
  conflicts: [],
  applyLocal: false,
  writeRemote: null,
  missing: null,
  reason: null,
  ...extra,
});

const missingResult = (missing, reason) => emptyResult("missing", { missing, reason });

function validYmd(year, month, day) {
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const monthDays = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return year >= 1 && year <= 9999 && month >= 1 && month <= 12
    && day >= 1 && day <= monthDays[month - 1];
}

// start/due are either date-only (YYYY-MM-DD) or floating local minute time
// (YYYY-MM-DDTHH:MM), matching the narrow codec. Returns kind and value.
function parseAppMoment(value, field) {
  if (value === null) return null;
  const date = APP_DATE_RE.exec(value);
  if (date) {
    const [year, month, day] = date.slice(1).map(Number);
    if (!validYmd(year, month, day)) throw fail(field, `${field} is not a real calendar date`);
    return { kind: "date", value };
  }
  const minute = APP_MINUTE_RE.exec(value);
  if (minute) {
    const [year, month, day, hour, mins] = minute.slice(1).map(Number);
    if (!validYmd(year, month, day) || hour > 23 || mins > 59) {
      throw fail(field, `${field} is not a real local date and minute`);
    }
    return { kind: "datetime", value };
  }
  throw fail(field, `${field} must be YYYY-MM-DD or YYYY-MM-DDTHH:MM`);
}

// A final merged start/due pair must stay valid before any write: both values
// must use the same date kind and due must be later than start.
function datePairIssue(fields) {
  let start;
  let due;
  try {
    start = parseAppMoment(fields.start, "start");
    due = parseAppMoment(fields.due, "due");
  } catch (error) {
    return `invalid-${error.field ?? "date"}`;
  }
  if (!start || !due) return null;
  if (start.kind !== due.kind) return "mixed-date-kind";
  if (start.value > due.value) return "start-after-due";
  if (start.value === due.value) return "start-equals-due";
  return null;
}

// Preserve the local and remote interpretations of an invalid date pair and
// emit no apply/write, so neither side is overwritten.
function invalidDatePairResult(baseFields, localFields, remoteFields, issue) {
  return emptyResult("conflict", {
    conflicts: ["start", "due"].map((field) => ({
      field,
      base: baseFields ? baseFields[field] : null,
      local: localFields ? localFields[field] : null,
      remote: remoteFields ? remoteFields[field] : null,
    })),
    reason: `invalid-date-pair:${issue}`,
  });
}

// Three-way reconciliation of plain task fields.
// base is the last synced value (null for a new object); local and remote are the
// current sides (null when the object is absent from that side).
// Result:
//   status: "unchanged" | "merged" | "conflict" | "unsupported" | "missing"
//   fields: merged plain fields, or null when the item must stop
//   conflicts: [{field, base, local, remote}] for same-field conflicts
//   applyLocal: persist fields over local
//   writeRemote: "create" | "update" | null
//   missing: "local" | "remote" | "both" | null
export function reconcileVtodo({ base = null, local = null, remote = null, unsupported = null } = {}) {
  const blocked = unsupportedText(unsupported);
  if (blocked) return emptyResult("unsupported", { reason: blocked });

  const known = base !== null && base !== undefined;
  const hasLocal = local !== null && local !== undefined;
  const hasRemote = remote !== null && remote !== undefined;

  // Never infer deletion or recreate a known object that is absent on one side.
  if (known && (!hasLocal || !hasRemote)) {
    if (!hasLocal && !hasRemote) return missingResult("both", "known object missing on both sides");
    return hasLocal ? missingResult("remote", "known object missing on remote side")
      : missingResult("local", "known object missing on local side");
  }

  if (!hasLocal && !hasRemote) return missingResult("both", "object missing on both sides");

  let baseFields = null;
  let localFields = null;
  let remoteFields = null;
  try {
    if (known) baseFields = normalizeFields(base);
    if (hasLocal) localFields = normalizeFields(local);
    if (hasRemote) remoteFields = normalizeFields(remote);
  } catch (error) {
    return emptyResult("unsupported", { reason: `invalid-fields:${error.field ?? "fields"}` });
  }

  if (!known) {
    if (hasLocal && !hasRemote) {
      const issue = datePairIssue(localFields);
      if (issue) return invalidDatePairResult(null, localFields, null, issue);
      return {
        ...emptyResult("merged"),
        fields: localFields,
        applyLocal: false,
        writeRemote: "create",
      };
    }
    if (!hasLocal && hasRemote) {
      const issue = datePairIssue(remoteFields);
      if (issue) return invalidDatePairResult(null, null, remoteFields, issue);
      return {
        ...emptyResult("merged"),
        fields: remoteFields,
        applyLocal: true,
        writeRemote: null,
      };
    }
    const conflicts = [];
    for (const field of FIELDS) {
      if (localFields[field] !== remoteFields[field]) {
        conflicts.push({ field, base: null, local: localFields[field], remote: remoteFields[field] });
      }
    }
    if (conflicts.length) return emptyResult("conflict", { conflicts, reason: "same-field conflict" });
    const issue = datePairIssue(localFields);
    if (issue) return invalidDatePairResult(null, localFields, remoteFields, issue);
    return { ...emptyResult("unchanged"), fields: localFields };
  }

  const fields = {};
  const conflicts = [];
  let unchanged = true;
  for (const field of FIELDS) {
    const b = baseFields[field];
    const l = localFields[field];
    const r = remoteFields[field];
    if (b !== l || b !== r) unchanged = false;
    if (l === r) fields[field] = l; // unchanged or equal convergence
    else if (l === b) fields[field] = r; // remote-only change
    else if (r === b) fields[field] = l; // local-only change
    else conflicts.push({ field, base: b, local: l, remote: r });
  }

  if (conflicts.length) return emptyResult("conflict", { conflicts, reason: "same-field conflict" });

  const issue = datePairIssue(fields);
  if (issue) return invalidDatePairResult(baseFields, localFields, remoteFields, issue);

  const applyLocal = FIELDS.some((field) => fields[field] !== localFields[field]);
  const remoteDiffers = FIELDS.some((field) => fields[field] !== remoteFields[field]);
  return {
    ...emptyResult(unchanged ? "unchanged" : "merged"),
    fields,
    applyLocal,
    writeRemote: remoteDiffers ? "update" : null,
  };
}

const unverifiable = (reason) => ({
  ack: false, status: "unverifiable", reason,
  differingFields: [], freshFields: null, freshEtag: null, expectedEtag: null,
});

// Plans whether a persisted conditional-write attempt may be acknowledged from a
// fresh server read. This is a pure decision helper only: it does not read or
// modify the local sidecar and does not protect a local compare-and-set. The
// controller must re-read the current sidecar/attempt in the same atomic write
// that applies the acknowledgement, verify it still matches the acknowledged
// attempt/revision, and preserve newer dirty local revisions (advance only the
// verified remote baseline without clearing that newer edit's pending state).
//
// attempt: {uid, href, fields, baseETag, resultEtag}
//   fields: exact plain shape written by the attempt (normalized here)
//   baseETag: REQUIRED key, strong ETag used in If-Match, or explicit null for create
//   resultEtag: REQUIRED key, strong ETag returned by PUT, or explicit null for lost response
//   Missing keys are rejected rather than silently read as null/create/lost.
// fresh: null/{missing:true} when absent, else
//   {uid, href, etag, fields, unsupported? | skipped? | supported?:false}
// Result: {ack, status: "unchanged" | "divergent" | "missing" | "unverifiable",
//          reason, differingFields, freshFields, freshEtag, expectedEtag}
export function planAck({ attempt, fresh } = {}) {
  if (attempt === null || typeof attempt !== "object" || Array.isArray(attempt)) {
    throw fail(null, "attempt must be a plain object");
  }
  if (typeof attempt.uid !== "string" || !attempt.uid) throw fail("uid", "attempt.uid must be a non-empty string");
  if (typeof attempt.href !== "string" || !attempt.href) throw fail("href", "attempt.href must be a non-empty string");
  let expected;
  try {
    expected = normalizeFields(attempt.fields);
  } catch (error) {
    throw fail(error.field ?? "fields", `attempt.fields is invalid: ${error.message}`);
  }
  if (hasOwn(attempt, "baseEtag")) {
    throw fail("baseEtag", "attempt.baseEtag is not supported; use attempt.baseETag");
  }
  if (!hasOwn(attempt, "baseETag")) {
    throw fail("baseETag", "attempt.baseETag is required; use null for create");
  }
  if (!hasOwn(attempt, "resultEtag")) {
    throw fail("resultEtag", "attempt.resultEtag is required; use null for a lost response");
  }
  const baseETag = attempt.baseETag;
  const resultEtag = attempt.resultEtag;
  if (baseETag !== null && (typeof baseETag !== "string" || !STRONG_ETAG_RE.test(baseETag))) {
    throw fail("baseETag", "attempt.baseETag must be null or a strong quoted ETag");
  }
  if (resultEtag !== null && (typeof resultEtag !== "string" || !STRONG_ETAG_RE.test(resultEtag))) {
    throw fail("resultEtag", "attempt.resultEtag must be null or a strong quoted ETag");
  }

  if (fresh === null || fresh === undefined || typeof fresh !== "object"
    || fresh.missing === true || fresh.exists === false) {
    return {
      ack: false, status: "missing", reason: "fresh-item-missing",
      differingFields: [], freshFields: null, freshEtag: null, expectedEtag: resultEtag,
    };
  }
  // Evaluate each flag separately: unsupported:false must not mask skipped.
  const blocked = [
    unsupportedText(fresh.unsupported),
    unsupportedText(fresh.skipped),
    fresh.supported === false ? "unsupported" : null,
  ].filter(Boolean);
  if (blocked.length) return unverifiable(`fresh-item-unverifiable:${blocked.join(",")}`);
  if (typeof fresh.uid !== "string" || !fresh.uid
    || typeof fresh.href !== "string" || !fresh.href) {
    return unverifiable("fresh-identity-missing");
  }
  if (fresh.uid !== attempt.uid || fresh.href !== attempt.href) {
    return unverifiable("fresh-identity-mismatch");
  }
  if (fresh.fields === null || fresh.fields === undefined) return unverifiable("fresh-fields-missing");
  let freshFields;
  try {
    freshFields = normalizeFields(fresh.fields);
  } catch (error) {
    return unverifiable(`fresh-fields-invalid:${error.field ?? "fields"}`);
  }
  if (typeof fresh.etag !== "string" || !STRONG_ETAG_RE.test(fresh.etag)) {
    return unverifiable("fresh-revision-unavailable");
  }
  const differingFields = FIELDS.filter((field) => freshFields[field] !== expected[field]);
  if (differingFields.length) {
    return {
      ack: false, status: "divergent", reason: "fields-differ",
      differingFields, freshFields, freshEtag: fresh.etag, expectedEtag: resultEtag,
    };
  }
  // The fresh revision must have advanced past the base, even when the attempt
  // claims that the base ETag was returned as its result.
  if (baseETag !== null && fresh.etag === baseETag) {
    return {
      ack: false, status: "divergent", reason: "revision-not-advanced",
      differingFields: [], freshFields, freshEtag: fresh.etag, expectedEtag: resultEtag,
    };
  }
  if (resultEtag !== null && fresh.etag !== resultEtag) {
    return {
      ack: false, status: "divergent", reason: "newer-revision",
      differingFields: [], freshFields, freshEtag: fresh.etag, expectedEtag: resultEtag,
    };
  }
  return {
    ack: true, status: "unchanged", reason: null,
    differingFields: [], freshFields, freshEtag: fresh.etag, expectedEtag: resultEtag,
  };
}
