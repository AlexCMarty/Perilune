#!/usr/bin/env python3
"""Retile the Kaguya TC ortho mosaic into imagery levels 7–10.

The source is the USGS/JAXA 4096 px/degree ortho (simulated overhead sun). It is
read as JPEG2000 tiles over HTTP, so the 195 GB file is never stored whole.
Each cube tile is WebP-packed 8×8, the same layout as level 6. Pixels that are
0 in the ortho are filled from the packed WAC atlases in `t/c`.

    python3 kaguya.py --self-test
    python3 kaguya.py --measure tile.j2k tx ty lat lon
    python3 kaguya.py                 # stream into $PERILUNE_BUILD/out/t

A measured east/north shift, in metres, is read from
`$PERILUNE_BUILD/out/kaguya-shift.json` when that file exists. Positive east
means the ortho sits east of SLDEM, so sampling looks that far to the east.
Re-running skips level-10 atlases that are already on disk. A byte index of
the JPEG2000 tiles is kept beside the output, so a later run can resume at
the first unfinished tile. `kaguya_supervise.py` restarts this script after
a crash and stops if neither the tile number nor the closing work advances.

After the last source tile, `finish` seals every atlas still open (cells the
ortho never reached come from WAC), repairs level-10 atlases that an older
resume sealed with undrawn cells, and rebuilds levels 7-9 from level 10. Each of
those steps keeps what it wrote, so re-running the script continues them.
"""
import json
import os
import shutil
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from multiprocessing import Pool
from queue import Queue

import numpy as np
from PIL import Image

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from cube import FACES, P_IMG
from sample import BUILD
from tiler import assemble, smooth_decimate

URL = 'https://asc-pds-services.s3.us-west-2.amazonaws.com/mosaic/Lunar_Kaguya_TC_Ortho_Global_4096ppd_v02.jp2'
CODESTREAM = 4933
PX = 0.000244135
XSIZE, YSIZE = 1474593, 737297
TILE_W, TILE_H = 20000, 204800
NX = (XSIZE + TILE_W - 1) // TILE_W
NY = (YSIZE + TILE_H - 1) // TILE_H
M_PER_DEG = 2 * np.pi * 1737400.0 / 360.0
FINE = 10
COARSE = 7
FOLDERS = {7: 'd', 8: 'e', 9: 'f', 10: 'g'}
N_BUNDLE = 128  # level-10 bundles along one face edge
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WAC_DIR = os.path.join(ROOT, 't', 'c')
HERE = os.path.dirname(os.path.abspath(__file__))
STRIP_ROWS = 32768
GROK_THREADS = '4'
VERT = 1024
HANG = 8192
CAP_ROWS = 3400
WEBP_Q = 85


def binary(name, source, link):
    path = os.path.join(BUILD, name)
    src = os.path.join(HERE, source)
    if not os.path.isfile(path) or os.path.getmtime(src) > os.path.getmtime(path):
        subprocess.check_call(['cc', '-O2', '-o', path, src, *link])
    return path


def openjpeg_root():
    root = os.environ.get('OPENJPEG_ROOT', '/tmp/openjpeg')
    lib = os.path.join(root, 'build', 'bin', 'libopenjp2.a')
    headers = [
        os.path.join(root, 'build', 'src', 'lib', 'openjp2'),
        os.path.join(root, 'src', 'lib', 'openjp2'),
    ]
    if os.path.isfile(lib) and all(os.path.isdir(path) for path in headers):
        return lib, headers
    return None


def strip_bin():
    """OpenJPEG 2.5.4, statically linked. The system 2.5.0 library cannot read these tiles."""
    found = openjpeg_root()
    if found is None:
        raise SystemExit(
            'OpenJPEG 2.5.4 static library not found. Set OPENJPEG_ROOT to a 2.5.4 build, '
            'or leave it at /tmp/openjpeg. The distro 2.5.0 library mis-parses this mosaic.'
        )
    lib, headers = found
    path = os.path.join(BUILD, 'kaguya_strip')
    src = os.path.join(HERE, 'kaguya_strip.c')
    if (not os.path.isfile(path) or os.path.getmtime(src) > os.path.getmtime(path)
            or os.path.getmtime(lib) > os.path.getmtime(path)):
        include = [f'-I{header}' for header in headers]
        subprocess.check_call(['cc', '-O2', *include, '-o', path, src, lib, '-lm', '-lpthread'])
    return path


def grok_launch():
    """Grok reads the same tiles about three times faster and agrees to 1 DN."""
    candidates = []
    if os.environ.get('GRK_DECOMPRESS'):
        candidates.append(os.environ['GRK_DECOMPRESS'])
    candidates.append(os.path.join(BUILD, 'grok', 'grk_decompress'))
    exe = next((item for item in candidates if os.path.isfile(item)), None)
    if exe is None:
        return None
    env = os.environ.copy()
    libdirs = [os.path.dirname(exe), os.path.join(BUILD, 'grok')]
    env['LD_LIBRARY_PATH'] = ':'.join(libdirs) + ':' + env.get('LD_LIBRARY_PATH', '')
    return exe, env


def sample_bin():
    return binary('kaguya_sample', 'kaguya_sample.c', ['-lm'])


def shift_path():
    return os.path.join(BUILD, 'out', 'kaguya-shift.json')


def load_shift():
    path = shift_path()
    if not os.path.isfile(path):
        return 0.0, 0.0
    import json
    with open(path) as handle:
        body = json.load(handle)
    return float(body['east_m']), float(body['north_m'])


def save_shift(east_m, north_m, note):
    import json
    os.makedirs(os.path.dirname(shift_path()), exist_ok=True)
    with open(shift_path(), 'w') as handle:
        json.dump({'east_m': east_m, 'north_m': north_m, 'note': note}, handle, indent=2)
        handle.write('\n')


def patch_siz(header, x0, y0, width, height):
    """Keep the tile's place on the mosaic canvas.

    Precincts in this file are aligned to the full-image grid. A standalone
    codestream whose origin is (0, 0) parses every packet header wrong, so the
    offsets stay at the tile's real column and row.
    """
    header = bytearray(header)
    base = 8
    for value, off in (
        (x0 + width, 0), (y0 + height, 4), (x0, 8), (y0, 12),
        (width, 16), (height, 20), (x0, 24), (y0, 28),
    ):
        header[base + off:base + off + 4] = int(value).to_bytes(4, 'big')
    return bytes(header)


CURL = [
    'curl', '-fL', '--http1.1', '--retry', '8', '--retry-all-errors',
    '--speed-limit', '20000', '--speed-time', '60', '-s',
]


class Stream:
    def __init__(self, url, offset=0):
        cmd = list(CURL)
        if offset:
            cmd += ['-r', f'{offset}-']
        cmd.append(url)
        self.proc = subprocess.Popen(cmd, stdout=subprocess.PIPE)
        self.blob = bytearray()
        self.total = 0
        self.base = offset

    def pos(self):
        return self.base + self.total - len(self.blob)

    def pull(self, n):
        while len(self.blob) < n:
            chunk = self.proc.stdout.read(8 << 20)
            if not chunk:
                raise EOFError(f'stream ended at {self.base + self.total}')
            self.blob.extend(chunk)
            self.total += len(chunk)

    def close(self):
        if self.proc.poll() is None:
            self.proc.kill()


def main_header(stream):
    stream.pull(CODESTREAM + 2)
    del stream.blob[:CODESTREAM]
    if bytes(stream.blob[:2]) != b'\xff\x4f':
        raise RuntimeError(f'expected SOC, got {bytes(stream.blob[:4]).hex()}')
    p = 2
    while True:
        stream.pull(p + 4)
        if stream.blob[p] != 0xFF:
            raise RuntimeError('codestream sync lost')
        if stream.blob[p + 1] == 0x90:
            header = bytes(stream.blob[:p])
            del stream.blob[:p]
            return header
        length = int.from_bytes(stream.blob[p + 2:p + 4], 'big')
        p += 2 + length


