# Android Kotlin storage fixture

Scope: prepared-environment fixture evidence for #508. `NativeStoreTest`
exercises `NativeStore.kt` against a database created by the pinned Rust CLI,
using Robolectric's native SQLite; `LogicalClockTest` checks the HLC fixture.
This is not an app upgrade, not on-device acceptance and not a Keystore check;
the shipping app still opens the Rust store through UniFFI/JNA.

This directory intentionally keeps no bespoke runner. Preparation and the
focused command are the repository's existing ones, reproduced below so a
reviewer can rerun them from a clean checkout. They are one fail-closed shell
block: a nonzero exit from preparation or Gradle stops it before the report
check.

## What a clean checkout is missing

`android/app/src/main/java/uniffi/` and `android/app/src/main/jniLibs/` are
gitignored build products. A clean extraction contains neither. The generated
Kotlin bindings are what the compiler needs; the `liblists_core.so` files under
`jniLibs/` are the packaged native libraries the app loads at runtime, not a
compile input for these sources. Do not copy either from a warm worktree;
generate them from the source under test.

## Prepare, run and check

From the repository root:

```sh
set -eu
unset CARGO_TARGET_DIR
cargo build --locked --manifest-path core/Cargo.toml --example lists
./scripts/build-android.sh
oracle="$(pwd)/core/target/debug/examples/lists"
results="$(pwd)/android/app/build/test-results/testDebugUnitTest"
rm -rf "$results"
marker="$(mktemp)"
trap 'rm -f "$marker"' EXIT
(cd android && LISTS_RUST_READER="$oracle" ./gradlew --console=plain \
  --rerun-tasks testDebugUnitTest --tests '*LogicalClockTest' --tests '*NativeStoreTest')
python3 - "$results" "$marker" <<'PY'
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

if len(sys.argv) != 3:
    print("usage: verifier <test-results-dir> <freshness-marker>", file=sys.stderr)
    sys.exit(2)

results, marker = Path(sys.argv[1]), Path(sys.argv[2])
try:
    marker_mtime = marker.stat().st_mtime
except OSError as exc:
    print(f"FAIL: freshness marker: {exc}", file=sys.stderr)
    sys.exit(1)

pkg = "org.evsyukov.lists"
wanted = {
    "LogicalClockTest": "r167SyncStampsMatchRust",
    "NativeStoreTest": "r167RenameIsReadableByRustAndRollsBackOnProjectionFailure",
}
counters = ("tests", "skipped", "failures", "errors")
expected_counts = {"tests": 1, "skipped": 0, "failures": 0, "errors": 0}
contradictions = {"failure", "error", "skipped"}
failed = []

for name, case in wanted.items():
    path = results / f"TEST-{pkg}.{name}.xml"
    if not path.is_file():
        failed.append(f"{name}: missing report")
        continue
    if path.stat().st_mtime <= marker_mtime:
        failed.append(f"{name}: stale report")
        continue
    try:
        suite = ET.parse(path).getroot()
    except ET.ParseError as exc:
        failed.append(f"{name}: unreadable XML: {exc}")
        continue
    if suite.tag != "testsuite":
        failed.append(f"{name}: root is <{suite.tag}>, not <testsuite>")
        continue
    if suite.get("name") != f"{pkg}.{name}":
        failed.append(f"{name}: suite name {suite.get('name')!r}")
    missing = [key for key in counters if suite.get(key) is None]
    if missing:
        failed.append(f"{name}: missing counters {missing}")
    else:
        try:
            counts = {key: int(suite.get(key)) for key in counters}
        except ValueError:
            failed.append(f"{name}: non-integer counters")
        else:
            if counts != expected_counts:
                failed.append(f"{name}: unexpected counts {counts}")
    direct = [node for node in suite if node.tag == "testcase"]
    direct_ids = {id(node) for node in direct}
    nested_cases = [node for node in suite.iter("testcase") if id(node) not in direct_ids]
    nested_suites = [node for node in suite.iter("testsuite") if node is not suite]
    identity = (f"{pkg}.{name}", case)
    if nested_cases:
        failed.append(f"{name}: {len(nested_cases)} nested testcase element(s)")
    if nested_suites:
        failed.append(f"{name}: {len(nested_suites)} nested testsuite element(s)")
    if len(direct) != 1:
        failed.append(f"{name}: expected one direct testcase, found {len(direct)}")
    elif (direct[0].get("classname"), direct[0].get("name")) != identity:
        failed.append(
            f"{name}: testcase {direct[0].get('classname')!r}/"
            f"{direct[0].get('name')!r} != {identity[0]!r}/{identity[1]!r}"
        )
    bad = sorted({node.tag for node in suite.iter() if node.tag in contradictions})
    if bad:
        failed.append(f"{name}: contradictory elements {bad}")

for line in failed:
    print(f"FAIL: {line}", file=sys.stderr)
if failed:
    sys.exit(1)
print("PASS: two fresh reports with the expected cases and zero skips, failures or errors")
PY
```

