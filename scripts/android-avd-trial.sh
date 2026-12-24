#!/usr/bin/env bash
# Temporary #522 AVD snapshot feasibility and timing trial. Remove after the experiment.
#
# Used only by the temporary workflow_dispatch modes in ci.yml. Snapshot archives stay in
# $RUNNER_TEMP: nothing is uploaded or cached. Guest clean-state checks run before the seed
# snapshot is saved; restore checks that the app is absent before running the normal smoke test.
set -euo pipefail

runner_temp="${RUNNER_TEMP:?RUNNER_TEMP is not set}"
events="$runner_temp/avd-trial-events.tsv"
metrics="$runner_temp/avd-trial-metrics.txt"
avd_home="${ANDROID_AVD_HOME:-$HOME/.android/avd}"
avd_name="test"
archive="$runner_temp/avd-trial-${avd_name}-snapshot.tar.gz"
backup="$runner_temp/avd-trial-${avd_name}-seed-backup"
repo_root="$(cd "$(dirname "$0")/.." && pwd)"
check_launch="$repo_root/scripts/check-launch-android.sh"

now_ms() { date +%s%3N; }

die() {
    echo "avd-trial: $*" >&2
    exit 1
}

mark() {
    [ "$#" -eq 1 ] || die "mark needs one label"
    mkdir -p "$runner_temp"
    printf '%s\t%s\n' "$1" "$(now_ms)" >> "$events"
}

metric() {
    mkdir -p "$runner_temp"
    printf '%s=%s\n' "$1" "$2" >> "$metrics"
}

adb_t() {
    local serial="$1"
    shift
    timeout "${ADB_TIMEOUT:-30}" adb -s "$serial" "$@"
}

adb_root() {
    local serial="$1" out attempt
    for attempt in 1 2 3 4 5 6; do
        if out="$(adb_t "$serial" root 2>&1)"; then
            timeout 60 adb -s "$serial" wait-for-device
            return 0
        fi
        if [ "$attempt" = 6 ]; then
            die "adb root failed: $out"
        fi
        sleep 5
    done
}

assert_lists_absent() {
    local serial="$1" packages path
    packages="$(adb_t "$serial" shell pm list packages org.evsyukov.lists | tr -d '\r')"
    if [ -n "$packages" ]; then
        die "org.evsyukov.lists is installed: $packages"
    fi
    path="$(adb_t "$serial" shell pm path org.evsyukov.lists 2>/dev/null | tr -d '\r' || true)"
    if [ -n "$path" ]; then
        die "org.evsyukov.lists path exists: $path"
    fi
}

assert_no_user_apks() {
    local serial="$1" apks
    # shellcheck disable=SC2016 # expanded on the device, not locally
    apks="$(adb_t "$serial" shell '
        for d in /data/local/tmp /sdcard /storage/emulated/0; do
            if [ -d "$d" ]; then find "$d" -type f -name "*.apk" 2>/dev/null; fi
        done
        if [ -d /data/app ]; then find /data/app -name "*org.evsyukov.lists*" 2>/dev/null; fi
    ' | tr -d '\r')"
    if [ -n "$apks" ]; then
        die "user APK files present: $apks"
    fi
}

assert_no_accounts() {
    local serial="$1" accounts
    accounts="$(adb_t "$serial" shell dumpsys account | tr -d '\r')"
    if printf '%s\n' "$accounts" | grep -Eq 'Accounts: [1-9][0-9]*|Account \{'; then
        die "an account is present before the snapshot"
    fi
    printf '%s\n' "$accounts" | grep -Eq 'Accounts: 0' || die "could not confirm zero accounts"
}

sanitize_adb_keys() {
    local serial="$1" keys
    keys="$(adb_t "$serial" shell '
        if [ -s /data/misc/adb/adb_keys ]; then cat /data/misc/adb/adb_keys; fi
    ' | tr -d '\r')"
    if [ -n "$keys" ]; then
        echo "seed: removing host adb public key from /data/misc/adb/adb_keys"
        adb_t "$serial" shell 'rm -f /data/misc/adb/adb_keys'
    fi
    adb_t "$serial" shell 'test ! -s /data/misc/adb/adb_keys' || die "ADB keys remain in /data/misc/adb/adb_keys"
    # The guest can ship a root /adb_keys file. Never pack host keys or upload this local archive.
}