def iter_tiles(url, work, http_offset=0, header=None, on_tile=None, offsets=None):
    """Yield (index, tx, ty, width, height, path) for every JPEG2000 tile.

    http_offset skips a prefix of the file. header is the codestream main
    header, required when the stream does not start at byte 0. on_tile(index,
    file_offset) fires at the first byte of each tile.
    """
    os.makedirs(work, exist_ok=True)
    stream = Stream(url, http_offset)
    try:
        if header is None:
            header = main_header(stream)
            save_header(header)
        parts = bytearray()
        current = -1
        seen = set()

        def emit(index):
            if index < 0 or not parts:
                return None
            tx, ty = index % NX, index // NX
            x0, y0 = tx * TILE_W, ty * TILE_H
            width = min(TILE_W, XSIZE - x0)
            height = min(TILE_H, YSIZE - y0)
            path = os.path.join(work, f'tile-{index}.j2k')
            with open(path, 'wb') as handle:
                handle.write(patch_siz(header, x0, y0, width, height))
                handle.write(parts)
                handle.write(b'\xff\xd9')
            return index, tx, ty, width, height, path

        resyncs = 0
        while True:
            marker_at = stream.pos()
            try:
                stream.pull(2)
            except EOFError:
                break
            if bytes(stream.blob[:2]) == b'\xff\xd9':
                break
            stream.pull(12)
            if bytes(stream.blob[:2]) != b'\xff\x90':
                # A long HTTP/2 read of this file has landed mid-packet once.
                # The tile itself is fine: a fresh range request parses it.
                if current < 0 or offsets is None or current not in offsets or resyncs >= 2:
                    raise RuntimeError(f'expected SOT {bytes(stream.blob[:4]).hex()}')
                resyncs += 1
                print(
                    f'  stream lost sync at tile {current}, reopening at {offsets[current]} ({resyncs})',
                    flush=True,
                )
                stream.close()
                stream = Stream(url, offsets[current])
                parts = bytearray()
                continue
            isot = int.from_bytes(stream.blob[4:6], 'big')
            psot = int.from_bytes(stream.blob[6:10], 'big')
            if psot < 12:
                raise RuntimeError(f'tile {isot} has psot {psot}')
            stream.pull(psot)
            if isot not in seen:
                seen.add(isot)
                if on_tile is not None:
                    on_tile(isot, marker_at)
            if isot != current and current >= 0:
                yielded = emit(current)
                if yielded:
                    yield yielded
                parts = bytearray()
            current = isot
            part = bytearray(stream.blob[:psot])
            del stream.blob[:psot]
            part[4:6] = b'\x00\x00'
            parts += part
            resyncs = 0
        yielded = emit(current)
        if yielded:
            yield yielded
    finally:
        stream.close()


def read_exact(handle, n):
    buf = bytearray()
    while len(buf) < n:
        chunk = handle.read(n - len(buf))
        if not chunk:
            raise EOFError(f'short read, have {len(buf)} of {n}')
        buf += chunk
    return bytes(buf)


def stream_strip(mm, j2k, width, src_y0, src_y1, dst_y, x0=0, y_origin=0):
    """Decode source rows src_y0:src_y1 into mm starting at row dst_y.

    Grok's stdout is written through in 8 MB pieces, so the strip is not also
    held in a Python buffer while the decoder is alive. OpenJPEG still returns
    one buffer, after the process has exited.
    """
    rows = src_y1 - src_y0
    expect = rows * width
    grok = grok_launch()
    if grok is None:
        raw = subprocess.check_output(
            [strip_bin(), j2k, str(y_origin + src_y0), str(y_origin + src_y1), str(x0), str(x0 + width)],
            stderr=subprocess.DEVNULL,
        )
        if len(raw) != expect:
            raise RuntimeError(f'strip {src_y0}:{src_y1} returned {len(raw)} bytes, expected {expect}')
        mm[dst_y:dst_y + rows] = np.frombuffer(raw, np.uint8).reshape(rows, width)
        return
    exe, env = grok
    proc = subprocess.Popen(
        [exe, '-H', GROK_THREADS, '-i', j2k, '-d', f'0,{src_y0},{width},{src_y1}', '--out-fmt', 'raw'],
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env,
    )
    timer = threading.Timer(300, proc.kill)
    timer.start()
    err = []
    drainer = threading.Thread(target=lambda: err.append(proc.stderr.read()), daemon=True)
    drainer.start()
    flat = mm.reshape(-1)
    base = dst_y * width
    got = 0
    rc = 1
    try:
        while True:
            chunk = proc.stdout.read(8 << 20)
            if not chunk:
                break
            take = min(len(chunk), expect - got)
            if take > 0:
                flat[base + got:base + got + take] = np.frombuffer(chunk, np.uint8, take)
                got += take
        rc = proc.wait()
    finally:
        timer.cancel()
        if proc.poll() is None:
            proc.kill()
            proc.wait()
        drainer.join()
    if rc != 0 or got != expect:
        detail = err[0].decode(errors='replace')[:300] if err else ''
        raise RuntimeError(f'grok strip {src_y0}:{src_y1} returned {got} bytes ({detail})')


def decode_rows(j2k, width, y0, y1, x0=0, y_origin=0):
    """Decode tile-local rows y0:y1. x0 and y_origin are the canvas offset in the SIZ marker."""
    path = f'{j2k}.rows-{y0}'
    mm = np.memmap(path, dtype=np.uint8, mode='w+', shape=(y1 - y0, width))
    try:
        stream_strip(mm, j2k, width, y0, y1, 0, x0, y_origin)
        mm.flush()
        return np.array(mm)
    finally:
        del mm
        if os.path.isfile(path):
            os.remove(path)


def fill_rows(mm, j2k, width, y0, y1, x0, y_origin):
    """Decode y0:y1. A strip that runs out of memory is split in half and retried."""
    try:
        stream_strip(mm, j2k, width, y0, y1, y0, x0, y_origin)
    except RuntimeError as exc:
        if y1 - y0 <= 8192:
            raise
        mid = y0 + (y1 - y0) // 2
        print(f'  strip {y0}:{y1} failed ({exc}); splitting', flush=True)
        fill_rows(mm, j2k, width, y0, mid, x0, y_origin)
        fill_rows(mm, j2k, width, mid, y1, x0, y_origin)


def decode_raw(j2k, width, height, raw_path, x0=0, y_origin=0):
    mm = np.memmap(raw_path, dtype=np.uint8, mode='w+', shape=(height, width))
    y = 0
    while y < height:
        y1 = min(height, y + STRIP_ROWS)
        fill_rows(mm, j2k, width, y, y1, x0, y_origin)
        y = y1
    mm.flush()
    del mm


def sample_batch(planes, tiles, east, north):
    if not tiles:
        return
    proc = subprocess.Popen(
        [sample_bin()], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
    )
    lines = [f'{east:.6f} {north:.6f}', str(len(planes))]
    for plane in planes:
        lines.append(f"{plane['path']} {plane['width']} {plane['height']} {plane['col0']} {plane['row0']}")
    lines.append(str(len(tiles)))
    for face, x, y in tiles:
        lines.append(f'{face} {x} {y}')
    proc.stdin.write(('\n'.join(lines) + '\n').encode())
    proc.stdin.close()
    # Stderr is drained off the read loop. Closing the generator early (the caller
    # raised) used to block on stderr while the sampler still filled stdout.
    err_box = []

    def drain():
        err_box.append(proc.stderr.read())

    drainer = threading.Thread(target=drain, daemon=True)
    drainer.start()
    try:
        for tile in tiles:
            status = read_exact(proc.stdout, 1)
            if status == b'\x01':
                buf = read_exact(proc.stdout, P_IMG * P_IMG)
                yield tile, np.frombuffer(buf, np.uint8).reshape(P_IMG, P_IMG).copy()
            elif status != b'\x00':
                raise RuntimeError(f'bad sampler status {status!r}')
    except BaseException:
        if proc.poll() is None:
            proc.kill()
        raise
    finally:
        drainer.join(timeout=30)
        if proc.poll() is None:
            proc.kill()
        rc = proc.wait()
    err = b''.join(err_box)
    if rc not in (0, -9):
        raise RuntimeError(f'sampler exit {rc}: {err.decode(errors="replace")[:400]}')


