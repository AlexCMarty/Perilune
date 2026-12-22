#!/usr/bin/env python3
"""Run the Kaguya tiler until it finishes.

Each attempt appends to $KAGUYA_LOG (default /tmp/kaguya-stream.log). A
non-zero exit starts another attempt. Three attempts in a row that neither
get past the previous high-water tile nor finish any of the closing work
(sealing, scanning, repairing or rebuilding atlases, each of which is kept
when the attempt dies) are a stuck failure, not a transient one.
"""
import os
import re
import signal
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
LOG = os.environ.get('KAGUYA_LOG', '/tmp/kaguya-stream.log')
LOCK = os.environ.get('KAGUYA_LOCK', '/tmp/kaguya-stream.lock')
TILE_LINE = re.compile(r'^tile (\d+) \(')
# Closing-phase lines. Each one reports atlases written to disk, which a restart keeps.
FINISH_LINE = re.compile(r'^  (sealed|filled|scanned|repaired|rebuilt) ')


def acquire():
    if os.path.isfile(LOCK):
        try:
            pid = int(open(LOCK).read().strip())
        except ValueError:
            pid = 0
        if pid and os.path.isdir(f'/proc/{pid}'):
            raise SystemExit(f'supervisor already running as {pid}')
    with open(LOCK, 'w') as handle:
        handle.write(str(os.getpid()))


def high_water(text):
    last = -1
    for line in text.splitlines():
        match = TILE_LINE.match(line)
        if match:
            last = int(match.group(1))
    return last


def finished_work(text):
    return any(FINISH_LINE.match(line) for line in text.splitlines())


def main():
    acquire()
    attempt = 0
    stall = 0
    best = -1
    try:
        while attempt < 48:
            attempt += 1
            with open(LOG, 'a') as log:
                log.write(f'\n=== attempt {attempt} {time.strftime("%Y-%m-%d %H:%M:%S UTC", time.gmtime())} ===\n')
                log.flush()
                mark = log.tell()
                proc = subprocess.Popen(
                    [sys.executable, '-u', os.path.join(HERE, 'kaguya.py')],
                    cwd=HERE,
                    stdout=log,
                    stderr=subprocess.STDOUT,
                    start_new_session=True,
                )
            # Running time, not the wall clock. A suspended VM steps the wall
            # clock forward and that used to look like a stalled decode.
            quiet_since = time.monotonic()
            last_size = os.path.getsize(LOG)
            while proc.poll() is None:
                time.sleep(20)
                size = os.path.getsize(LOG)
                if size != last_size:
                    last_size = size
                    quiet_since = time.monotonic()
                elif time.monotonic() - quiet_since > 30 * 60:
                    log_note = f'\n=== no log progress for 30 min, killing pid {proc.pid} ===\n'
                    with open(LOG, 'a') as log:
                        log.write(log_note)
                    try:
                        os.killpg(proc.pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                    break
            proc.wait()
            with open(LOG) as log:
                log.seek(mark)
                fresh = log.read()
            reached = high_water(fresh)
            if proc.returncode == 0:
                print(f'finished on attempt {attempt}', flush=True)
                return 0
            if reached > best:
                best = reached
                stall = 0
            elif finished_work(fresh):
                stall = 0
            else:
                stall += 1
            print(
                f'attempt {attempt} exit {proc.returncode}, tile {reached}, stall {stall}',
                flush=True,
            )
            if stall >= 3:
                print('stopped: three attempts made no progress', flush=True)
                return 1
            time.sleep(20)
        print('stopped: too many attempts', flush=True)
        return 1
    finally:
        if os.path.isfile(LOCK):
            os.remove(LOCK)


if __name__ == '__main__':
    sys.exit(main())