verify_avd_files() {
    local name="$1"
    local avd_dir="$avd_home/$name.avd"
    local ini="$avd_home/$name.ini"
    local snap_dir="$avd_dir/snapshots/default_boot"
    local f forbidden locks

    [ -d "$avd_dir" ] || die "missing AVD directory: $avd_dir"
    [ -s "$ini" ] || die "missing or empty AVD ini: $ini"
    [ -s "$avd_dir/config.ini" ] || die "missing or empty config.ini in $avd_dir"
    [ -d "$snap_dir" ] || die "missing snapshot directory: $snap_dir"
    for f in snapshot.pb ram.bin hardware.ini; do
        [ -s "$snap_dir/$f" ] || die "missing or empty snapshot file: $snap_dir/$f"
    done

    forbidden="$(find "$avd_dir" -type f \( -name '*.apk' -o -name 'adbkey*' -o -name 'adb_keys' -o -name '*org.evsyukov.lists*' \) -print)"
    [ -z "$forbidden" ] || die "forbidden file in AVD: $forbidden"

    echo "avd-trial: files in $avd_dir:"
    (cd "$avd_dir" && find snapshots -type f -printf '%12s %p\n' | sort -k2)
    find "$avd_dir" -maxdepth 1 -type f -printf '%12s %f\n' | sort -k2
    echo "avd-trial: $ini:"
    sed -n '1,10p' "$ini"

    locks="$(find "$avd_dir" -type f -name '*.lock' -print)"
    if [ -n "$locks" ]; then
        echo "avd-trial: warning: lock files remain: $locks" >&2
    fi
}

verify_seed() {
    local name="$1"
    local snap_dir
    verify_avd_files "$name"
    snap_dir="$avd_home/$name.avd/snapshots/default_boot"
    local f bytes
    while IFS= read -r f; do
        bytes="$(stat -c %s "$f")"
        metric "snapshot_$(basename "$f")_bytes" "$bytes"
    done < <(find "$snap_dir" -maxdepth 1 -type f | sort)
    echo "seed: snapshot files are nonempty"
}

verify_restored() {
    local name="$1"
    verify_avd_files "$name"
    echo "restore: extracted AVD and snapshot files are present"
}

seed_script() {
    local serial="${1:?usage: seed-script <serial>}"
    mark seed_boot_done
    assert_lists_absent "$serial"
    adb_root "$serial"
    assert_lists_absent "$serial"
    adb_t "$serial" shell 'test ! -e /data/data/org.evsyukov.lists && test ! -e /data/user/0/org.evsyukov.lists' ||
        die "org.evsyukov.lists data directory exists"
    assert_no_user_apks "$serial"
    assert_no_accounts "$serial"
    sanitize_adb_keys "$serial"
    mark seed_verify_done
    echo "seed: clean guest verified: org.evsyukov.lists absent, no user APKs or accounts, no writable ADB keys"
}

baseline_script() {
    local serial="${1:?usage: baseline-script <serial> <apk>}"
    local apk="${2:?usage: baseline-script <serial> <apk>}"
    mark baseline_boot_done
    mark baseline_smoke_start
    "$check_launch" "$apk" "$serial"
    mark baseline_smoke_done
}

restore_script() {
    local serial="${1:?usage: restore-script <serial> <apk>}"
    local apk="${2:?usage: restore-script <serial> <apk>}"
    mark restore_boot_done
    assert_lists_absent "$serial"
    adb_root "$serial"
    assert_lists_absent "$serial"
    adb_t "$serial" shell 'test ! -e /data/data/org.evsyukov.lists && test ! -e /data/user/0/org.evsyukov.lists' ||
        die "org.evsyukov.lists data directory exists on the restored AVD"
    assert_no_user_apks "$serial"
    assert_no_accounts "$serial"
    mark restore_preinstall_check_done
    mark restore_smoke_start
    "$check_launch" "$apk" "$serial"
    mark restore_smoke_done
}

