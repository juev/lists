#!/usr/bin/env bash
# Probe adapted from #505. Build and run the Go image without publishing it.
set -euo pipefail

binary=${1:?usage: check-go-image.sh path/to/linux-go-web}
here=$(dirname "$0")
scratch=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/lists-go-image.XXXXXXXX")
name=${scratch##*/}
image="lists-go-candidate:${name#lists-go-image.}"
container=
volume=
cleanup() {
    if [[ -n "$container" ]]; then docker rm -f "$container" >/dev/null; fi
    if [[ -n "$volume" ]]; then docker volume rm "$volume" >/dev/null; fi
    docker image rm "$image" >/dev/null 2>&1 || true
    for file in "$scratch/lists-web" "$scratch/ca-certificates.crt" "$scratch/session"; do
        if [[ -f "$file" ]]; then unlink "$file"; fi
    done
    if [[ -d "$scratch/rootfs/data/tmp" ]]; then rmdir "$scratch/rootfs/data/tmp" "$scratch/rootfs/data" "$scratch/rootfs"; fi
    rmdir "$scratch"
}
trap cleanup EXIT

install -m 0755 "$binary" "$scratch/lists-web"
install -m 0644 /etc/ssl/certs/ca-certificates.crt "$scratch/ca-certificates.crt"
mkdir -p "$scratch/rootfs/data/tmp"
docker build --tag "$image" --file "$here/Go.Dockerfile" "$scratch"
docker image inspect -f 'image={{.Id}} os={{.Os}} arch={{.Architecture}} bytes={{.Size}} user={{.Config.User}}' "$image"

volume=$(docker volume create "$name")
password=$(python3 -c 'import secrets; print(secrets.token_hex(24))')
request() { curl --noproxy '*' --max-time 5 "$@"; }
start() {
    container=$(docker run --detach --read-only --cap-drop ALL --security-opt no-new-privileges:true \
        --health-interval=1s --health-start-period=1s -p 127.0.0.1::8080 \
        --mount "type=volume,source=$volume,target=/data" \
        -e "LISTS_WEB_PASSWORD=$password" "$image")
    local address
    address=$(docker port "$container" 8080/tcp)
    [[ $address =~ ^127\.0\.0\.1:[0-9]+$ ]]
    base="http://$address"
    for _ in {1..20}; do
        case $(docker inspect -f '{{.State.Status}}/{{.State.Health.Status}}' "$container") in
            running/healthy) return 0 ;;
            running/starting) sleep 1 ;;
            *) break ;;
        esac
    done
    docker logs "$container" >&2
    return 1
}
stop() {
    docker stop "$container" >/dev/null
    [[ $(docker inspect -f '{{.State.ExitCode}}' "$container") == 0 ]]
    docker rm "$container" >/dev/null
    container=
}
login() {
    request -fsS -c "$scratch/session" -H 'Content-Type: application/json' \
        --data-binary "{\"password\":\"$password\"}" "$base/api/login" >/dev/null
}
api() { request -fsS -b "$scratch/session" -H 'X-Lists: 1' "$@"; }

start
test "$(request -fsS "$base/healthz")" = ok
test "$(request -sS -o /dev/null -w '%{http_code}' "$base/api/tasks?scope=inbox")" = 401
login
task=$(api -H 'Content-Type: application/json' --data-binary '{"op":"quickAdd","scope":"inbox","text":"image check"}' \
    "$base/api/call" | jq -er '.id | select(length > 0)')
file=$(api --data-binary 'image check' "$base/api/upload?task=$task&name=check.txt" \
    | jq -er 'select(.name == "check.txt") | .id | select(length > 0)')
stop
start
login
api "$base/api/task?id=$task" | jq -e '.task.title == "image check" and ([.attachments[].name] == ["check.txt"])' >/dev/null
test "$(api "$base/api/file?task=$task&id=$file")" = 'image check'
stop
echo 'PASS: nonroot Go image starts on a read-only root, authenticates, uploads and reopens its data volume'