`scripts/build-android.sh` is the preparation `make android` uses. It
cross-compiles `liblists_core.so` for each app ABI into
`android/app/src/main/jniLibs`, then builds the host library and generates the
Kotlin UniFFI bindings into `android/app/src/main/java/uniffi`. Export the SDK
root in the shell that runs the block (`export ANDROID_HOME=/path/to/sdk`): the
script sets it only for its own process, while Gradle reads it for a clean
extraction that has no gitignored `android/local.properties`. The script needs
an NDK (from `ANDROID_NDK_HOME`, else the newest under `$ANDROID_HOME/ndk`), the
Rust toolchain from `rust-toolchain.toml` with the `aarch64-linux-android` and
`x86_64-linux-android` targets, and `cargo-ndk`; Gradle needs the SDK platform
`platforms;android-36` and build tools `build-tools;36.0.0`, plus a JDK (the
wrapper finds Java through `JAVA_HOME` or `PATH`; CI uses JDK 21) and, when not
the default, `GRADLE_USER_HOME`. The script also reads
`LISTS_ANDROID_ABIS` to narrow the ABIs (default `arm64-v8a x86_64`). For the
bindings it builds the host library natively under `core/` and loads the
literal `core/target/debug/liblists_core.so` on Linux or
`core/target/debug/liblists_core.dylib` on Darwin. Both the `--manifest-path`
example build above and the script's `cargo build` inside `core/` must produce
native debug artifacts under `core/target/debug/` with no target-triple
directory: a target-dir redirected away from `core/target` breaks that path,
and any configured target, even an explicit host triple, inserts a target-triple
subdirectory. A target dir that resolves to the same `core/target` is fine; the
block unsets `CARGO_TARGET_DIR`.

`LISTS_RUST_READER` must be an absolute path to the `lists` example built above;
without it `NativeStoreTest` is skipped by `assumeTrue`, which the check rejects.
A warm worktree must not supply its previously generated bindings or old reports.

## Fail-closed check

The check runs only after `cargo build`, `scripts/build-android.sh` and Gradle
all exit zero. Each report must be newer than the freshness marker, be a
`<testsuite>` named for the expected class, contain exactly one direct
`<testcase>` child with the exact expected `classname` and `name`, carry exactly
`tests="1" skipped="0" failures="0" errors="0"`, and contain no nested
`testcase` or `testsuite` element and no `failure`, `error` or `skipped`
element. It uses explicit exit codes, not `assert`, because `PYTHONOPTIMIZE`
removes assertions.

## What this proves, and what it does not

It proves that on a Rust-created schema the Kotlin store renamed a Unicode task,
the Rust CLI read the result back, a refused projection left the task's title
register row unchanged, a schema-999 rename was refused and left that row
unchanged, and the HLC fixture matched. It does not prove a legacy-store upgrade
or migration, on-device behavior, Keystore handling, mixed clients or release
packaging.

Record the exact inputs with the evidence: the source tree object that was
extracted (a commit `HEAD` alone is not the run-input identity, because the
bindings and `jniLibs` are generated and ignored), the hashes of the generated
bindings, `jniLibs` and the Rust oracle, and both report files, plus the Gradle
`BUILD SUCCESSFUL` line. Raw output is kept outside the repository with the
review receipts.