def footprints(col0, row0, width, height):
    """Cube-tile rectangles a source window can touch, padded like the sampler."""
    nx = max(16, width // 500)
    ny = max(16, height // 500)
    cols = np.linspace(col0, col0 + width - 1, nx)
    rows = np.linspace(row0, row0 + height - 1, ny)
    cc, rr = np.meshgrid(cols, rows)
    lon = -180.0 + (cc + 0.5) * PX
    lat = 90.0 - (rr + 0.5) * PX
    lat_r = np.radians(lat)
    lon_r = np.radians(lon)
    direction = np.stack((np.cos(lat_r) * np.cos(lon_r), np.cos(lat_r) * np.sin(lon_r), np.sin(lat_r)), axis=-1)
    dots = np.stack([direction @ face[0] for face in FACES], axis=-1)
    best = np.argmax(dots, axis=-1)
    n = 1 << FINE
    found = []
    for face, basis in enumerate(FACES):
        mask = best == face
        if not np.any(mask):
            continue
        along = dots[..., face][mask]
        picked = direction[mask]
        s = np.arctan(picked @ basis[1] / along) / (np.pi / 4)
        t = np.arctan(picked @ basis[2] / along) / (np.pi / 4)
        x0 = max(0, int(np.floor((s.min() + 1) / 2 * n)) - 3)
        x1 = min(n, int(np.ceil((s.max() + 1) / 2 * n)) + 4)
        y0 = max(0, int(np.floor((t.min() + 1) / 2 * n)) - 3)
        y1 = min(n, int(np.ceil((t.max() + 1) / 2 * n)) + 4)
        found.append((face, x0, x1, y0, y1))
    return found


def candidates(col0, row0, width, height, done):
    found = []
    n = 1 << FINE
    for face, x0, x1, y0, y1 in footprints(col0, row0, width, height):
        # done is indexed [face, x, y], so argwhere's columns are (x offset, y offset).
        hole = np.argwhere(done[face, x0:x1, y0:y1] == 0)
        for dx, dy in hole.tolist():
            x, y = x0 + dx, y0 + dy
            if not (0 <= x < n and 0 <= y < n):
                raise RuntimeError(f'candidate {face},{x},{y} is outside the level-{FINE} grid')
            found.append((face, x, y))
    return found


def needs_tile(col0, row0, width, height, done):
    for face, x0, x1, y0, y1 in footprints(col0, row0, width, height):
        if np.any(done[face, x0:x1, y0:y1] == 0):
            return True
    return False


_wac = {}


def wac_atlas(face, bx, by):
    key = (face, bx, by)
    image = _wac.get(key)
    if image is None:
        if len(_wac) > 8:
            _wac.pop(next(iter(_wac)))
        path = os.path.join(WAC_DIR, f'{face}_{bx}_{by}.webp')
        image = np.asarray(Image.open(path).convert('L'))
        _wac[key] = image
    return image


def wac_fill(img, face, x, y):
    """Replace exact-0 ortho pixels with the level-6 WAC atlas at the same cube location."""
    if int(img.min()) != 0:
        return img
    gap = img == 0
    size = 2.0 / (1 << FINE)
    s0 = -1.0 + x * size
    t0 = -1.0 + y * size
    k = np.arange(P_IMG, dtype=np.float64) / (P_IMG - 1)
    s = np.broadcast_to(s0 + size * k, (P_IMG, P_IMG))
    t = np.broadcast_to((t0 + size * (1.0 - k))[:, None], (P_IMG, P_IMG))
    cell = 2.0 / 64.0
    ix = np.clip(np.floor((s + 1.0) / cell).astype(np.int32), 0, 63)
    iy = np.clip(np.floor((t + 1.0) / cell).astype(np.int32), 0, 63)
    col = np.clip((s - (-1.0 + ix * cell)) / cell * (P_IMG - 1), 0, P_IMG - 1)
    row = np.clip((1.0 - (t - (-1.0 + iy * cell)) / cell) * (P_IMG - 1), 0, P_IMG - 1)
    out = img.copy()
    bundles = np.unique(np.stack(((ix >> 3)[gap], (iy >> 3)[gap]), axis=1), axis=0)
    for bx, by in bundles.tolist():
        atlas = wac_atlas(face, bx, by)
        sel = gap & ((ix >> 3) == bx) & ((iy >> 3) == by)
        cx = ix[sel] & 7
        cy = 7 - (iy[sel] & 7)
        base_r = cy * P_IMG
        base_c = cx * P_IMG
        c = col[sel]
        r = row[sel]
        c0 = np.floor(c).astype(np.int32)
        r0 = np.floor(r).astype(np.int32)
        c1 = np.minimum(c0 + 1, P_IMG - 1)
        r1 = np.minimum(r0 + 1, P_IMG - 1)
        fc = (c - c0).astype(np.float32)
        fr = (r - r0).astype(np.float32)
        a = atlas[base_r + r0, base_c + c0].astype(np.float32)
        b = atlas[base_r + r0, base_c + c1].astype(np.float32)
        c_ = atlas[base_r + r1, base_c + c0].astype(np.float32)
        d = atlas[base_r + r1, base_c + c1].astype(np.float32)
        sample = a + (b - a) * fc
        sample = sample + (c_ + (d - c_) * fc - sample) * fr
        out[sel] = np.clip(np.rint(sample), 0, 255).astype(np.uint8)
    return out


def cell_bit(x, y):
    """Bit of a cube tile within its 8x8 atlas mask: column x & 7, row y & 7 (y up)."""
    return (y & 7) * 8 + (x & 7)


def raw_atlas(path):
    return np.fromfile(path, np.uint8).reshape(8 * P_IMG, 8 * P_IMG)


def atlas_cells(atlas):
    """View an atlas as [y & 7, x & 7, row, col] cells. Atlas row 0 is the top (y & 7 == 7)."""
    return atlas.reshape(8, P_IMG, 8, P_IMG).transpose(0, 2, 1, 3)[::-1]


def painted_mask(atlas):
    """Cells of a raw scratch atlas that hold anything. Undrawn cells are file holes (0)."""
    drawn = atlas_cells(atlas).max(axis=(2, 3)) > 0
    return sum(1 << (j * 8 + i) for j in range(8) for i in range(8) if drawn[j, i])


def undrawn_mask(atlas):
    """Cells of a decoded WebP atlas that were never drawn.

    An undrawn cell is a file hole, so its interior decodes to exact 0 (measured: at
    least 98% of pixels). A drawn cell had its 0 pixels replaced from WAC before
    packing, so even a shadowed crater floor at 1-4 DN is under 10% exact 0. Testing
    darkness instead would paint WAC over real shadow. WebP bleeds across cell
    edges, so the border is ignored.
    """
    inner = atlas_cells(atlas)[:, :, 8:-8, 8:-8]
    hole = (inner == 0).mean(axis=(2, 3)) > 0.5
    return sum(1 << (j * 8 + i) for j in range(8) for i in range(8) if hole[j, i])


def write_webp(path, raw, width, height):
    image = Image.frombytes('L', (width, height), raw)
    tmp = path + '.part'
    image.save(tmp, 'WEBP', quality=WEBP_Q, method=0)
    os.replace(tmp, path)
    return os.path.getsize(path)


class Packer:
    def __init__(self, out, decimate, scratch):
        self.out = out
        self.decimate = decimate
        self.scratch = scratch
        self.atlases = {}
        self.tiles = {}
        self.bytes = {face: 0 for face in range(6)}
        self.counts = {face: {level: 0 for level in range(COARSE, FINE + 1)} for face in range(6)}
        self.pending = []
        self.pool = ThreadPoolExecutor(max_workers=2)
        self.atlas_shape = (8 * P_IMG, 8 * P_IMG)
        os.makedirs(scratch, exist_ok=True)
        for folder in FOLDERS.values():
            os.makedirs(os.path.join(out, folder), exist_ok=True)

    def _atlas_file(self, level, face, bx, by):
        return os.path.join(self.scratch, f'{level}_{face}_{bx}_{by}.raw')

    def close(self):
        self.poll()
        self.pool.shutdown(wait=True)
        self.poll()

    def poll(self):
        still = []
        for face, level, fut in self.pending:
            if not fut.done():
                still.append((face, level, fut))
                continue
            size = fut.result()
            self.bytes[face] += size
            self.counts[face][level] += 1
            if level == FINE and self.counts[face][FINE] == N_BUNDLE * N_BUNDLE:
                print(f'FACE {face} level-10 atlases complete  {self.bytes[face] / 1e9:.2f} GB', flush=True)
        self.pending = still

    def add(self, face, x, y, img, src=0):
        self._add(FINE, face, x, y, img, src)
        if len(self.pending) > 8:
            self.poll()

    def resume_floor(self):
        """Earliest source tile still sitting in an open atlas, or None when all are sealed."""
        srcs = [slot['src'] for slot in self.atlases.values() if 'src' in slot]
        return min(srcs) if srcs else None

    def open_state(self):
        return [
            {
                'level': level, 'face': face, 'bx': bx, 'by': by,
                'n': int(slot['n']), 'mask': int(slot['mask']), 'src': int(slot['src']),
            }
            for (level, face, bx, by), slot in self.atlases.items()
        ]

    def painted(self):
        """Level-10 cells already drawn into open atlases, as (face, x, y)."""
        for (level, face, bx, by), slot in self.atlases.items():
            if level != FINE:
                continue
            for bit in range(64):
                if slot['mask'] >> bit & 1:
                    yield face, bx * 8 + (bit & 7), by * 8 + (bit >> 3)

    def restore(self, entries):
        kept = 0
        size = 8 * P_IMG * 8 * P_IMG
        for entry in entries:
            path = self._atlas_file(entry['level'], entry['face'], entry['bx'], entry['by'])
            if not os.path.isfile(path) or os.path.getsize(path) != size:
                continue
            key = (entry['level'], entry['face'], entry['bx'], entry['by'])
            # Manifests written before the mask existed only kept a count, which a
            # resumed overlap could inflate. The atlas pixels say which cells are drawn.
            mask = entry.get('mask')
            if mask is None:
                mask = painted_mask(raw_atlas(path))
            mask = int(mask)
            self.atlases[key] = {'n': bin(mask).count('1'), 'mask': mask, 'path': path, 'src': int(entry['src'])}
            kept += 1
        return kept

    def _add(self, level, face, x, y, img, src):
        bx, by = x >> 3, y >> 3
        cx, cy = x & 7, 7 - (y & 7)
        key = (level, face, bx, by)
        slot = self.atlases.get(key)
        path = self._atlas_file(level, face, bx, by)
        if slot is None:
            # A hole reads back as 0, same as the array this used to allocate.
            with open(path, 'wb') as handle:
                handle.truncate(8 * P_IMG * 8 * P_IMG)
            slot = {'n': 0, 'mask': 0, 'path': path, 'src': src}
            self.atlases[key] = slot
        mm = np.memmap(path, dtype=np.uint8, mode='r+', shape=self.atlas_shape)
        mm[cy * P_IMG:(cy + 1) * P_IMG, cx * P_IMG:(cx + 1) * P_IMG] = img
        del mm
        # Count each cell once. A cell drawn again (overlapping source tiles after a
        # resume) used to count twice and seal the atlas with cells still black.
        bit = 1 << cell_bit(x, y)
        if not slot['mask'] & bit:
            slot['mask'] |= bit
            slot['n'] += 1
        slot['src'] = src if 'src' not in slot else min(slot['src'], src)
        if self.decimate and level > COARSE:
            self.tiles[(level, face, x, y)] = (img, src)
            self._decimate(level, face, x, y)
        if slot['n'] == 64:
            mm = np.memmap(path, dtype=np.uint8, mode='r', shape=self.atlas_shape)
            raw = mm.tobytes()
            del mm
            os.remove(path)
            webp = os.path.join(self.out, FOLDERS[level], f'{face}_{bx}_{by}.webp')
            fut = self.pool.submit(write_webp, webp, raw, 8 * P_IMG, 8 * P_IMG)
            self.pending.append((face, level, fut))
            del self.atlases[key]
            if self.counts[face][FINE] == 0 or slot['n'] == 64:
                done = sum(self.counts[f][FINE] for f in range(6)) + sum(1 for f, lv, _ in self.pending if lv == FINE)
                if done % 256 == 0:
                    print(f'  queued level-10 bundles ~{done}  open atlases {len(self.atlases)}', flush=True)

    def _decimate(self, level, face, x, y):
        px, py = x >> 1, y >> 1
        children = {}
        srcs = []
        for j in (0, 1):
            for i in (0, 1):
                item = self.tiles.get((level, face, (px << 1) + i, (py << 1) + j))
                if item is None:
                    return
                child, child_src = item
                children[(i, j)] = child.astype(np.float32)
                srcs.append(child_src)
        coarse = np.clip(np.rint(smooth_decimate(assemble(children, P_IMG))), 0, 255).astype(np.uint8)
        for j in (0, 1):
            for i in (0, 1):
                self.tiles.pop((level, face, (px << 1) + i, (py << 1) + j), None)
        self._add(level - 1, face, px, py, coarse, min(srcs))


def load_done(out):
    done = np.zeros((6, 1 << FINE, 1 << FINE), np.uint8)
    folder = os.path.join(out, FOLDERS[FINE])
    bundles = 0
    if os.path.isdir(folder):
        for name in os.listdir(folder):
            if not name.endswith('.webp'):
                continue
            face_s, bx_s, by_s = name[:-5].split('_')
            face, bx, by = int(face_s), int(bx_s), int(by_s)
            done[face, bx * 8:(bx + 1) * 8, by * 8:(by + 1) * 8] = 1
            bundles += 1
    return done, bundles


def tile_from_atlas(atlas, x, y):
    cx, cy = x & 7, 7 - (y & 7)
    return atlas[cy * P_IMG:(cy + 1) * P_IMG, cx * P_IMG:(cx + 1) * P_IMG]


def atlas_path(out, level, face, bx, by):
    return os.path.join(out, FOLDERS[level], f'{face}_{bx}_{by}.webp')


def read_webp(path):
    return np.asarray(Image.open(path).convert('L'))


def drop_ancestors(out, face, bx, by):
    """Remove the coarser atlases built from a level-10 atlas, so they are rebuilt from it."""
    for level in range(FINE - 1, COARSE - 1, -1):
        bx, by = bx >> 1, by >> 1
        path = atlas_path(out, level, face, bx, by)
        if os.path.isfile(path):
            os.remove(path)


def wac_cells(img, face, bx, by, mask):
    """Fill every cell whose bit is clear in mask from the level-6 WAC imagery."""
    blank = np.zeros((P_IMG, P_IMG), np.uint8)
    cells = atlas_cells(img)
    for bit in range(64):
        if not mask >> bit & 1:
            cells[bit >> 3, bit & 7] = wac_fill(blank, face, bx * 8 + (bit & 7), by * 8 + (bit >> 3))


def seal_leftovers(out, scratch, faces=range(6)):
    """Seal every level-10 atlas still in scratch, then any atlas the ortho never reached.

    A leftover atlas is merged with the WebP of the same name when one exists (one
    sealed early, before the resume fix), and cells nothing drew come from WAC.
    Each atlas is written before its scratch file goes, so a kill only repeats work.
    """
    full = (1 << 64) - 1
    left = []
    if os.path.isdir(scratch):
        for name in sorted(os.listdir(scratch)):
            level, face, bx, by = (int(v) for v in name[:-4].split('_'))
            path = os.path.join(scratch, name)
            if level != FINE:
                os.remove(path)  # coarser levels are rebuilt from level 10 below
            elif os.path.getsize(path) == 64 * P_IMG * P_IMG:
                left.append((face, bx, by, path))
            else:
                os.remove(path)
    print(f'  sealing {len(left)} leftover level-10 atlases', flush=True)
    for i, (face, bx, by, path) in enumerate(left):
        img = raw_atlas(path).copy()
        mask = painted_mask(img)
        webp = atlas_path(out, FINE, face, bx, by)
        if os.path.isfile(webp):
            old = read_webp(webp)
            keep = full & ~mask & ~undrawn_mask(old)
            ours, theirs = atlas_cells(img), atlas_cells(old)
            for bit in range(64):
                if keep >> bit & 1:
                    ours[bit >> 3, bit & 7] = theirs[bit >> 3, bit & 7]
            mask |= keep
        wac_cells(img, face, bx, by, mask)
        drop_ancestors(out, face, bx, by)
        write_webp(webp, img.tobytes(), 8 * P_IMG, 8 * P_IMG)
        os.remove(path)
        if i % 64 == 63:
            print(f'  sealed {i + 1}/{len(left)}', flush=True)
    folder = os.path.join(out, FOLDERS[FINE])
    missing = [
        (face, bx, by)
        for face in faces for by in range(N_BUNDLE) for bx in range(N_BUNDLE)
        if not os.path.isfile(os.path.join(folder, f'{face}_{bx}_{by}.webp'))
    ]
    for i, (face, bx, by) in enumerate(missing):
        img = np.zeros((8 * P_IMG, 8 * P_IMG), np.uint8)
        wac_cells(img, face, bx, by, 0)
        drop_ancestors(out, face, bx, by)
        write_webp(atlas_path(out, FINE, face, bx, by), img.tobytes(), 8 * P_IMG, 8 * P_IMG)
        if i % 64 == 63:
            print(f'  filled {i + 1}/{len(missing)} from WAC', flush=True)
    print(f'sealed {len(left)} leftover and {len(missing)} WAC-only level-10 atlases', flush=True)


def _scan_one(path):
    return undrawn_mask(read_webp(path))


def repair_undrawn(out, workers):
    """Find level-10 atlases sealed with undrawn cells and fill those cells from WAC.

    These are atlases an older resume sealed early whose missing cells no source
    tile reached afterwards, so no leftover atlas holds them.

    Scan progress is saved beside the output, so a restart continues the scan.
    """
    state_path = os.path.join(BUILD, 'out', 'kaguya-repair.json')
    state = {'next': 0, 'undrawn': {}, 'fixed': 0}
    if os.path.isfile(state_path):
        with open(state_path) as handle:
            state.update(json.load(handle))
    if state.get('done'):
        return

    def save():
        tmp = state_path + '.part'
        with open(tmp, 'w') as handle:
            json.dump(state, handle)
        os.replace(tmp, state_path)

    folder = os.path.join(out, FOLDERS[FINE])
    names = sorted(name for name in os.listdir(folder) if name.endswith('.webp'))
    chunk = 512
    with Pool(workers) as pool:
        while state['next'] < len(names):
            part = names[state['next']:state['next'] + chunk]
            for name, mask in zip(part, pool.map(_scan_one, [os.path.join(folder, n) for n in part], chunksize=16)):
                if mask:
                    state['undrawn'][name] = mask
            state['next'] += len(part)
            save()
            print(f'  scanned {state["next"]}/{len(names)}, {len(state["undrawn"])} with undrawn cells', flush=True)
    full = (1 << 64) - 1
    for name in sorted(state['undrawn']):
        face, bx, by = (int(v) for v in name[:-5].split('_'))
        path = os.path.join(folder, name)
        img = read_webp(path).copy()
        wac_cells(img, face, bx, by, full & ~undrawn_mask(img))
        drop_ancestors(out, face, bx, by)
        write_webp(path, img.tobytes(), 8 * P_IMG, 8 * P_IMG)
        del state['undrawn'][name]
        state['fixed'] += 1
        save()
        print(f'  repaired {name}', flush=True)
    state['done'] = True
    save()
    print(f'repaired {state["fixed"]} level-10 atlases with undrawn cells', flush=True)


_atlas_cache = {}


def _coarse_one(job):
    out, level, face, bx, by = job
    child = level + 1

    def atlas(cbx, cby):
        key = (child, face, cbx, cby)
        image = _atlas_cache.get(key)
        if image is None:
            image = read_webp(atlas_path(out, child, face, cbx, cby))
            _atlas_cache[key] = image
            if len(_atlas_cache) > 8:
                _atlas_cache.pop(next(iter(_atlas_cache)))
        return image

    img = np.zeros((8 * P_IMG, 8 * P_IMG), np.uint8)
    for py in range(8):
        for px in range(8):
            x, y = bx * 8 + px, by * 8 + py
            children = {}
            for j in (0, 1):
                for i in (0, 1):
                    cx, cy = (x << 1) + i, (y << 1) + j
                    children[(i, j)] = tile_from_atlas(atlas(cx >> 3, cy >> 3), cx, cy).astype(np.float32)
            coarse = np.clip(np.rint(smooth_decimate(assemble(children, P_IMG))), 0, 255).astype(np.uint8)
            cell_x, cell_y = px, 7 - py
            img[cell_y * P_IMG:(cell_y + 1) * P_IMG, cell_x * P_IMG:(cell_x + 1) * P_IMG] = coarse
    write_webp(atlas_path(out, level, face, bx, by), img.tobytes(), 8 * P_IMG, 8 * P_IMG)


def rebuild_coarser(out, workers=1):
    """Fill any missing coarser imagery atlas from the level above it.

    Prints a line every 64 atlases: the supervisor kills a run whose log goes quiet.
    """
    for level in (FINE - 1, FINE - 2, COARSE):
        child = level + 1
        os.makedirs(os.path.join(out, FOLDERS[level]), exist_ok=True)
        child_dir = os.path.join(out, FOLDERS[child])
        have = set()
        if os.path.isdir(child_dir):
            for name in os.listdir(child_dir):
                if name.endswith('.webp'):
                    face_s, bx_s, by_s = name[:-5].split('_')
                    have.add((int(face_s), int(bx_s), int(by_s)))
        n = 1 << (level - 3)
        jobs = [
            (out, level, face, bx, by)
            for face in range(6) for by in range(n) for bx in range(n)
            if not os.path.isfile(atlas_path(out, level, face, bx, by))
            and all((face, bx * 2 + i, by * 2 + j) in have for j in (0, 1) for i in (0, 1))
        ]
        written = 0
        if workers > 1 and len(jobs) > 1:
            with Pool(workers) as pool:
                for _ in pool.imap_unordered(_coarse_one, jobs, chunksize=4):
                    written += 1
                    if written % 64 == 0:
                        print(f'  rebuilt {written}/{len(jobs)} level-{level}', flush=True)
        else:
            for job in jobs:
                _coarse_one(job)
                written += 1
                if written % 64 == 0:
                    print(f'  rebuilt {written}/{len(jobs)} level-{level}', flush=True)
        print(f'rebuilt {written} level-{level} atlases', flush=True)


def finish(out, work):
    """After the last source tile: seal what is left, repair early seals, rebuild 7-9."""
    workers = max(1, min(4, (os.cpu_count() or 2) - 2))
    seal_leftovers(out, os.path.join(work, 'atlases'))
    save_manifest(NX * NY - 1, [])
    repair_undrawn(out, workers)
    rebuild_coarser(out, workers)
    counts = []
    for level in range(COARSE, FINE + 1):
        folder = os.path.join(out, FOLDERS[level])
        have = sum(1 for name in os.listdir(folder) if name.endswith('.webp'))
        counts.append(f'level {level} {have}/{6 * (1 << (level - 3)) ** 2}')
    print('finished: ' + ', '.join(counts), flush=True)


class Window:
    """Sliding source window: a few JPEG2000 tiles, a vertical overlap, and the antimeridian wrap."""

    def __init__(self, work):
        self.work = work
        os.makedirs(work, exist_ok=True)
        self.tiles = []
        self.extra = []
        self.top_path = os.path.join(work, 'top.raw')
        self.next_path = os.path.join(work, 'next.raw')
        self.wrap_path = os.path.join(work, 'wrap.raw')
        self.cap_n = os.path.join(work, 'cap-north.raw')
        self.cap_s = os.path.join(work, 'cap-south.raw')
        self.next_mm = None
        self.capn_mm = None
        self.caps_mm = None

    def planes(self):
        return self.tiles + self.extra

    def add(self, tx, ty, width, height, raw_path):
        col0 = tx * TILE_W
        row0 = ty * TILE_H
        mm = np.memmap(raw_path, dtype=np.uint8, mode='r', shape=(height, width))
        if tx == 0:
            wrap = np.memmap(self.wrap_path, dtype=np.uint8, mode='w+', shape=(height, HANG))
            wrap[:] = mm[:, :HANG]
            wrap.flush()
            del wrap
            self.extra = [plane for plane in self.extra if plane['kind'] != 'wrap']
            self.extra.append({
                'kind': 'wrap', 'path': self.wrap_path, 'width': HANG, 'height': height,
                'col0': XSIZE, 'row0': row0,
            })
        if self.next_mm is None:
            # r+ keeps a prefix written before this row resumed. w+ would wipe it.
            shape = (VERT, XSIZE)
            ready = os.path.isfile(self.next_path) and os.path.getsize(self.next_path) == VERT * XSIZE
            self.next_mm = np.memmap(self.next_path, dtype=np.uint8, mode='r+' if ready else 'w+', shape=shape)
        self.next_mm[:, col0:col0 + width] = mm[height - VERT:height]
        if ty == 0:
            if self.capn_mm is None:
                self.capn_mm = np.memmap(self.cap_n, dtype=np.uint8, mode='w+', shape=(CAP_ROWS, XSIZE))
            self.capn_mm[:, col0:col0 + width] = mm[:CAP_ROWS]
        if ty == NY - 1:
            if self.caps_mm is None:
                self.caps_mm = np.memmap(self.cap_s, dtype=np.uint8, mode='w+', shape=(CAP_ROWS, XSIZE))
            self.caps_mm[:, col0:col0 + width] = mm[height - CAP_ROWS:height]
        del mm
        self.tiles.append({
            'kind': 'tile', 'path': raw_path, 'width': width, 'height': height, 'col0': col0, 'row0': row0, 'tx': tx,
        })
        same = [plane for plane in self.tiles if plane['row0'] == row0]
        drop = set(id(plane) for plane in same[:-4])
        kept = []
        for plane in self.tiles:
            if id(plane) in drop:
                os.remove(plane['path'])
            else:
                kept.append(plane)
        self.tiles = kept

    def finish_row(self, ty):
        if self.next_mm is not None:
            self.next_mm.flush()
            del self.next_mm
            self.next_mm = None
            os.replace(self.next_path, self.top_path)
        self.extra = [plane for plane in self.extra if plane['kind'] not in ('top', 'wrap')]
        if ty + 1 < NY:
            with open(os.path.join(self.work, 'top.ty'), 'w') as handle:
                handle.write(str(ty + 1))
            self.extra.append({
                'kind': 'top', 'path': self.top_path, 'width': XSIZE, 'height': VERT,
                'col0': 0, 'row0': (ty + 1) * TILE_H - VERT,
            })
        for plane in self.tiles:
            os.remove(plane['path'])
        self.tiles = []

    def preload_top(self, ty):
        if ty <= 0 or not os.path.isfile(self.top_path):
            return
        self.extra.append({
            'kind': 'top', 'path': self.top_path, 'width': XSIZE, 'height': VERT,
            'col0': 0, 'row0': ty * TILE_H - VERT,
        })

    def cap_plane(self, north):
        if north:
            if self.capn_mm is None:
                return None
            self.capn_mm.flush()
            return {'path': self.cap_n, 'width': XSIZE, 'height': CAP_ROWS, 'col0': 0, 'row0': 0}
        if self.caps_mm is None:
            return None
        self.caps_mm.flush()
        return {
            'path': self.cap_s, 'width': XSIZE, 'height': CAP_ROWS,
            'col0': 0, 'row0': YSIZE - CAP_ROWS,
        }


def ingest(planes, tiles, done, packer, east, north, src):
    hits = 0
    for start in range(0, len(tiles), 2048):
        batch = tiles[start:start + 2048]
        for (face, x, y), img in sample_batch(planes, batch, east, north):
            img = wac_fill(img, face, x, y)
            packer.add(face, x, y, img, src)
            done[face, x, y] = 1
            hits += 1
    return hits


def polar_pass(window, done, packer, east, north, north_pole):
    face = 4 if north_pole else 5
    tiles = [
        (face, x, y)
        for y in range(512 - 48, 512 + 48)
        for x in range(512 - 48, 512 + 48)
        if done[face, x, y] == 0
    ]
    plane = window.cap_plane(north_pole)
    if plane is None:
        print(f'polar face {face} skipped, cap was not built', flush=True)
        return
    hits = ingest([plane], tiles, done, packer, east, north, 0 if north_pole else (NY - 1) * NX)
    print(f'polar face {face} filled {hits} of {len(tiles)} cap tiles', flush=True)


def tile_index_path():
    return os.path.join(BUILD, 'out', 'kaguya-tile-index.json')


def header_file():
    return os.path.join(BUILD, 'out', 'kaguya-main-header.bin')


def load_index():
    path = tile_index_path()
    if not os.path.isfile(path):
        return {}
    with open(path) as handle:
        raw = json.load(handle)
    return {int(key): int(value) for key, value in raw.items()}


def save_index(index):
    path = tile_index_path()
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + '.part'
    with open(tmp, 'w') as handle:
        json.dump({str(key): int(value) for key, value in sorted(index.items())}, handle)
        handle.write('\n')
    os.replace(tmp, path)


def save_header(header):
    path = header_file()
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + '.part'
    with open(tmp, 'wb') as handle:
        handle.write(header)
    os.replace(tmp, path)


def load_header():
    path = header_file()
    if not os.path.isfile(path):
        return None
    with open(path, 'rb') as handle:
        return handle.read()


def reset_work(work, keep_atlases):
    """Drop decoded tiles from a dead run. Keep a finished row-overlap strip.

    Open-atlas files are kept when a manifest points at them, so a restart
    does not have to repaint cubes that were already sampled.
    """
    os.makedirs(work, exist_ok=True)
    keep = {'top.raw', 'top.ty'}
    for name in os.listdir(work):
        if name in keep or (keep_atlases and name == 'atlases'):
            continue
        path = os.path.join(work, name)
        if os.path.isdir(path):
            for child in os.listdir(path):
                child_path = os.path.join(path, child)
                if os.path.isfile(child_path):
                    os.remove(child_path)
            os.rmdir(path)
        else:
            os.remove(path)


def floor_path():
    return os.path.join(BUILD, 'out', 'kaguya-resume.json')


def manifest_path():
    return os.path.join(BUILD, 'out', 'kaguya-atlases.json')


def load_manifest():
    path = manifest_path()
    if not os.path.isfile(path):
        return {'last': -1, 'open': []}
    with open(path) as handle:
        data = json.load(handle)
    data.setdefault('last', -1)
    data.setdefault('open', [])
    return data


def save_manifest(last, entries):
    path = manifest_path()
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + '.part'
    with open(tmp, 'w') as handle:
        json.dump({'last': int(last), 'open': entries}, handle)
        handle.write('\n')
    os.replace(tmp, path)


def load_floor():
    """Earliest source tile that was still in an open atlas when the last tile finished."""
    path = floor_path()
    if not os.path.isfile(path):
        return 0
    with open(path) as handle:
        return int(json.load(handle)['floor'])


def save_floor(floor):
    path = floor_path()
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + '.part'
    with open(tmp, 'w') as handle:
        json.dump({'floor': int(floor)}, handle)
        handle.write('\n')
    os.replace(tmp, path)


def reopen_at(floor, index, header):
    """Reopen three tiles before the unfinished atlases, staying inside the row."""
    if floor >= NX * NY:
        return None
    start = max((floor // NX) * NX, max(0, floor - 3))
    if start and header is not None and start in index:
        return start, index[start]
    return 0, 0


def repack_tile(header, body, x0, y0, width, height):
    """One mosaic tile as its own codestream, still on the full-canvas grid.

    The extracted parts keep their original tile index. Grok only schedules
    tile 0 from a one-tile header, so each part's index is cleared. The canvas
    offsets stay at the tile's real column and row.
    """
    out = bytearray(patch_siz(header, x0, y0, width, height))
    pos = 0
    while pos + 12 <= len(body):
        if body[pos:pos + 2] == b'\xff\xd9':
            break
        if body[pos:pos + 2] != b'\xff\x90':
            raise RuntimeError(f'expected SOT in extracted tile at {pos}')
        psot = int.from_bytes(body[pos + 6:pos + 10], 'big')
        if psot < 12 or pos + psot > len(body):
            raise RuntimeError(f'tile part length {psot} at {pos}')
        part = bytearray(body[pos:pos + psot])
        part[4:6] = b'\x00\x00'
        out += part
        pos += psot
    out += b'\xff\xd9'
    return bytes(out)


def fetch_j2k(url, index, index_map, header, dest):
    start = index_map[index]
    end = index_map[index + 1]
    body = dest + '.body'
    subprocess.check_call(CURL + ['-r', f'{start}-{end - 1}', '-o', body, url])
    tx, ty = index % NX, index // NX
    x0, y0 = tx * TILE_W, ty * TILE_H
    width = min(TILE_W, XSIZE - x0)
    height = min(TILE_H, YSIZE - y0)
    with open(body, 'rb') as src:
        payload = src.read()
    os.remove(body)
    with open(dest, 'wb') as handle:
        handle.write(repack_tile(header, payload, x0, y0, width, height))


def fill_overlap(work, filename, row, tx0, tx1, index, header):
    """Bottom VERT rows of tiles tx0:tx1 in a JPEG2000 row, for the sampler overlap."""
    path = os.path.join(work, filename)
    mm = np.memmap(path, dtype=np.uint8, mode='w+', shape=(VERT, XSIZE))
    try:
        for tx in range(tx0, tx1):
            tile = row * NX + tx
            dest = os.path.join(work, f'overlap-{tile}.j2k')
            fetch_j2k(URL, tile, index, header, dest)
            width = min(TILE_W, XSIZE - tx * TILE_W)
            height = min(TILE_H, YSIZE - row * TILE_H)
            strip = decode_rows(dest, width, height - VERT, height, tx * TILE_W, row * TILE_H)
            mm[:, tx * TILE_W:tx * TILE_W + width] = strip
            os.remove(dest)
            print(f'  overlap row {row} tile {tile}', flush=True)
    except Exception:
        if os.path.isfile(path):
            os.remove(path)
        raise
    else:
        mm.flush()
    finally:
        del mm
    return path


def rss_mb():
    try:
        for line in open('/proc/self/status'):
            if line.startswith('VmRSS:'):
                return int(line.split()[1]) // 1024
    except OSError:
        return 0
    return 0


def run_stream():
    east, north = load_shift()
    print(f'shift {east:.0f} m east, {north:.0f} m north', flush=True)
    out = os.path.join(BUILD, 'out', 't')
    work = os.path.join(BUILD, 'src', 'kaguya-work')
    free = shutil.disk_usage(out).free
    print(f'free disk {free / 1e9:.0f} GB', flush=True)
    if free < 40 * 10 ** 9:
        raise SystemExit('less than 40 GB free')
    done, existing = load_done(out)
    index = load_index()
    header = load_header()
    manifest = load_manifest()
    ingested_through = int(manifest['last'])
    if ingested_through >= NX * NY - 1:
        print('manifest is past the last source tile', flush=True)
        finish(out, work)
        return
    if ingested_through >= 0 and header is not None and index:
        nxt = ingested_through + 1
        start = max((nxt // NX) * NX, max(0, nxt - 3))
        if start and start not in index:
            print(f'no byte index for tile {start}; reading from the start', flush=True)
            start, offset, ingested_through = 0, 0, -1
        else:
            offset = index.get(start, 0) if start else 0
    else:
        start, offset, ingested_through = 0, 0, -1
    print(
        f'last finished tile {ingested_through}, reopening at {start}, offset {offset}, '
        f'{existing} sealed level-10 atlases',
        flush=True,
    )
    reset_work(work, keep_atlases=ingested_through >= 0)
    ty = start // NX
    tx = start % NX
    stamp_path = os.path.join(work, 'top.ty')
    stamp = None
    if os.path.isfile(stamp_path):
        try:
            stamp = int(open(stamp_path).read().strip())
        except ValueError:
            stamp = None
    if ty == 0 or stamp != ty:
        for name in ('top.raw', 'top.ty'):
            path = os.path.join(work, name)
            if os.path.isfile(path):
                os.remove(path)
        if ty > 0:
            if header is None or any((ty - 1) * NX + i not in index for i in range(NX)) or ty * NX not in index:
                print(f'no overlap index for row {ty}; reading from the start', flush=True)
                start, offset, tx, ty, ingested_through = 0, 0, 0, 0, -1
            else:
                print(f'rebuilding overlap above row {ty}', flush=True)
                fill_overlap(work, 'top.raw', ty - 1, 0, NX, index, header)
                with open(stamp_path, 'w') as handle:
                    handle.write(str(ty))
    if tx > 0 and ingested_through >= 0:
        print(f'rebuilding row {ty} overlap before column {tx}', flush=True)
        fill_overlap(work, 'next.raw', ty, 0, tx, index, header)
    packer = Packer(out, decimate=existing == 0, scratch=os.path.join(work, 'atlases'))
    if ingested_through >= 0:
        restored = packer.restore(manifest['open'])
        # Cells already in an open atlas are done. Only sealed atlases used to count,
        # so the overlap after a resume drew these cells again.
        for face, x, y in packer.painted():
            done[face, x, y] = 1
        print(f'restored {restored} open atlases', flush=True)
    window = Window(work)
    window.preload_top(ty)
    queue = Queue(maxsize=1)

    def note(tile_index, file_offset):
        if index.get(tile_index) == file_offset:
            return
        index[tile_index] = file_offset
        save_index(index)

    def produce():
        try:
            for item in iter_tiles(URL, work, offset, header if offset else None, note, index):
                queue.put(item)
            queue.put(None)
        except Exception as exc:
            queue.put(exc)

    threading.Thread(target=produce, daemon=True).start()
    t0 = time.time()
    try:
        while True:
            item = queue.get()
            if item is None:
                break
            if isinstance(item, Exception):
                raise item
            index_i, tx_i, ty_i, width, height, path = item
            if index_i < start:
                os.remove(path)
                continue
            raw_path = path + '.raw'
            started = time.time()
            decode_raw(path, width, height, raw_path, tx_i * TILE_W, ty_i * TILE_H)
            os.remove(path)
            window.add(tx_i, ty_i, width, height, raw_path)
            if index_i <= ingested_through:
                print(
                    f'tile {index_i} ({tx_i},{ty_i}) window only  {time.time() - started:.0f}s'
                    f'  total {time.time() - t0:.0f}s  rss {rss_mb()} MB',
                    flush=True,
                )
            else:
                tiles = candidates(tx_i * TILE_W, ty_i * TILE_H, width, height, done)
                hits = ingest(window.planes(), tiles, done, packer, east, north, index_i)
                # Atlas pages are written back lazily. Sync them once per tile, before the
                # manifest says this tile is done, instead of once per image.
                os.sync()
                save_manifest(index_i, packer.open_state())
                packer.poll()
                gb = ' '.join(f'{packer.bytes[face] / 1e9:.2f}' for face in range(6))
                print(
                    f'tile {index_i} ({tx_i},{ty_i}) hits {hits}/{len(tiles)}  {time.time() - started:.0f}s'
                    f'  total {time.time() - t0:.0f}s  rss {rss_mb()} MB  GB {gb}',
                    flush=True,
                )
            if tx_i == NX - 1:
                if ty_i == 0:
                    polar_pass(window, done, packer, east, north, True)
                window.finish_row(ty_i)
                covered = [int(done[face].sum()) for face in range(6)]
                print(f'row {ty_i} done, tiles per face {covered}', flush=True)
        polar_pass(window, done, packer, east, north, False)
    finally:
        packer.close()
    # The south cap is drawn after the last tile's manifest. Record it before finishing.
    save_manifest(NX * NY - 1, packer.open_state())
    covered = [int(done[face].sum()) for face in range(6)]
    print(f'sampled tiles per face {covered}', flush=True)
    print('bytes GB ' + ' '.join(f'{packer.bytes[face] / 1e9:.3f}' for face in range(6)), flush=True)
    finish(out, work)


def measure(j2k, tx, ty, lat, lon, half_deg=0.3):
    """Phase-correlate ortho gradients with an SLDEM hillshade and print the shift."""
    from sldem import Lola, Sldem
    half = int(round(half_deg / PX))
    width = min(TILE_W, XSIZE - tx * TILE_W)
    col = int(round((lon + 180.0) / PX - 0.5)) - tx * TILE_W
    row = int(round((90.0 - lat) / PX - 0.5)) - ty * TILE_H
    if col - half < 0 or row - half < 0 or col + half > width or row + half > min(TILE_H, YSIZE - ty * TILE_H):
        raise SystemExit(f'window of {half_deg}° does not fit in tile {tx},{ty} at {lat},{lon}')
    image = decode_rows(
        j2k, width, row - half, row + half, tx * TILE_W, ty * TILE_H,
    )[:, col - half:col + half].astype(np.float32)
    root = os.path.join(BUILD, 'src')
    dem_src = Sldem(os.path.join(root, 'sldem2015'), Lola(os.path.join(root, 'lola', 'ldem_128.img')))
    lats = lat + (half - np.arange(image.shape[0]) - 0.5) * PX
    lons = lon + (np.arange(image.shape[1]) - half + 0.5) * PX
    lat_g, lon_g = np.meshgrid(lats, lons, indexing='ij')
    dem = np.asarray(dem_src.metres(lat_g, lon_g, 40.0), np.float32)
    ortho_g = np.hypot(*np.gradient(image))
    dem_g = np.hypot(*np.gradient(dem))
    ortho_g = (ortho_g - ortho_g.mean()) / (ortho_g.std() + 1e-6)
    dem_g = (dem_g - dem_g.mean()) / (dem_g.std() + 1e-6)
    spec = np.fft.rfft2(ortho_g) * np.conj(np.fft.rfft2(dem_g))
    spec /= np.abs(spec) + 1e-9
    corr = np.fft.fftshift(np.fft.irfft2(spec, s=ortho_g.shape))
    cy, cx = corr.shape[0] // 2, corr.shape[1] // 2
    radius = min(cy - 1, int(round(8000 / (M_PER_DEG * PX))))
    sub = corr[cy - radius:cy + radius + 1, cx - radius:cx + radius + 1].copy()
    peak = np.unravel_index(int(sub.argmax()), sub.shape)
    dy, dx = int(peak[0] - radius), int(peak[1] - radius)
    score = float(sub[peak])
    sub[max(0, peak[0] - 4):peak[0] + 5, max(0, peak[1] - 4):peak[1] + 5] = -1
    second = float(sub.max())
    east = dx * PX * M_PER_DEG * np.cos(np.radians(lat))
    north = -dy * PX * M_PER_DEG
    print(
        f'lat {lat:.2f} lon {lon:.2f}  {dx} px / {east:.0f} m east, {-dy} px / {north:.0f} m north'
        f'  score {score:.4f} second {second:.4f} ratio {score / (second + 1e-9):.2f}'
    )
    os.makedirs('/tmp/kaguya-measure', exist_ok=True)
    Image.fromarray(np.clip(image, 0, 255).astype(np.uint8)).save(f'/tmp/kaguya-measure/ortho-{lat:.1f}.png')
    shade = dem_g - dem_g.min()
    shade = (255 * shade / (shade.max() + 1e-6)).astype(np.uint8)
    Image.fromarray(shade).save(f'/tmp/kaguya-measure/relief-{lat:.1f}.png')
    return east, north, score, second


def self_test():
    from cube import dir_to_latlon, st_to_dir, tile_st
    face, x, y = 0, 512, 480
    s_grid, t_grid = tile_st(10, x, y, P_IMG)
    lat, lon = dir_to_latlon(st_to_dir(face, s_grid, t_grid))
    col = (lon + 180.0) / PX - 0.5
    row = (90.0 - lat) / PX - 0.5
    c0 = int(np.floor(col.min())) - 4
    r0 = int(np.floor(row.min())) - 4
    c1 = int(np.ceil(col.max())) + 5
    r1 = int(np.ceil(row.max())) + 5
    height, width = r1 - r0, c1 - c0
    plane = (((np.arange(height) + r0)[:, None] * 3 + (np.arange(width) + c0)[None, :]) & 255).astype(np.uint8)
    path = os.path.join(BUILD, 'kaguya-self.raw')
    plane.tofile(path)
    local_c = col - c0
    local_r = row - r0
    c0i = np.floor(local_c).astype(np.int32)
    r0i = np.floor(local_r).astype(np.int32)
    fc = local_c - c0i
    fr = local_r - r0i
    a = plane[r0i, c0i].astype(np.float64)
    b = plane[r0i, c0i + 1].astype(np.float64)
    c = plane[r0i + 1, c0i].astype(np.float64)
    d = plane[r0i + 1, c0i + 1].astype(np.float64)
    ref = np.clip(np.rint(a + (b - a) * fc + ((c + (d - c) * fc) - (a + (b - a) * fc)) * fr), 0, 255).astype(np.uint8)
    got = dict(sample_batch([{
        'path': path, 'width': width, 'height': height, 'col0': c0, 'row0': r0,
    }], [(face, x, y), (2, 10, 10)], 0.0, 0.0))
    if (face, x, y) not in got or (2, 10, 10) in got:
        raise SystemExit('sampler coverage check failed')
    diff = np.abs(got[(face, x, y)].astype(np.int16) - ref.astype(np.int16))
    if int(diff.max()) > 1:
        raise SystemExit(f'sampler error {int(diff.max())} DN')
    atlas = wac_atlas(0, 0, 0)
    if atlas.shape != (8 * P_IMG, 8 * P_IMG):
        raise SystemExit(f'unexpected WAC atlas {atlas.shape}')
    blank = np.zeros((P_IMG, P_IMG), np.uint8)
    filled = wac_fill(blank, 0, 4, 4)
    if int(filled.max()) == 0:
        raise SystemExit('WAC fill produced an empty tile')
    os.remove(path)
    full = np.ones((6, 1 << FINE, 1 << FINE), np.uint8)
    if needs_tile(0, 0, 2000, 2000, full):
        raise SystemExit('needs_tile saw work on a full mask')
    root = os.path.join(BUILD, 'kaguya-packer-test')
    scratch = os.path.join(root, 'scratch')
    shutil.rmtree(root, ignore_errors=True)
    packer = Packer(root, decimate=False, scratch=scratch)
    for ty in range(8):
        for tx in range(8):
            packer.add(1, tx, ty, np.full((P_IMG, P_IMG), 30 + tx + 8 * ty, np.uint8))
    packer.close()
    atlas = np.asarray(Image.open(os.path.join(root, 'g', '1_0_0.webp')).convert('L'))
    cell_x, cell_y = 3, 5
    cx, cy = cell_x, 7 - cell_y
    got = int(atlas[cy * P_IMG + P_IMG // 2, cx * P_IMG + P_IMG // 2])
    want = 30 + cell_x + 8 * cell_y
    if abs(got - want) > 2:
        raise SystemExit(f'atlas cell mismatch {got}, wanted {want}')
    if os.listdir(scratch):
        raise SystemExit('atlas scratch was not removed')
    shutil.rmtree(root)
    resume_test()
    print('kaguya self-test ok')


def resume_test():
    """A resumed run must not count a cell twice, and leftovers must seal without undrawn cells."""
    root = os.path.join(BUILD, 'kaguya-resume-test')
    scratch = os.path.join(root, 'scratch')
    shutil.rmtree(root, ignore_errors=True)
    cells = [(x, y) for y in range(8) for x in range(8)]
    packer = Packer(root, decimate=False, scratch=scratch)
    for x, y in cells[:40]:
        packer.add(2, x, y, np.full((P_IMG, P_IMG), 100, np.uint8), 5)
    state = packer.open_state()
    packer.close()
    # A manifest from before the mask existed: the restore reads the cells from the pixels.
    for entry in state:
        del entry['mask']
    done, _ = load_done(root)
    packer = Packer(root, decimate=False, scratch=scratch)
    packer.restore(state)
    for face, x, y in packer.painted():
        done[face, x, y] = 1
    if int(done[2].sum()) != 40:
        raise SystemExit(f'restore marked {int(done[2].sum())} cells done, wanted 40')
    # The next source tile overlaps the last 8 cells drawn, then brings 16 more.
    for x, y in cells[32:56]:
        packer.add(2, x, y, np.full((P_IMG, P_IMG), 100, np.uint8), 6)
    if os.path.isfile(os.path.join(root, 'g', '2_0_0.webp')):
        raise SystemExit('an atlas sealed before all 64 cells were drawn')
    packer.close()
    # An atlas sealed early by the old count: its top row black, those cells left in scratch.
    early = np.full((8 * P_IMG, 8 * P_IMG), 90, np.uint8)
    atlas_cells(early)[7, :] = 0
    write_webp(os.path.join(root, 'g', '2_1_0.webp'), early.tobytes(), 8 * P_IMG, 8 * P_IMG)
    late = np.zeros((8 * P_IMG, 8 * P_IMG), np.uint8)
    atlas_cells(late)[7, :3] = 120
    late.tofile(os.path.join(scratch, f'{FINE}_2_1_0.raw'))
    # faces=() keeps the test from writing a WAC atlas for every empty bundle; wac_cells is checked below.
    seal_leftovers(root, scratch, faces=())
    if os.listdir(scratch):
        raise SystemExit('leftover atlases stayed in scratch')
    for name in ('2_0_0', '2_1_0'):
        img = read_webp(os.path.join(root, 'g', f'{name}.webp'))
        if undrawn_mask(img):
            raise SystemExit(f'atlas {name} sealed with undrawn cells')
    merged = atlas_cells(read_webp(os.path.join(root, 'g', '2_1_0.webp')))
    if abs(int(merged[7, 1, 192, 192]) - 120) > 3 or abs(int(merged[3, 3, 192, 192]) - 90) > 3:
        raise SystemExit('leftover atlas did not merge with the early seal')
    blank = np.zeros((8 * P_IMG, 8 * P_IMG), np.uint8)
    wac_cells(blank, 1, 40, 70, 0)
    if undrawn_mask(blank):
        raise SystemExit('a WAC-only atlas has undrawn cells')
    # A shadowed but drawn cell (1-4 DN, never exact 0 before encoding) is not a hole.
    shadow = np.full((8 * P_IMG, 8 * P_IMG), 80, np.uint8)
    rng = np.random.default_rng(0)
    atlas_cells(shadow)[2, 5] = rng.integers(1, 5, (P_IMG, P_IMG), dtype=np.uint8)
    path = os.path.join(root, 'shadow.webp')
    write_webp(path, shadow.tobytes(), 8 * P_IMG, 8 * P_IMG)
    if undrawn_mask(read_webp(path)):
        raise SystemExit('a shadowed cell was taken for an undrawn one')
    shutil.rmtree(root)


def smoke():
    """Decode a short strip of the northwest tile and check one sampled cube tile against it."""
    j2k = os.path.join(BUILD, 'src', 'kaguya-tile0.j2k')
    y0, y1 = 150000, 152000
    width = TILE_W
    raw_path = os.path.join(BUILD, 'kaguya-smoke.raw')
    image = decode_rows(j2k, width, y0, y1)
    image.tofile(raw_path)
    done = np.ones((6, 1 << FINE, 1 << FINE), np.uint8)
    # Open a band of face 2 (far side, lon near 180) so the sampler has something to find.
    done[:, :, :] = 1
    tiles = candidates(0, y0, width, y1 - y0, np.zeros_like(done))
    hits = list(sample_batch([{
        'path': raw_path, 'width': width, 'height': y1 - y0, 'col0': 0, 'row0': y0,
    }], tiles[:4000], 0.0, 0.0))
    if not hits:
        raise SystemExit(f'smoke sampled nothing from {len(tiles)} candidates')
    (face, x, y), img = hits[0]
    from cube import dir_to_latlon, st_to_dir, tile_st
    s_grid, t_grid = tile_st(10, x, y, P_IMG)
    lat, lon = dir_to_latlon(st_to_dir(face, s_grid, t_grid))
    col = (lon + 180.0) / PX - 0.5
    row = (90.0 - lat) / PX - 0.5
    worst = 0.0
    for py, px in ((0, 0), (P_IMG // 2, P_IMG // 2), (P_IMG - 1, P_IMG - 1)):
        c = col[py, px]
        r = row[py, px] - y0
        c0i, r0i = int(np.floor(c)), int(np.floor(r))
        fc, fr = c - c0i, r - r0i
        a = float(image[r0i, c0i])
        b = float(image[r0i, min(c0i + 1, width - 1)])
        c_ = float(image[min(r0i + 1, image.shape[0] - 1), c0i])
        d = float(image[min(r0i + 1, image.shape[0] - 1), min(c0i + 1, width - 1)])
        ref = a + (b - a) * fc
        ref = ref + (c_ + (d - c_) * fc - ref) * fr
        worst = max(worst, abs(int(img[py, px]) - ref))
    if worst > 1.5:
        raise SystemExit(f'smoke pixel error {worst:.1f}')
    os.remove(raw_path)
    print(f'smoke ok, {len(hits)} tiles, max error {worst:.2f} DN, face {face} {x},{y}')


def main():
    args = sys.argv[1:]
    if args == ['--self-test']:
        self_test()
        return
    if args == ['--smoke']:
        smoke()
        return
    if args and args[0] == '--measure':
        j2k, tx, ty, lat, lon = args[1], int(args[2]), int(args[3]), float(args[4]), float(args[5])
        half = float(args[6]) if len(args) > 6 else 0.3
        measure(j2k, tx, ty, lat, lon, half)
        return
    if args and args[0] == '--apply-shift':
        save_shift(float(args[1]), float(args[2]), args[3] if len(args) > 3 else '')
        print(f'wrote {shift_path()}')
        return
    run_stream()


if __name__ == '__main__':
    main()
