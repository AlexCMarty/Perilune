#!/usr/bin/env bash
# Build the Kaguya imagery on a rented Ubuntu 26.04 x86-64 machine, unattended.
# (24.04 is too old: the Grok release needs OpenSSL 3.2.)
#
#   sudo pipeline/vm_build.sh install   # packages, decoder, source file, then start the service
#   pipeline/vm_build.sh status         # progress
#   sudo pipeline/vm_build.sh retry     # after a failure
#
# `install` starts the systemd service kaguya-build, which carries on after a crash or a
# reboot. When the build has finished and been measured against the terrain, or has given
# up, or has run for LIMIT_HOURS, the machine powers itself off so it stops costing money.
# It never uploads anything. The result is in $PERILUNE_BUILD/state: `built`, `aligned`,
# `misaligned` or `failed`. While that file exists, booting the machine does not start work.
#
# Needs about 450 GB free: the 195 GB source, up to 80 GB of tiles, and scratch.
set -euo pipefail

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
export PERILUNE_BUILD=${PERILUNE_BUILD:-/data/perilune}
SOURCE_URL=https://asc-pds-services.s3.us-west-2.amazonaws.com/mosaic/Lunar_Kaguya_TC_Ortho_Global_4096ppd_v02.jp2
GROK_URL=https://github.com/GrokImageCompression/grok/releases/download/v21.2.0/grok-ubuntu-latest.zip
GROK_SHA256=084f72d90d06c05af344942496cfb8297d192bf82e5fadcc2cde81e4bbb72918
LIMIT_HOURS=${LIMIT_HOURS:-36}
GROK=$PERILUNE_BUILD/grok
STATE=$PERILUNE_BUILD/state
LOG=$PERILUNE_BUILD/build.log
export KAGUYA_SOURCE=$PERILUNE_BUILD/src/$(basename "$SOURCE_URL")
export KAGUYA_LOG=$PERILUNE_BUILD/kaguya-stream.log KAGUYA_LOCK=$PERILUNE_BUILD/kaguya-stream.lock
export GRK_DECOMPRESS=$GROK/bin/grk_decompress

say() { echo "$(date -u '+%F %T') $*"; }

install_grok() {
    if [ ! -x "$GRK_DECOMPRESS" ]; then
        local tmp found
        tmp=$(mktemp -d)
        curl -fsSL --retry 5 -o "$tmp/grok.zip" "$GROK_URL"
        echo "$GROK_SHA256  $tmp/grok.zip" | sha256sum -c -
        unzip -q "$tmp/grok.zip" -d "$tmp/grok"
        found=$(find "$tmp/grok" -name grk_decompress -type f | head -1)
        [ -n "$found" ] || { say "no grk_decompress in $GROK_URL"; return 1; }
        mkdir -p "$GROK"
        cp -a "$(dirname "$(dirname "$found")")/." "$GROK/"
        # The release has its own curl, and its libraries must not reach the system's.
        rm -f "$GROK/bin/curl" "$GROK/bin/curl-config"
        mv "$GROK/bin/grk_decompress" "$GROK/bin/grk_decompress.bin"
        printf '#!/bin/sh\nLD_LIBRARY_PATH=%s exec %s "$@"\n' "$GROK/lib" "$GROK/bin/grk_decompress.bin" >"$GRK_DECOMPRESS"
        chmod +x "$GRK_DECOMPRESS" "$GROK/bin/grk_decompress.bin"
        rm -rf "$tmp"
    fi
    say "decoder: $("$GRK_DECOMPRESS" --version 2>&1 | head -1)"
    "$GRK_DECOMPRESS" --version >/dev/null 2>&1
}

