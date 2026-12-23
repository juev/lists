// Unit checks for the pure CalDAV reconciliation and ack planner.
// No browser, DAV server, storage, clocks or network.
import assert from "node:assert/strict";
import { normalizeFields, planAck, reconcileVtodo } from "../caldav-merge.mjs";

const task = (overrides = {}) => ({
  title: "Buy milk",
  notes: "Two cartons",
  start: null,
  due: "2026-12-31",
  completion: null,
  ...overrides,
});

function testNormalizeFailures() {
  for (const value of [
    "2026-01-02T03:04:05", "2026-01-02 03:04:05Z", "2026-01-02T03:04:05+00:00",
    "2026-02-30T00:00:00Z", "2026-13-01T00:00:00Z", "2025-02-29T00:00:00Z",
    "2026-01-02T03:04:05.100Z",
  ]) {
    assert.throws(() => normalizeFields(task({ completion: value })), /exact UTC|invalid UTC|out-of-range|whole UTC seconds/);
  }
  assert.throws(() => normalizeFields(task({ title: 42 })), /title must be a string/);
  assert.throws(() => normalizeFields(task({ due: 42 })), /due must be null or a string/);
}

function testMergeBasics() {
  const base = task();
  assert.deepEqual(reconcileVtodo({ base, local: base, remote: base }), {
    status: "unchanged", fields: base, conflicts: [], applyLocal: false,
    writeRemote: null, missing: null, reason: null,
  });

  const localTitle = task({ title: "Buy oat milk" });
  assert.deepEqual(reconcileVtodo({ base, local: localTitle, remote: base }), {
    status: "merged", fields: localTitle, conflicts: [], applyLocal: false,
    writeRemote: "update", missing: null, reason: null,
  });

  const remoteNotes = task({ notes: "Three cartons" });
  assert.deepEqual(reconcileVtodo({ base, local: base, remote: remoteNotes }), {
    status: "merged", fields: remoteNotes, conflicts: [], applyLocal: true,
    writeRemote: null, missing: null, reason: null,
  });

  const sameChange = task({ title: "Buy oat milk" });
  const converged = reconcileVtodo({ base, local: sameChange, remote: task({ title: "Buy oat milk" }) });
  assert.deepEqual(converged, {
    status: "merged", fields: sameChange, conflicts: [], applyLocal: false,
    writeRemote: null, missing: null, reason: null,
  });

  const disjoint = reconcileVtodo({
    base,
    local: task({ title: "Buy oat milk" }),
    remote: task({ notes: "Three cartons", start: "2026-12-30", due: "2027-01-02" }),
  });
  assert.deepEqual(disjoint, {
    status: "merged",
    fields: task({ title: "Buy oat milk", notes: "Three cartons", start: "2026-12-30", due: "2027-01-02" }),
    conflicts: [], applyLocal: true, writeRemote: "update", missing: null, reason: null,
  });
}

function testMergeConflicts() {
  const base = task();
  const conflict = reconcileVtodo({
    base,
    local: task({ title: "Local title", notes: "Local notes" }),
    remote: task({ title: "Remote title", notes: "Remote notes", due: "2027-01-03" }),
  });
  assert.equal(conflict.status, "conflict");
  assert.equal(conflict.fields, null, "conflicting items emit no overwrite value");
  assert.equal(conflict.applyLocal, false);
  assert.equal(conflict.writeRemote, null);
  assert.deepEqual(conflict.conflicts, [
    { field: "title", base: "Buy milk", local: "Local title", remote: "Remote title" },
    { field: "notes", base: "Two cartons", local: "Local notes", remote: "Remote notes" },
  ], "only actual same-field differences are conflicts; disjoint due stays merged");

  const dates = reconcileVtodo({
    base,
    local: task({ start: "2026-12-29", due: "2027-01-01" }),
    remote: task({ start: "2026-12-30", due: "2027-01-02" }),
  });
  assert.equal(dates.status, "conflict");
  assert.deepEqual(dates.conflicts, [
    { field: "start", base: null, local: "2026-12-29", remote: "2026-12-30" },
    { field: "due", base: "2026-12-31", local: "2027-01-01", remote: "2027-01-02" },
  ]);

  const completion = reconcileVtodo({
    base: task({ completion: "2026-01-01T10:00:00Z" }),
    local: task({ completion: null }),
    remote: task({ completion: "2026-01-01T11:00:00Z" }),
  });
  assert.equal(completion.status, "conflict");
  assert.deepEqual(completion.conflicts, [{
    field: "completion", base: "2026-01-01T10:00:00Z", local: null, remote: "2026-01-01T11:00:00Z",
  }]);
}