archive_snapshot() {
    local name="${1:?usage: archive <avd-name>}"
    local avd_dir="$avd_home/$name.avd"
    local ini="$avd_home/$name.ini"
    [ -d "$avd_dir" ] || die "missing AVD directory to archive: $avd_dir"
    [ -s "$ini" ] || die "missing AVD ini to archive: $ini"
    mkdir -p "$runner_temp"
    mark seed_archive_start
    if ! tar --sparse -C "$avd_home" -cf - "$name.avd" "$name.ini" | gzip -1 > "$archive"; then
        rm -f "$archive"
        die "compression failed"
    fi
    mark seed_archive_end
    local bytes disk_bytes apparent_bytes
    bytes="$(stat -c %s "$archive")"
    [ "$bytes" -gt 0 ] || die "archive is empty: $archive"
    disk_bytes="$(du -s --block-size=1 "$avd_dir" | cut -f1)"
    apparent_bytes="$(du -sb --apparent-size "$avd_dir" | cut -f1)"
    metric archive_bytes "$bytes"
    metric avd_disk_bytes "$disk_bytes"
    metric avd_apparent_bytes "$apparent_bytes"
    echo "archive: $archive $bytes bytes (AVD allocated=$disk_bytes apparent=$apparent_bytes)"
}

prepare_restore() {
    local name="${1:?usage: prepare-restore <avd-name>}"
    [ -d "$avd_home/$name.avd" ] || die "missing seed AVD directory"
    [ -f "$avd_home/$name.ini" ] || die "missing seed AVD ini"
    [ ! -e "$backup" ] || die "backup directory already exists: $backup"
    mkdir -p "$backup"
    mv "$avd_home/$name.avd" "$backup/$name.avd"
    mv "$avd_home/$name.ini" "$backup/$name.ini"
    [ ! -e "$avd_home/$name.avd" ] || die "seed AVD directory still present after move"
    [ ! -e "$avd_home/$name.ini" ] || die "seed AVD ini still present after move"
    echo "restore: moved seed AVD aside to $backup"
}

restore_extract() {
    local name="${1:?usage: restore-extract <avd-name>}"
    [ -s "$archive" ] || die "missing archive: $archive"
    [ ! -e "$avd_home/$name.avd" ] || die "target AVD exists before extraction"
    [ ! -e "$avd_home/$name.ini" ] || die "target AVD ini exists before extraction"
    mkdir -p "$avd_home"
    mark restore_extract_start
    if ! gzip -dc "$archive" | tar --sparse --preserve-permissions -C "$avd_home" -xf -; then
        die "extraction failed"
    fi
    mark restore_extract_end
    echo "restore: extracted snapshot archive into $avd_home"
}

avd_procs() {
    ps -eo pid=,args= | awk '/[q]emu-system/ && /-avd test( |$)/ {print}'
}

wait_stopped() {
    local prefix="${1:?usage: wait-stopped <prefix> [seconds]}"
    local timeout_s="${2:-180}"
    mark "${prefix}_action_done"
    local deadline=$(( $(now_ms) + timeout_s * 1000 ))
    while [ -n "$(avd_procs)" ]; do
        if [ "$(now_ms)" -ge "$deadline" ]; then
            echo "avd-trial: AVD process still running after ${timeout_s}s:" >&2
            avd_procs >&2 || true
            timeout 10 adb devices >&2 || true
            die "AVD process did not exit"
        fi
        sleep 1
    done
    mark "${prefix}_shutdown_done"
    echo "wait-stopped: no remaining AVD process"
}

cleanup_trial() {
    local pids deadline
    pids="$(avd_procs || true)"
    if [ -n "$pids" ]; then
        echo "cleanup: remaining AVD process, sending emu kill: $pids" >&2
        timeout 10 adb -s emulator-5554 emu kill >/dev/null 2>&1 || true
        deadline=$(( $(now_ms) + 30000 ))
        while [ -n "$(avd_procs)" ] && [ "$(now_ms)" -lt "$deadline" ]; do
            sleep 1
        done
        pids="$(avd_procs || true)"
        if [ -n "$pids" ]; then
            echo "cleanup: terminating remaining AVD process: $pids" >&2
            printf '%s\n' "$pids" | awk '{print $1}' | xargs -r kill -TERM || true
            sleep 5
            pids="$(avd_procs || true)"
            if [ -n "$pids" ]; then
                printf '%s\n' "$pids" | awk '{print $1}' | xargs -r kill -KILL || true
            fi
        fi
    fi
    if [ -f "$archive" ]; then
        rm -f -- "$archive"
        echo "cleanup: removed $archive"
    fi
    if [ -d "$backup" ]; then
        case "$backup" in
            "$runner_temp"/avd-trial-*) rm -rf -- "$backup" ;;
            *) die "refusing to remove unexpected backup path: $backup" ;;
        esac
        echo "cleanup: removed $backup"
    fi
}

