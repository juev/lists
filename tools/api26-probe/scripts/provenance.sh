#!/usr/bin/env bash
# Takes the two sources of the storage contract from the checkout under test and attests the
# three things a receipt needs to be about the right bytes:
#
#   * checkout == the pull request head, and that head differs from the base and from the
#     synthetic merge commit GitHub would otherwise check out;
#   * each Kotlin source has the same sha256 as the copy inside the probe module, so the bytes
#     Gradle compiles are exactly the bytes in the receipt;
#   * the head, the base and the fixture-writer template are recorded by hash. Nothing here
#     names a commit or a hash: whatever the head holds is what gets compiled.
set -euo pipefail

PROBE="${PROBE:-tools/api26-probe}"
OUT="${OUT:?OUT must be set}"
PR_HEAD="${CANDIDATE_SHA:?CANDIDATE_SHA must be the pull request head sha}"
PR_BASE="${PR_BASE_SHA:?PR_BASE_SHA must be the pull request base sha}"
PR_NUMBER="${PR_NUMBER:?PR_NUMBER must be set}"
src=android/app/src/main/java/org/evsyukov/lists
dst="$PROBE/app/src/main/java/org/evsyukov/lists"

fail() {
    echo "provenance: $*" >&2
    exit 1
}

[ "$PR_NUMBER" = "509" ] || fail "pull request $PR_NUMBER is not the explicit draft #509 target"
[ "$PR_HEAD" != "$PR_BASE" ] || fail "the head and the base are the same commit"
case "$PR_HEAD" in [0-9a-f][0-9a-f]*) ;; *) fail "not a sha: $PR_HEAD" ;; esac

checkout="$(git rev-parse HEAD)"
[ "$checkout" = "$PR_HEAD" ] || fail "checked out $checkout, not the pull request head $PR_HEAD"

# A `pull_request` event checks out a synthetic merge of the head into the base unless a ref is
# given. That commit is not the candidate; refusing it here keeps the two identities apart.
merge_candidate="${GITHUB_SHA:-none}"
if [ "$merge_candidate" != "none" ]; then
    [ "$merge_candidate" != "$checkout" ] ||
        fail "checked out the synthetic merge commit $merge_candidate instead of the head"
fi

# The base version of each file is part of the attestation. A base that moved after the branch
# was cut need not be an ancestor, so the object is fetched when the checkout does not have it.
if ! git cat-file -e "$PR_BASE^{commit}" 2>/dev/null; then
    git fetch --no-tags --depth=1 origin "$PR_BASE" >/dev/null 2>&1 ||
        fail "the base commit $PR_BASE is not in the checkout and could not be fetched"
fi
git cat-file -e "$PR_BASE^{commit}" 2>/dev/null || fail "the base commit $PR_BASE is missing"

mkdir -p "$OUT" "$dst"
for file in NativeStore.kt LogicalClock.kt; do
    cp "$src/$file" "$dst/$file"
done

# The base version of every digest-bearing source is copied out of the base commit and
# published next to provenance.txt, so the gate recomputes base_sha256 from these bytes
# instead of trusting the printed digest. A missing base byte is a gate failure.
base_root="$OUT/base"
mkdir -p "$base_root/$src" "$base_root/core/src"
for file in NativeStore.kt LogicalClock.kt; do
    git show "$PR_BASE:$src/$file" > "$base_root/$src/$file"
done
git show "$PR_BASE:core/src/db.rs" > "$base_root/core/src/db.rs"

# The probe's call site is the unchanged contract: `rename(id, title, now)` on a single file.
grep -q 'fun rename(' "$dst/NativeStore.kt" || fail "the head has no rename contract"
grep -q 'class LogicalClock' "$dst/LogicalClock.kt" || fail "the head has no LogicalClock"

{
    echo "checkout=$checkout"
    echo "pr_head=$PR_HEAD"
    echo "pr_base=$PR_BASE"
    echo "pr_number=$PR_NUMBER"
    echo "merge_candidate=$merge_candidate"
    echo "run=${GITHUB_RUN_ID:-local}"
    for file in NativeStore.kt LogicalClock.kt; do
        head_sha="$(sha256sum "$src/$file" | cut -d' ' -f1)"
        copy_sha="$(sha256sum "$dst/$file" | cut -d' ' -f1)"
        base_sha="$(sha256sum "$base_root/$src/$file" | cut -d' ' -f1)"
        [ "$head_sha" = "$copy_sha" ] ||
            fail "$file: the copy the probe compiles differs from the head"
        printf '%s head_sha256=%s copy_sha256=%s base_sha256=%s git_blob=%s bytes=%s\n' \
            "$file" "$head_sha" "$copy_sha" "$base_sha" \
            "$(git hash-object "$src/$file")" "$(wc -c < "$src/$file")"
    done
    printf '%s head_sha256=%s base_sha256=%s git_blob=%s\n' "core/src/db.rs" \
        "$(sha256sum core/src/db.rs | cut -d' ' -f1)" \
        "$(sha256sum "$base_root/core/src/db.rs" | cut -d' ' -f1)" \
        "$(git hash-object core/src/db.rs)"
    printf '%s template_sha256=%s\n' "$PROBE/api26_fixtures.rs" \
        "$(sha256sum "$PROBE/api26_fixtures.rs" | cut -d' ' -f1)"
} | tee "$OUT/provenance.txt"

# A worktree that differs from its commit would describe different bytes. Copies inside the
# probe module are ignored, so only the attested sources can fail this.
changed="$(git status --porcelain -- "$src" "$PROBE" core/src/db.rs)"
[ -z "$changed" ] || fail "the attested paths differ from the checkout: $changed"