function testCompletionAtomicAndCanonical() {
  const base = task();
  const completed = reconcileVtodo({
    base,
    local: task({ completion: "2026-01-02T03:04:05Z" }),
    remote: base,
  });
  assert.deepEqual(completed.fields, task({ completion: "2026-01-02T03:04:05Z" }));
  assert.equal(completed.writeRemote, "update");
  assert.equal(completed.applyLocal, false);

  const equivalent = reconcileVtodo({
    base,
    local: task({ completion: "2026-01-02T03:04:05Z" }),
    remote: task({ completion: "2026-01-02T03:04:05.000Z" }),
  });
  assert.equal(equivalent.status, "merged");
  assert.deepEqual(equivalent.fields, task({ completion: "2026-01-02T03:04:05Z" }));
  assert.equal(equivalent.applyLocal, false);
  assert.equal(equivalent.writeRemote, null);

  const reopen = reconcileVtodo({
    base: task({ completion: "2026-01-02T03:04:05Z" }),
    local: task({ completion: null }),
    remote: task({ completion: "2026-01-02T03:04:05Z" }),
  });
  assert.equal(reopen.status, "merged");
  assert.equal(reopen.fields.completion, null);
  assert.equal(reopen.writeRemote, "update");

  const fractional = {
    base,
    local: task({ completion: "2026-01-02T03:04:05.100Z" }),
    remote: task({ completion: "2026-01-02T03:04:05.200Z" }),
  };
  assert.throws(() => normalizeFields(fractional.local), /whole UTC seconds/,
    "nonzero fractional seconds are rejected instead of losing precision");
  const rejected = reconcileVtodo(fractional);
  assert.equal(rejected.status, "unsupported");
  assert.equal(rejected.reason, "invalid-fields:completion");
  assert.equal(rejected.writeRemote, null);
}

function testMergedDatePairValidation() {
  const base = task({ start: "2026-12-28", due: "2026-12-31" });

  const startAfterDue = reconcileVtodo({
    base,
    local: { ...base, start: "2027-01-05" },
    remote: { ...base, due: "2027-01-01" },
  });
  assert.equal(startAfterDue.status, "conflict");
  assert.equal(startAfterDue.reason, "invalid-date-pair:start-after-due");
  assert.equal(startAfterDue.fields, null);
  assert.equal(startAfterDue.applyLocal, false);
  assert.equal(startAfterDue.writeRemote, null, "invalid merged pair emits no write");
  assert.deepEqual(startAfterDue.conflicts, [
    { field: "start", base: "2026-12-28", local: "2027-01-05", remote: "2026-12-28" },
    { field: "due", base: "2026-12-31", local: "2026-12-31", remote: "2027-01-01" },
  ], "both local and remote interpretations are preserved");

  const mixedKind = reconcileVtodo({
    base,
    local: { ...base, start: "2026-12-29T09:00" },
    remote: base,
  });
  assert.equal(mixedKind.status, "conflict");
  assert.equal(mixedKind.reason, "invalid-date-pair:mixed-date-kind");
  assert.equal(mixedKind.fields, null);
  assert.equal(mixedKind.writeRemote, null);
  assert.deepEqual(mixedKind.conflicts.map((entry) => entry.field), ["start", "due"]);

  const createInvalid = reconcileVtodo({
    base: null,
    local: task({ start: "2026-12-31T10:00", due: "2026-12-31" }),
  });
  assert.equal(createInvalid.status, "conflict");
  assert.equal(createInvalid.reason, "invalid-date-pair:mixed-date-kind");
  assert.equal(createInvalid.writeRemote, null, "invalid new date pair is not created");
  const sameDay = reconcileVtodo({ base: null, local: task({ start: "2026-01-05", due: "2026-01-05" }), remote: null });
  assert.equal(sameDay.writeRemote, null, "CalDAV requires DUE to be later than DTSTART");
  assert.equal(createInvalid.applyLocal, false);
}