fetch_source() {
    # 1 GiB ranges, 24 at a time. Finished ranges are kept, so this resumes.
    local size part=$((1 << 30)) marks=$KAGUYA_SOURCE.parts
    # Called with ||, where errexit is off, so each step says what a failure means.
    size=$(curl -fsSI --retry 5 "$SOURCE_URL" | tr -d '\r' | awk 'tolower($1) == "content-length:" {print $2}')
    [ "${size:-0}" -gt 0 ] || { say 'no source size'; return 1; }
    if [ -f "$KAGUYA_SOURCE.ok" ] && [ "$(stat -c %s "$KAGUYA_SOURCE")" = "$size" ]; then
        return
    fi
    say "downloading $((size / 1000000000)) GB"
    mkdir -p "$marks" && truncate -s "$size" "$KAGUYA_SOURCE" || return 1
    export SOURCE_URL size part marks
    # shellcheck disable=SC2016
    seq 0 $(((size - 1) / part)) | xargs -P 24 -I{} bash -c '
        set -eo pipefail
        [ -f "$marks/{}" ] && exit 0
        from=$(({} * part)); to=$((from + part - 1)); [ $to -ge $size ] && to=$((size - 1))
        for try in 1 2 3 4 5 6; do
            # A few connections crawl. Drop them, the next try is usually fast.
            curl -fsS --speed-limit 5000000 --speed-time 30 -r $from-$to "$SOURCE_URL" |
                dd of="$KAGUYA_SOURCE" bs=1M oflag=seek_bytes seek=$from iflag=fullblock conv=notrunc 2>"$marks/{}.log" || true
            got=$(awk "/bytes/ {print \$1}" "$marks/{}.log")
            [ "$got" = $((to - from + 1)) ] && { mv "$marks/{}.log" "$marks/{}"; exit 0; }
            sleep $((try * 5))
        done
        echo "range {} failed" >&2; exit 255' || return 1
    [ "$(find "$marks" -type f ! -name '*.log' | wc -l)" -eq $(((size - 1) / part + 1)) ] || return 1
    sync "$KAGUYA_SOURCE" && touch "$KAGUYA_SOURCE.ok" || return 1
    rm -rf "$marks"
    say "source downloaded"
}

finish() {
    echo "$1" >"$STATE"
    say "state: $1, powering off in 2 minutes"
    sync
    shutdown -h +2
}

run() {
    if [ -f "$STATE" ] && [ "$(cat "$STATE")" != built ]; then
        say "state is $(cat "$STATE"); nothing to do"
        return
    fi
    shutdown -h +$((LIMIT_HOURS * 60)) 'build time limit reached'
    if [ ! -f "$STATE" ]; then
        fetch_source || { finish failed; return; }
        # The machine boots with whatever this lock says; a power cut leaves a stale one.
        rm -f "$KAGUYA_LOCK"
        python3 "$HERE/kaguya_supervise.py" || { finish failed; return; }
        local folder want got
        for folder in d:1536 e:6144 f:24576 g:98304; do
            want=${folder#*:} got=$(find "$PERILUNE_BUILD/out/t/${folder%:*}" -name '*.webp' | wc -l)
            say "t/${folder%:*}: $got of $want atlases"
            [ "$got" -eq "$want" ] || { finish failed; return; }
        done
        echo built >"$STATE"
    fi
    if ! python3 "$HERE/kaguya_align.py" measure "$PERILUNE_BUILD/out/t" "$PERILUNE_BUILD/residual.npy"; then
        finish failed
    elif python3 "$HERE/kaguya_align.py" check "$PERILUNE_BUILD/residual.npy"; then
        finish aligned
    else
        finish misaligned
    fi
}

install() {
    apt-get update -q
    DEBIAN_FRONTEND=noninteractive apt-get install -y -q build-essential curl git unzip python3-numpy python3-pil python3-scipy
    mkdir -p "$PERILUNE_BUILD/src" "$PERILUNE_BUILD/out"
    install_grok
    (cd "$HERE" && python3 kaguya.py --self-test)
    cat >/etc/systemd/system/kaguya-build.service <<UNIT
[Unit]
Description=Kaguya imagery build
After=network-online.target
Wants=network-online.target

[Service]
Environment=PERILUNE_BUILD=$PERILUNE_BUILD LIMIT_HOURS=$LIMIT_HOURS
ExecStart=$HERE/vm_build.sh run
StandardOutput=append:$LOG
StandardError=append:$LOG

[Install]
WantedBy=multi-user.target
UNIT
    systemctl daemon-reload
    systemctl enable --now kaguya-build.service
    say "started; follow $LOG and $KAGUYA_LOG"
}

status() {
    echo "state: $(cat "$STATE" 2>/dev/null || echo running or not started)"
    systemctl is-active kaguya-build.service || true
    tail -n 5 "$LOG" 2>/dev/null || true
    grep -E '^(tile|row|  (sealed|rebuilt|repaired|scanned)|===)' "$KAGUYA_LOG" 2>/dev/null | tail -n 5 || true
    df -h "$PERILUNE_BUILD" | tail -1
}

case ${1:-} in
    install) install ;;
    run) run ;;
    status) status ;;
    retry) rm -f "$STATE"; systemctl restart kaguya-build.service ;;
    *) sed -n '2,8p' "$0"; exit 2 ;;
esac