time_of() {
    [ -f "$events" ] || return 0
    awk -F '\t' -v label="$1" '$1 == label { t = $2 } END { if (t != "") print t }' "$events"
}

phase() {
    local label="$1" start end
    start="$(time_of "$2")"
    end="$(time_of "$3")"
    if [ -n "$start" ] && [ -n "$end" ]; then
        printf '%-48s %8d ms\n' "$label" "$((end - start))"
    fi
}

report() {
    echo "== AVD trial events =="
    if [ -f "$events" ]; then
        awk -F '\t' '
            { if (prev != "") printf "%s\t+%d ms\t%s\n", $1, $2 - prev, $2
              else printf "%s\t%s\n", $1, $2
              prev = $2 }
        ' "$events"
    else
        echo "(no events)"
    fi
    echo "== AVD trial phases =="
    phase "baseline: SDK install + AVD create" baseline_action_start baseline_pre_launch
    phase "baseline: AVD startup (boot to script)" baseline_pre_launch baseline_boot_done
    phase "baseline: APK install + smoke" baseline_smoke_start baseline_smoke_done
    phase "baseline: smoke end to action step end" baseline_smoke_done baseline_action_done
    phase "baseline: post-action process wait" baseline_action_done baseline_shutdown_done
    phase "baseline: total through shutdown" baseline_action_start baseline_shutdown_done

    phase "seed: SDK install + AVD create" seed_action_start seed_pre_launch
    phase "seed: cold AVD startup" seed_pre_launch seed_boot_done
    phase "seed: guest clean verification" seed_boot_done seed_verify_done
    phase "seed: verify end to action step end" seed_verify_done seed_action_done
    phase "seed: post-action process wait" seed_action_done seed_shutdown_done
    phase "seed: total through shutdown" seed_action_start seed_shutdown_done
    phase "seed: archive compression" seed_archive_start seed_archive_end
    phase "seed: archive extraction" restore_extract_start restore_extract_end

    phase "restore: SDK install (warm) + AVD check" restore_action_start restore_pre_launch
    phase "restore: snapshot AVD startup" restore_pre_launch restore_boot_done
    phase "restore: pre-install absence check" restore_boot_done restore_preinstall_check_done
    phase "restore: APK install + smoke" restore_smoke_start restore_smoke_done
    phase "restore: smoke end to action step end" restore_smoke_done restore_action_done
    phase "restore: post-action process wait" restore_action_done restore_shutdown_done
    phase "restore: total through shutdown" restore_action_start restore_shutdown_done

    echo "== AVD trial metrics =="
    if [ -f "$metrics" ]; then
        cat "$metrics"
    else
        echo "(no metrics)"
    fi
}

case "${1:-}" in
    mark)
        shift
        mark "${1:?usage: mark <label>}"
        ;;
    seed-script)
        shift
        seed_script "$@"
        ;;
    baseline-script)
        shift
        baseline_script "$@"
        ;;
    restore-script)
        shift
        restore_script "$@"
        ;;
    verify-seed)
        shift
        verify_seed "${1:?usage: verify-seed <avd-name>}"
        ;;
    verify-restored)
        shift
        verify_restored "${1:?usage: verify-restored <avd-name>}"
        ;;
    archive)
        shift
        archive_snapshot "${1:?usage: archive <avd-name>}"
        ;;
    prepare-restore)
        shift
        prepare_restore "${1:?usage: prepare-restore <avd-name>}"
        ;;
    restore-extract)
        shift
        restore_extract "${1:?usage: restore-extract <avd-name>}"
        ;;
    wait-stopped)
        shift
        wait_stopped "$@"
        ;;
    cleanup)
        cleanup_trial
        ;;
    report)
        report
        ;;
    *)
        echo "usage: $0 {mark|seed-script|baseline-script|restore-script|verify-seed|verify-restored|archive|prepare-restore|restore-extract|wait-stopped|cleanup|report} ..." >&2
        exit 2
        ;;
esac