function testMissingAndUnsupported() {
  const base = task();
  const remoteMissing = reconcileVtodo({ base, local: task({ title: "Edited" }), remote: null });
  assert.deepEqual(remoteMissing, {
    status: "missing", fields: null, conflicts: [], applyLocal: false,
    writeRemote: null, missing: "remote", reason: "known object missing on remote side",
  });
  const localMissing = reconcileVtodo({ base, local: null, remote: task({ notes: "Remote edit" }) });
  assert.equal(localMissing.status, "missing");
  assert.equal(localMissing.missing, "local");
  assert.equal(localMissing.fields, null);
  assert.equal(localMissing.writeRemote, null);
  const bothMissing = reconcileVtodo({ base, local: null, remote: null });
  assert.equal(bothMissing.status, "missing");
  assert.equal(bothMissing.missing, "both");

  const newLocal = reconcileVtodo({ base: null, local: task(), remote: null });
  assert.deepEqual(newLocal, {
    status: "merged", fields: task(), conflicts: [], applyLocal: false,
    writeRemote: "create", missing: null, reason: null,
  });

  for (const unsupported of ["X-LISTS-STATE", "recurrence", { reason: "attachments" }, { skipped: "duplicate-uid" }]) {
    const stopped = reconcileVtodo({ base, local: task({ title: "Changed" }), remote: base, unsupported });
    assert.equal(stopped.status, "unsupported");
    assert.equal(stopped.fields, null);
    assert.equal(stopped.applyLocal, false);
    assert.equal(stopped.writeRemote, null);
    assert.ok(stopped.reason);
  }
  const invalid = reconcileVtodo({ base, local: task({ completion: "not-a-utc" }), remote: base });
  assert.equal(invalid.status, "unsupported");
  assert.equal(invalid.reason, "invalid-fields:completion");
}

const attempt = (overrides = {}) => ({
  uid: "lists-task-1",
  href: "/cal/tasks/task-1.ics",
  fields: task(),
  baseETag: "\"e1\"",
  resultEtag: "\"e2\"",
  ...overrides,
});
const fresh = (overrides = {}) => ({
  uid: "lists-task-1",
  href: "/cal/tasks/task-1.ics",
  etag: "\"e2\"",
  fields: task(),
  ...overrides,
});

function testAckExactAndNormalized() {
  const matched = planAck({ attempt: attempt(), fresh: fresh() });
  assert.equal(matched.ack, true);
  assert.equal(matched.status, "unchanged");
  assert.equal(matched.reason, null);
  assert.deepEqual(matched.differingFields, []);

  const normalized = planAck({
    attempt: attempt({ fields: task({ notes: "line one\nline two", completion: "2026-01-02T03:04:05Z" }) }),
    fresh: fresh({
      fields: task({ notes: "line one\r\nline two", completion: "2026-01-02T03:04:05.000Z" }),
    }),
  });
  assert.equal(normalized.ack, true, "normalized fields and equivalent UTC spelling match");
  assert.equal(normalized.status, "unchanged");
}

