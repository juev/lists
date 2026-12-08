#!/usr/bin/env bash
set -euo pipefail

binary=${1:?usage: check-go-image.sh path/to/linux-go-web}
p=$(dirname "$0")
context=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/lists-go-image.XXXXXXXX")
name=${context##*/}
image="lists-go-preview:${name#lists-go-image.}"
container=
volume=
cleanup() {
    if [[ -n "$container" ]]; then docker rm -fv "$container" >/dev/null; fi
    if [[ -n "$volume" ]]; then docker volume rm "$volume" >/dev/null; fi
    docker image rm "$image" >/dev/null 2>&1 || true
    rm -r -- "$context"
}
trap cleanup EXIT

install -m 0755 "$binary" "$context/lists-web"
install -m 0644 /etc/ssl/certs/ca-certificates.crt "$context/ca-certificates.crt"
mkdir -p "$context/rootfs/data/tmp"
docker build --tag "$image" --file "$p/Go.Dockerfile" "$context"
docker image inspect -f 'image={{.Id}} os={{.Os}} arch={{.Architecture}} bytes={{.Size}} user={{.Config.User}}' "$image"

volume=$(docker volume create "$name")
addr=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print("127.0.0.1:%d" % s.getsockname()[1])')
password=$(python3 -c 'import secrets; print(secrets.token_hex(24))')
request() { curl --noproxy '*' --max-time 5 "$@"; }
start() {
    # shortcut: the preview is loopback-only; use a bridge when production listen policy is ported.
    container=$(docker run --detach --init --network host --read-only --cap-drop ALL \
        --security-opt no-new-privileges:true --health-interval=1s --health-start-period=1s \
        --mount "type=volume,source=$volume,target=/data" \
        -e "LISTS_WEB_LISTEN=$addr" -e "LISTS_WEB_PASSWORD=$password" "$image")
    for _ in $(seq 1 20); do
        case $(docker inspect -f '{{.State.Status}}/{{.State.Health.Status}}' "$container") in
            running/healthy) return 0 ;;
            running/starting) sleep 1 ;;
            *) break ;;
        esac
    done
    docker logs "$container" >&2
    return 1
}
login() {
    request -fsS -c "$context/session" -H 'X-Lists: 1' -H 'Content-Type: application/json' \
        --data-binary "{\"password\":\"$password\"}" "http://$addr/api/login" >/dev/null
}
api() { request -fsS -b "$context/session" -H 'X-Lists: 1' "$@"; }

start
test "$(request -fsS "http://$addr/healthz")" = ok
test "$(request -sS -o /dev/null -w '%{http_code}' "http://$addr/api/tasks?scope=inbox")" = 401
login
task=$(api -H 'Content-Type: application/json' --data-binary '{"op":"quickAdd","text":"image check"}' \
    "http://$addr/api/call" | jq -er '.id | select(length > 0)')
file=$(api --data-binary 'image check' "http://$addr/api/upload?task=$task&name=check.txt" \
    | jq -er 'select(.name == "check.txt") | .id | select(length > 0)')
docker stop "$container" >/dev/null
docker rm "$container" >/dev/null
container=
start
login
api "http://$addr/api/task?id=$task" | jq -e '.task.title == "image check" and ([.attachments[].name] == ["check.txt"])' >/dev/null
test "$(api "http://$addr/api/file?task=$task&id=$file")" = 'image check'
echo 'PASS: nonroot Go OCI image stays healthy on a read-only root, authenticates, uploads and reopens its volume'