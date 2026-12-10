#!/bin/bash
# Research only: run from the reviewed tree on GitHub-hosted arm64 macOS.
set -Eeuo pipefail

setup_error() { printf 'SETUP ERROR (no parity result): %s\n' "$*" >&2; exit 2; }
trap 'setup_error "line $LINENO (status $?)"' ERR
[[ $# == 1 && $1 =~ ^[0-9a-f]{40}$ ]] || setup_error 'usage: run.sh REVIEWED_TREE_OID'
[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted &&
   $(uname -s) == Darwin && $(uname -m) == arm64 ]] || setup_error 'requires GitHub-hosted arm64 macOS'

base=914d9c32b9b0dd8451279b7dd87bec03b03e7056
base_tree=5f956f7e2773727b49cd3352789bdfbbbbde824e
probe=docs/research/platform-native/collation/swift-icu
cd "$(git rev-parse --show-toplevel)"
[[ $(git rev-parse 'HEAD^{tree}') == "$1" ]] || setup_error 'checkout tree differs from reviewed tree'
[[ $(git rev-parse "$base^{tree}") == "$base_tree" ]] || setup_error 'Rust base tree unavailable or wrong'
git diff --quiet HEAD -- || setup_error 'tracked checkout differs from HEAD'
git diff --quiet "$base" HEAD -- . ":(exclude)$probe" || setup_error 'checkout changes other than this probe'
probe="$PWD/$probe"

out=$(mktemp -d "${RUNNER_TEMP:?}/r165-icu.XXXXXX")
printf 'Evidence directory: %s\n' "$out"
printf 'Runner image: %s %s\n' "${ImageOS:-unknown}" "${ImageVersion:-unknown}"
sw_vers
xcodebuild -version
xcrun --sdk macosx --show-sdk-version
xcrun swiftc --version
xcrun clang --version
python3 --version
git rev-parse HEAD 'HEAD^{tree}'
printf 'Rust oracle base: %s %s\n' "$base" "$base_tree"
export MACOSX_DEPLOYMENT_TARGET=14.0 PYTHONDONTWRITEBYTECODE=1
sdk=$(xcrun --sdk macosx --show-sdk-path)
export SDKROOT="$sdk"
unset CPATH C_INCLUDE_PATH CPLUS_INCLUDE_PATH LIBRARY_PATH
unset DYLD_LIBRARY_PATH DYLD_FALLBACK_LIBRARY_PATH DYLD_INSERT_LIBRARIES ICU_DATA
python3 "$probe/check_icu.py" --self-test

release='release-79.1rc'
icu_commit=c4eb46bbb0da3b06ed1f6975babddd593ce4514e
archive=icu4c-79.1rc-sources.tgz
printf 'ICU4C input: %s (%s)\n' "$release" "$icu_commit"
curl -fLSs --retry 3 --max-time 180 \
    "https://github.com/unicode-org/icu/releases/download/$release/$archive" -o "$out/$archive"
(
    cd "$out"
    printf '%s  %s\n' 9d9891c0e753801d4fb640d1bfd2310b318d267bd47b8e7461e39d547bbb3146 "$archive" |
        shasum -a 256 -c -
    tar -xzf "$archive" icu/source
)
source_dir="$out/icu/source"
build="$out/icu-build"
mkdir -p "$out/repacked" "$out/repacked-extract" "$out/stock-extract" "$out/replace/coll"
configure_icu() (
    mkdir "$1"
    cd "$1"
    CC=$(xcrun --find clang) CXX=$(xcrun --find clang++) CPPFLAGS="-DUCONFIG_NO_FILE_IO=$2" \
        CFLAGS='-O2 -arch arm64' CXXFLAGS='-O2 -arch arm64' LDFLAGS='-arch arm64' \
        "$source_dir/configure" --disable-shared --enable-static --enable-renaming \
        --with-library-suffix=r165probe --with-data-packaging=static \
        --disable-extras --disable-icuio --disable-tests --disable-samples
)
configure_icu "$build" 1
# Bootstrap tools with the stub data only. Do not link that stub into either CLI.
make -C "$build" -j3 all-recursive \
    LOCAL_SUBDIRS='stubdata common i18n tools/toolutil tools/icupkg tools/genccode'

in="$source_dir/data/in"
stock="$in/icudt79l.dat"
repacked="$out/repacked/icudt79l.dat"
item=coll/ucadata.icu
pkg="$build/bin/icupkg"
cp "$in/coll/ucadata-implicithan.icu" "$out/replace/$item"
"$pkg" -r "$item" -a "$item" -s "$out/replace" "$stock" "$repacked"
"$pkg" -x "$item" -d "$out/repacked-extract" "$repacked"
"$pkg" -x "$item" -d "$out/stock-extract" "$stock"
python3 "$probe/check_icu.py" --check-package-item \
    "$in/coll/ucadata-implicithan.icu" "$out/repacked-extract/$item"
python3 "$probe/check_icu.py" --check-package-item \
    "$in/coll/ucadata-unihan.icu" "$out/stock-extract/$item"
shasum -a 256 "$stock" "$repacked" "$out/stock-extract/$item" "$out/repacked-extract/$item"

triple=arm64-apple-macosx14.0
cc=(xcrun --sdk macosx clang -target "$triple" -isysroot "$sdk")
"${cc[@]}" -std=c11 -O2 -Wall -Wextra -Werror -DU_STATIC_IMPLEMENTATION -DUCONFIG_NO_FILE_IO=1 \
    -DU_HAVE_LIB_SUFFIX=1 -DU_LIB_SUFFIX_C_NAME=_r165probe \
    -I"$source_dir/common" -I"$source_dir/i18n" -c "$probe/shim.c" -o "$out/shim.o"
archives=("$build/lib/libicui18nr165probe.a" "$build/lib/libicuucr165probe.a")
swift=(xcrun --sdk macosx swiftc -swift-version 5 -target "$triple" -sdk "$sdk"
    -import-objc-header "$probe/shim.h" "$probe/candidate.swift" "$out/shim.o" -lc++)
printf 'Swift target=%s language-mode=5; C ABI suffix=_79_r165probe, data symbol=icudt_r165probe79_dat\n' "$triple"

for variant in implicithan stock; do
    dat=$repacked
    if [[ $variant == stock ]]; then dat=$stock; fi
    data="$out/data-$variant"
    "$build/bin/genccode" -a gcc-darwin -e icudt_r165probe79 -d "$out" -f "data-$variant" "$dat"
    "${cc[@]}" -DU_HIDE_DATA_SYMBOL -c "$data.S" -o "$data.o"
    bin="$out/swift-$variant"
    "${swift[@]}" "${archives[@]}" "$data.o" -o "$bin"
    xcrun lipo "$bin" -verify_arch arm64
    xcrun vtool -show-build "$bin" > "$bin.build"
    cat "$bin.build"
    grep -Eq '^[[:space:]]*minos 14\.0$' "$bin.build"
    xcrun nm "$bin" > "$bin.nm"
    xcrun nm -u "$bin" > "$bin.undefined"
    xcrun otool -L "$bin" > "$bin.libraries"
    cat "$bin.libraries"
    grep -E '[[:space:]][Tt][[:space:]]_ucol_strcollUTF8_79_r165probe$' "$bin.nm"
    grep -E '[[:space:]][Tt][[:space:]]_udata_setFileAccess_79_r165probe$' "$bin.nm"
    grep -E '^[[:xdigit:]]+ [A-Za-z] _icudt_r165probe79_dat$' "$bin.nm"
    if grep -Eq '(^|[[:space:]])(_(ucol_|udata_|icudt)|_u_(init|get(Data|Unicode)?Version))' "$bin.undefined" ||
       grep -Eiq 'libicu[^[:space:]]*\.dylib' "$bin.libraries"; then
        setup_error "unexpected ICU import: $bin"
    fi
    # genccode's object and the final Mach-O must contain the complete audited package.
    python3 - "$dat" "$data.o" "$bin" <<'PY'
from pathlib import Path
import sys

data, *outputs = map(Path, sys.argv[1:])
package = data.read_bytes()
for output in outputs:
    if output.read_bytes().count(package) != 1:
        raise SystemExit(f'{output.name}: expected one byte-identical packaged ICU data payload')
    print(f'{output.name}: embedded packaged ICU data verified ({len(package)} bytes)')
PY
    shasum -a 256 "$data.o" "$bin"
done

negative_link() {
    local name=$1 symbol=$2
    shift 2
    if "${swift[@]}" "$@" -o "$out/$name" > "$out/$name.log" 2>&1; then
        setup_error "$name unexpectedly linked"
    fi
    cat "$out/$name.log"
    grep -Eiq 'undefined symbols?' "$out/$name.log"
    grep -Fq "$symbol" "$out/$name.log"
    printf 'NEGATIVE LINK CONTROL OK: %s (%s)\n' "$name" "$symbol"
}
negative_link no-icu _ucol_strcollUTF8_79_r165probe "$out/data-implicithan.o"
negative_link no-data _icudt_r165probe79_dat "${archives[@]}"

# Both stub binaries make the same common-data request with the same runtime
# policy and absolute directory. Only common's compile-time file I/O differs.
stock_dir="$out/stock-fallback"
mkdir "$stock_dir"
cp "$stock" "$stock_dir/icudt79l.dat"
[[ $stock_dir == /* && -s "$stock_dir/icudt79l.dat" && -r "$stock_dir/icudt79l.dat" ]] ||
    setup_error 'expected readable stock package in an absolute data directory'
files_build="$out/icu-build-with-files"
configure_icu "$files_build" 0
make -C "$files_build" -j3 all-recursive LOCAL_SUBDIRS=common
"${cc[@]}" -std=c11 -O2 -Wall -Wextra -Werror -DU_STATIC_IMPLEMENTATION \
    -DU_HAVE_LIB_SUFFIX=1 -DU_LIB_SUFFIX_C_NAME=_r165probe \
    -I"$source_dir/common" -c "$probe/file_control.c" -o "$out/file-control.o"
stub="$build/stubdata/libicudatar165probe.a"

stub_lookup() {
    local bin="$out/$1" common=$2 expected_status=$3 expected_line=$4 status=0
    "${cc[@]}" "$out/file-control.o" "$common" "$stub" -lc++ -o "$bin"
    "$bin" "$stock_dir" > "$bin.stdout" 2> "$bin.stderr" || status=$?
    cat "$bin.stdout" "$bin.stderr"
    [[ $status == "$expected_status" && ! -s "$bin.stderr" ]] &&
        cmp -s "$bin.stdout" <(printf '%s\n' "coll/ucadata.icu: $expected_line") ||
        setup_error "$1: wrong common-data result (status $status, expected $expected_status)"
}
stub_lookup stub-with-files "$files_build/lib/libicuucr165probe.a" 0 LOADED
stub_lookup stub-no-files "${archives[1]}" 3 U_FILE_ACCESS_ERROR
printf 'NO FILE FALLBACK CONTROL OK: file-enabled stub loaded; no-file stub refused\n'

mkdir "$out/oracle"
git archive "$base" core rust-toolchain.toml | tar -xf - -C "$out/oracle"
shasum -a 256 "$out/oracle/core/Cargo.lock"
# Build the original example out of the exact base, not from candidate sources.
(
    cd "$out/oracle"
    rustup toolchain install 1.100.0 --profile minimal
    rustc +1.100.0 -vV
    cargo +1.100.0 --version
    cargo +1.100.0 build --locked --manifest-path core/Cargo.toml --example list-title-oracle \
        --target aarch64-apple-darwin --target-dir "$out/rust-target"
)
oracle="$out/rust-target/aarch64-apple-darwin/debug/examples/list-title-oracle"
# Point ICU_DATA at the stock directory as an adversarial fallback input.
if ICU_DATA="$in" python3 "$probe/check_icu.py" "$oracle" \
   "$out/swift-implicithan" "$out/swift-stock"; then
    exit 0
else
    status=$?
    if [[ $status == 1 ]]; then exit 1; fi
    setup_error "checker failed or could not run (status $status)"
fi
