#!/usr/bin/env bash
set -euo pipefail
p=$(cd "$(dirname "$0")" && pwd)
root=$(git -C "$p" rev-parse --show-toplevel)
target=${1:?usage: build.sh linux|macos|android OUT_DIR}
mkdir -p "${2:?missing OUT_DIR}"
out=$(cd "$2" && pwd)
src=$(mktemp -d "$out/source.XXXXXXXX")
trap 'rm -rf -- "$src"' EXIT
pin=3edae4ea40f5cf7f1395337da9ca9a2f59b01773
# shortcut: use the published sibling snapshot, until the Go core is shared.
if ! git -C "$root" cat-file -e "$pin^{commit}"; then
    git -C "$root" fetch --no-tags origin "$pin"
fi
git -C "$root" archive "$pin" core/internal | tar -xf - -C "$src"
mkdir "$src/core/probe"
cp "$p/bridge.go" "$src/core/probe/"
cp "$p/go.mod" "$p/go.sum" "$src/"
cd "$src"
export CGO_ENABLED=1 GOTOOLCHAIN=local GOWORK=off
build() {
    go build -mod=readonly -trimpath -ldflags='-s -w' -buildmode="$1" -o "$2" ./core/probe
}
case "$target" in
    linux)
        go vet -mod=readonly ./core/probe
        build c-shared "$out/liblistsgo.so"
        "${CC:-cc}" -Wall -Wextra -Werror -I"$out" "$p/linux.c" -L"$out" -llistsgo \
            -Wl,-rpath,\$ORIGIN -o "$out/rename"
        wc -c "$out/liblistsgo.so"
        ;;
    macos)
        build c-archive "$out/liblistsgo.a"
        printf 'module ListsGo { header "liblistsgo.h" export * }\n' > "$out/module.modulemap"
        swiftc -I "$out" "$p/main.swift" "$out/liblistsgo.a" -o "$out/rename"
        wc -c "$out/liblistsgo.a" "$out/rename"
        ;;
    android)
        ndk=${ANDROID_NDK_HOME:?set ANDROID_NDK_HOME to the Android NDK}
        cp "$p/jni_android.c" "$src/core/probe/"
        for arch in amd64 arm64; do
            case "$arch" in
                amd64) abi=x86_64; compiler=x86_64-linux-android26-clang ;;
                arm64) abi=arm64-v8a; compiler=aarch64-linux-android26-clang ;;
            esac
            mkdir -p "$out/$abi"
            GOOS=android GOARCH="$arch" CC="$ndk/toolchains/llvm/prebuilt/linux-x86_64/bin/$compiler" \
                build c-shared "$out/$abi/liblistsgo.so"
            wc -c "$out/$abi/liblistsgo.so"
        done
        javac --release 8 -d "$out" "$p/Probe.java"
        "${ANDROID_HOME:?set ANDROID_HOME}/build-tools/36.0.0/d8" --min-api 26 --output "$out" "$out/Probe.class"
        ;;
    *) exit 2 ;;
esac
