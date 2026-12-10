# Swift S7a: R165 title collation (#508)

**Verdict: pending native comparison.** The experiment is pinned to Rust source
`3f076b039b7144884400875e4ca0c72608b7513d` (tree
`99d26a6ecf522bb188faf5abd063a78ae23e32a4`). It does not change the apps,
CI, or the R165 contract.

The candidate is Foundation `String.compare` with `.caseInsensitive` and
`Locale(identifier: "root")`, not the user's locale, `.diacriticInsensitive`,
or a lowercase key. The oracle calls `Store.tasks(Scope::List { … })` with
`SortMode::Title`, i.e. the real `lists_title` SQLite collation (Rust ICU4X
secondary strength). Only open top-level tasks of one named list are in scope.

The fixture extends the 25 synthetic titles in [the Go probe](../check.py) to 36:
case variants, plain/accented letters, NFC/NFD and exact duplicates, mixed
scripts, and emoji. The Rust example uses a fresh disposable store per layout,
a fixed reference time, fixed ASCII task IDs and unique positions. No task is
settled; the final SQL ID fallback is not needed with unique positions. The
manual read must reproduce each layout exactly, including the original code
points. The two layouts are exact reversals. For each of the 630 pairs, a
strict title order must remain unchanged in both layouts; a title tie must
follow the layout in both. This catches an accidental tie or lost tie even if
one complete ID order happens to match. The checker also compares both complete
ID orders. It does not use Unicode equality to match row identity.

## Reproduce after review on a GitHub-hosted macOS runner

From a checkout of the reviewed experiment tree with the repository's pinned
Rust toolchain and Xcode available:

```bash
set -euo pipefail
probe=docs/research/platform-native/collation/swift
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
sw_vers
xcrun swiftc --version
rustc --version
git rev-parse HEAD HEAD^{tree}
python3 "$probe/check.py" --self-test
cargo build --locked --manifest-path core/Cargo.toml --example list-title-oracle --target-dir "$out/target"
xcrun swiftc "$probe/candidate.swift" -o "$out/swift-title"
python3 "$probe/check.py" "$out/target/debug/examples/list-title-oracle" "$out/swift-title"
```

Retain the environment, checkout SHA/tree, output and exit status. Exit `1`
means **mismatch: do not use the candidate for R165**; the checker prints the
exact orders and differing pair relations. Exit `2` is a setup or oracle
validation error, not a comparison result. Exit `0` from the native invocation
means only that this finite corpus matched. It is necessary evidence, not
proof of full Unicode compatibility or permission to replace the current
implementation.

The local Python self-test passed (`0`): it accepted a matching synthetic
order, rejected a strict inversion, false tie, lost tie and rewritten code
points, and the native entry point refused Linux (`2`). Neither the native
Swift candidate nor the Rust example has been built or executed for this
comparison. No Swift/Rust differences are claimed yet.
