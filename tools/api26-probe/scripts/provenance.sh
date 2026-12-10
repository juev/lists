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
#
# #509 introduces the two Kotlin sources, so the pinned base need not track them. That case is
# attested as an absence read from the base tree, never as an empty base blob and never as a
# copy of the head; a base that does track a file must supply its exact, non-empty bytes.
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
# instead of trusting the printed digest. A missing base byte is a gate failure unless the
# pinned base tree itself has no entry for the path.
#
# `git ls-tree` is what answers presence. `git show <commit>:<path>` exits 128 both for a path
# the commit does not track and for a broken object or an unreadable tree, so it cannot tell an
# absent file from a failed lookup. An empty listing is the first case; a non-zero status is
# the second and fails the run instead of being read as absence.
base_root="$OUT/base"
mkdir -p "$base_root/$src" "$base_root/core/src"

# Copies the base version of $1 out of $PR_BASE into $2. Exit 0 means the destination holds
# the exact non-empty base bytes whose git blob id is the tree entry's; exit 10 means the
# pinned base does not track the path and nothing was written; any lookup or read error exits
# through fail(). A partial or empty read is never published as a base digest.
base_entry() {
    local path=$1 destination=$2 listing meta mode type blob tmp size
    if ! listing="$(git ls-tree "$PR_BASE" -- "$path")"; then
        fail "$path: the base tree of $PR_BASE could not be read"
    fi
    if [ -z "$listing" ]; then
        return 10
    fi
    meta="${listing%%$'\t'*}"
    mode="${meta%% *}"
    type="${meta#* }"
    type="${type%% *}"
    blob="${meta##* }"
    case "$mode $type" in
        "100644 blob" | "100755 blob") ;;
        *) fail "$path: the base entry is $mode $type, not a regular file" ;;
    esac
    case "$blob" in
        [0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]*) ;;
        *) fail "$path: the base entry names no blob: $meta" ;;
    esac
    tmp="$destination.tmp"
    rm -f "$tmp"
    if ! git cat-file blob "$blob" > "$tmp"; then
        rm -f "$tmp"
        fail "$path: the base blob $blob is unreadable"
    fi
    size="$(wc -c < "$tmp")"
    if [ "$size" -eq 0 ]; then
        rm -f "$tmp"
        fail "$path: the base blob $blob is empty"
    fi
    if [ "$(git hash-object "$tmp")" != "$blob" ]; then
        rm -f "$tmp"
        fail "$path: the copied base bytes are not the base blob $blob"
    fi
    mv -f "$tmp" "$destination"
}

absent_sources=""
for file in NativeStore.kt LogicalClock.kt; do
    status=0
    base_entry "$src/$file" "$base_root/$src/$file" || status=$?
    case "$status" in
        0) ;;
        10) absent_sources="$absent_sources $file" ;;
        *) fail "$file: the base version of $PR_BASE could not be taken (status $status)" ;;
    esac
done
status=0
base_entry core/src/db.rs "$base_root/core/src/db.rs" || status=$?
case "$status" in
    0) ;;
    10) fail "core/src/db.rs: the base $PR_BASE does not track this contract file" ;;
    *) fail "core/src/db.rs: the base version of $PR_BASE could not be taken (status $status)" ;;
esac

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
        [ "$head_sha" = "$copy_sha" ] ||
            fail "$file: the copy the probe compiles differs from the head"
        case " $absent_sources " in
        *" $file "*)
            # The pinned base does not track this file, which #509 adds to the tree. The line
            # records that answer from `git ls-tree` on $PR_BASE taken here, not a digest of
            # emptiness and not the head's bytes: there is no base version to hash.
            printf '%s head_sha256=%s copy_sha256=%s base_absent=1 base_commit=%s git_blob=%s bytes=%s\n' \
                "$file" "$head_sha" "$copy_sha" "$PR_BASE" \
                "$(git hash-object "$src/$file")" "$(wc -c < "$src/$file")"
            ;;
        *)
            base_sha="$(sha256sum "$base_root/$src/$file" | cut -d' ' -f1)"
            printf '%s head_sha256=%s copy_sha256=%s base_sha256=%s git_blob=%s bytes=%s\n' \
                "$file" "$head_sha" "$copy_sha" "$base_sha" \
                "$(git hash-object "$src/$file")" "$(wc -c < "$src/$file")"
            ;;
        esac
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