function testAckDivergenceAndRevisions() {
  const edited = planAck({
    attempt: attempt(),
    fresh: fresh({ etag: "\"e3\"", fields: task({ title: "Edited by another device" }) }),
  });
  assert.equal(edited.ack, false);
  assert.equal(edited.status, "divergent");
  assert.equal(edited.reason, "fields-differ");
  assert.deepEqual(edited.differingFields, ["title"]);
  assert.equal(edited.freshFields.title, "Edited by another device");
  assert.equal(edited.freshEtag, "\"e3\"");

  const newer = planAck({ attempt: attempt(), fresh: fresh({ etag: "\"e3\"" }) });
  assert.equal(newer.ack, false);
  assert.equal(newer.status, "divergent");
  assert.equal(newer.reason, "newer-revision");
  assert.deepEqual(newer.differingFields, []);
  assert.equal(newer.expectedEtag, "\"e2\"");
  assert.equal(newer.freshEtag, "\"e3\"");

  const lostResponse = planAck({
    attempt: attempt({ resultEtag: null }),
    fresh: fresh({ etag: "\"e2\"" }),
  });
  assert.equal(lostResponse.ack, true, "fields matching a fresh new revision ack a lost response");
  assert.equal(lostResponse.status, "unchanged");

  const stillBase = planAck({
    attempt: attempt({ resultEtag: null }),
    fresh: fresh({ etag: "\"e1\"" }),
  });
  assert.equal(stillBase.ack, false);
  assert.equal(stillBase.status, "divergent");
  assert.equal(stillBase.reason, "revision-not-advanced");

  const created = planAck({
    attempt: attempt({ baseETag: null, resultEtag: null }),
    fresh: fresh({ etag: "\"e1\"" }),
  });
  assert.equal(created.ack, true);

  const baseEchoedAsResult = planAck({
    attempt: attempt({ baseETag: "\"e1\"", resultEtag: "\"e1\"" }),
    fresh: fresh({ etag: "\"e1\"" }),
  });
  assert.equal(baseEchoedAsResult.ack, false, "fresh still at base is never acknowledged");
  assert.equal(baseEchoedAsResult.status, "divergent");
  assert.equal(baseEchoedAsResult.reason, "revision-not-advanced");

  const completion = planAck({
    attempt: attempt({ fields: task({ completion: "2026-01-02T03:04:05Z" }) }),
    fresh: fresh({ fields: task({ completion: "2026-01-02T03:04:06Z" }) }),
  });
  assert.equal(completion.ack, false);
  assert.equal(completion.status, "divergent");
  assert.deepEqual(completion.differingFields, ["completion"]);
}

function testAckMissingAndUnverifiable() {
  const absent = planAck({ attempt: attempt(), fresh: null });
  assert.equal(absent.ack, false);
  assert.equal(absent.status, "missing");
  assert.equal(absent.reason, "fresh-item-missing");

  assert.equal(planAck({ attempt: attempt(), fresh: { missing: true } }).status, "missing");

  const unsupported = planAck({
    attempt: attempt(),
    fresh: fresh({ fields: null, unsupported: "attachments" }),
  });
  assert.equal(unsupported.ack, false);
  assert.equal(unsupported.status, "unverifiable");
  assert.match(unsupported.reason, /attachments/);

  const skipped = planAck({ attempt: attempt(), fresh: fresh({ skipped: "duplicate-uid" }) });
  assert.equal(skipped.ack, false);
  assert.equal(skipped.status, "unverifiable");

  const maskedSkipped = planAck({
    attempt: attempt(),
    fresh: fresh({ unsupported: false, skipped: "duplicate-href" }),
  });
  assert.equal(maskedSkipped.ack, false, "unsupported:false does not mask skipped duplicate href");
  assert.equal(maskedSkipped.status, "unverifiable");
  assert.match(maskedSkipped.reason, /duplicate-href/);

  const flagged = planAck({ attempt: attempt(), fresh: fresh({ supported: false }) });
  assert.equal(flagged.ack, false);
  assert.equal(flagged.status, "unverifiable");
  assert.match(flagged.reason, /unsupported/);

  const weakFresh = planAck({ attempt: attempt(), fresh: fresh({ etag: "W/\"e2\"" }) });
  assert.equal(weakFresh.ack, false);
  assert.equal(weakFresh.status, "unverifiable");
  assert.equal(weakFresh.reason, "fresh-revision-unavailable");

  const malformed = planAck({
    attempt: attempt(),
    fresh: fresh({ fields: task({ completion: "not-a-utc" }) }),
  });
  assert.equal(malformed.ack, false);
  assert.equal(malformed.status, "unverifiable");
  assert.match(malformed.reason, /completion/);

  const wrongUid = planAck({ attempt: attempt(), fresh: fresh({ uid: "other-uid" }) });
  assert.equal(wrongUid.ack, false);
  assert.equal(wrongUid.status, "unverifiable");
  assert.equal(wrongUid.reason, "fresh-identity-mismatch");

  const wrongHref = planAck({ attempt: attempt(), fresh: fresh({ href: "/cal/tasks/other.ics" }) });
  assert.equal(wrongHref.status, "unverifiable");

  const noEtag = planAck({ attempt: attempt(), fresh: fresh({ etag: null }) });
  assert.equal(noEtag.ack, false);
  assert.equal(noEtag.status, "unverifiable");
  assert.equal(noEtag.reason, "fresh-revision-unavailable");

  assert.throws(() => planAck({ attempt: attempt({ fields: task({ completion: "bad" }) }), fresh: fresh() }),
    /attempt\.fields is invalid/);
  assert.throws(() => planAck({ attempt: attempt({ resultEtag: "weak" }), fresh: fresh() }),
    /strong quoted ETag/);

  const omittedBase = attempt();
  delete omittedBase.baseETag;
  assert.throws(() => planAck({ attempt: omittedBase, fresh: fresh() }),
    /attempt\.baseETag is required/, "omitted baseETag must not silently mean create");
  const omittedResult = attempt();
  delete omittedResult.resultEtag;
  assert.throws(() => planAck({ attempt: omittedResult, fresh: fresh() }),
    /attempt\.resultEtag is required/, "omitted resultEtag must not silently mean lost response");
  assert.throws(() => planAck({ attempt: attempt({ baseEtag: "\"e1\"" }), fresh: fresh() }),
    /attempt\.baseEtag is not supported; use attempt\.baseETag/,
    "old baseEtag spelling is rejected rather than read as a second source");

  const fractionalFresh = planAck({
    attempt: attempt(),
    fresh: fresh({ fields: task({ completion: "2026-01-02T03:04:05.100Z" }) }),
  });
  assert.equal(fractionalFresh.ack, false);
  assert.equal(fractionalFresh.status, "unverifiable");
  assert.match(fractionalFresh.reason, /completion/);
}

function main() {
  // Keep the first normalize case separate from the invalid-date throw check.
  assert.deepEqual(normalizeFields(task({
    title: "One\r\ntwo\rthree",
    notes: "a\r\nb",
    completion: "2026-01-02T03:04Z",
  })), task({
    title: "One\ntwo\nthree",
    notes: "a\nb",
    completion: "2026-01-02T03:04:00Z",
  }));
  console.log("PASS normalize");
  testNormalizeFailures();
  console.log("PASS normalize failures");
  testMergeBasics();
  console.log("PASS merge unchanged/one-sided/equal/disjoint");
  testMergeConflicts();
  console.log("PASS merge same-field conflicts and competing dates/completion");
  testMergedDatePairValidation();
  console.log("PASS merged date pair rejects start-after-due and mixed kinds without writes");
  testCompletionAtomicAndCanonical();
  console.log("PASS completion atomic and canonical equality");
  testMissingAndUnsupported();
  console.log("PASS missing known objects, new create and unsupported stop");
  testAckExactAndNormalized();
  console.log("PASS ack exact/normalized match");
  testAckDivergenceAndRevisions();
  console.log("PASS ack new edit, newer revision, lost response and completion divergence");
  testAckMissingAndUnverifiable();
  console.log("PASS ack missing and unverifiable");
  console.log("ALL CHECKS PASSED");
}

main();
