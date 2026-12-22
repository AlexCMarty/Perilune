#!/usr/bin/env python3
"""Measure how far the Kaguya imagery sits from the terrain, and keep the shift map.

The Kaguya ortho mosaic is made of 3x3 degree JAXA tiles, each with its own
position error. This compares built level-7 imagery with the level-8 elevation
tiles, which are on the LOLA control network, one JAXA tile at a time.

    python3 kaguya_align.py measure TILES RESULT.npy    # TILES holds d/, usually $PERILUNE_BUILD/out/t
    python3 kaguya_align.py check RESULT.npy            # report, exit 1 if the imagery is misaligned
    python3 kaguya_align.py map RESULT.npy              # write kaguya-shift.json from an unshifted build
    python3 kaguya_align.py map RESULT.npy --add        # refine the map used for the build measured

Slopes facing the sun are bright, so in each JAXA tile the image is regressed on
the east slope, the north slope and the slope magnitude. The offset is the shift
where that regression explains most of the image. Offsets are metres east and
north: positive means the imagery shows ground that far east or north of its true
place.

Needs SciPy as well as NumPy and Pillow, about 17 GB of scratch in
$PERILUNE_BUILD/align, and the elevation atlases. Missing atlases are downloaded.
"""
import json
import os
import subprocess
import sys
import time
from multiprocessing import Pool

for name in ('OMP_NUM_THREADS', 'OPENBLAS_NUM_THREADS'):
    os.environ.setdefault(name, '1')

import numpy as np
from PIL import Image
from scipy import fft, ndimage

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from cube import FACES, G_DEM, R_MOON
from sample import BUILD

SHIFT_MAP = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'kaguya-shift.json')
ELEVATION_URL = 'https://tiles.alexmarty.dev/t/e'
SCRATCH = os.path.join(BUILD, 'align')
CELL = 3                    # degrees per JAXA tile
ROWS, COLS = 60, 120
IMG_ATLAS = 8 * 383         # level-7 atlas pitch in pixels
IMG_STEP = 2                # the mosaic keeps every second pixel, 111 m
DEM_ATLAS = 8 * (G_DEM - 1)
IMG_N = 16 * IMG_ATLAS // IMG_STEP + 1
DEM_N = 32 * DEM_ATLAS + 1
PPD = 252                   # measuring grid, pixels per degree
MPP = np.pi * R_MOON / 180 / PPD
FINE_M, BROAD_M = 100, 1250  # the band kept from image and terrain, metres
MARGIN = 0.25               # degrees read around a tile
SEARCH_M, WIDE_M = 1000, 6000
# Columns of a result: south edge, west edge, window (0 is the whole tile, 1-9 its
# overlapping quarters), east, north, fit there, fit unmoved, second-best fit, in range.
LAT, LON, WINDOW, EAST, NORTH, FIT, FIT0, SECOND, INSIDE = range(9)
WEAK_FIT = 0.12             # look further afield below this
LEAST_FIT = 0.05            # mare tiles fit poorly but consistently
AGREE_M = 150
BASIS = np.stack([np.stack(face) for face in FACES])

_mosaics = {}


def mosaic_path(face, kind):
    return os.path.join(SCRATCH, f'face{face}_{kind}.npy')


def fetch_elevation(folder):
    """Download the level-8 elevation atlases that `folder` lacks."""
    os.makedirs(folder, exist_ok=True)
    names = [f'{f}_{x}_{y}.png' for f in range(6) for x in range(32) for y in range(32)]
    missing = [name for name in names if not os.path.isfile(os.path.join(folder, name))]
    if not missing:
        return
    print(f'downloading {len(missing)} elevation atlases', flush=True)
    config = ''.join(f'url = "{ELEVATION_URL}/{name}"\noutput = "{folder}/{name}"\n' for name in missing)
    subprocess.run(
        ['curl', '-fsS', '--retry', '5', '--retry-all-errors', '--remove-on-error', '-Z', '--parallel-max', '24', '-K', '-'],
        input=config.encode(), check=True,
    )


def paste_image(job):
    tiles, face, bx, by = job
    atlas = np.asarray(Image.open(os.path.join(tiles, 'd', f'{face}_{bx}_{by}.webp')).convert('L'))
    # Neighbouring cells repeat their shared edge.
    keep = np.r_[np.arange(8 * 384).reshape(8, 384)[:, :383].ravel(), 8 * 384 - 1]
    smooth = ndimage.gaussian_filter(atlas[np.ix_(keep, keep)].astype(np.float32), 0.8)[::IMG_STEP, ::IMG_STEP]
    out = np.load(mosaic_path(face, 'img'), mmap_mode='r+')
    size = IMG_ATLAS // IMG_STEP
    row, col = (15 - by) * size, bx * size
    out[row:row + size + 1, col:col + size + 1] = np.clip(smooth + 0.5, 0, 255).astype(np.uint8)


def paste_elevation(job):
    folder, face, bx, by = job
    atlas = np.asarray(Image.open(os.path.join(folder, f'{face}_{bx}_{by}.png'))).astype(np.int32)
    out = np.load(mosaic_path(face, 'dem'), mmap_mode='r+')
    row0, col0 = (31 - by) * DEM_ATLAS, bx * DEM_ATLAS
    for r in range(8):
        for c in range(8):
            pair = atlas[r * 2 * G_DEM:(r + 1) * 2 * G_DEM, c * G_DEM:(c + 1) * G_DEM]
            word = (pair[:G_DEM] << 8) | pair[G_DEM:]
            tile = np.where(word & 1, -((word + 1) >> 1), word >> 1).cumsum(0).cumsum(1)
            row, col = row0 + r * (G_DEM - 1), col0 + c * (G_DEM - 1)
            out[row:row + G_DEM, col:col + G_DEM] = tile


def build_mosaics(pool, tiles, elevation):
    os.makedirs(SCRATCH, exist_ok=True)
    for face in range(6):
        np.lib.format.open_memmap(mosaic_path(face, 'img'), 'w+', np.uint8, (IMG_N, IMG_N))
        pool.map(paste_image, [(tiles, face, x, y) for x in range(16) for y in range(16)], chunksize=4)
        if not os.path.isfile(mosaic_path(face, 'dem.done')):
            np.lib.format.open_memmap(mosaic_path(face, 'dem'), 'w+', np.int16, (DEM_N, DEM_N))
            pool.map(paste_elevation, [(elevation, face, x, y) for x in range(32) for y in range(32)], chunksize=16)
            open(mosaic_path(face, 'dem.done'), 'w').close()


def bilinear(grid, row, col):
    top = grid.shape[0] - 1.001
    row, col = np.clip(row, 0, top), np.clip(col, 0, top)
    r, c = row.astype(np.int32), col.astype(np.int32)
    fr, fc = (row - r).astype(np.float32), (col - c).astype(np.float32)
    upper = grid[r, c].astype(np.float32) * (1 - fc) + grid[r, c + 1].astype(np.float32) * fc
    lower = grid[r + 1, c].astype(np.float32) * (1 - fc) + grid[r + 1, c + 1].astype(np.float32) * fc
    return upper * (1 - fr) + lower * fr


def sample_faces(lat, lon):
    """Image and elevation at a grid of positions."""
    la, lo = np.radians(lat), np.radians(lon)
    direction = np.stack([np.cos(la) * np.cos(lo), np.cos(la) * np.sin(lo), np.sin(la)], -1)
    along = direction @ BASIS[:, 0].T
    nearest = along.argmax(-1)
    out = {kind: np.zeros(lat.shape, np.float32) for kind in ('img', 'dem')}
    for face in np.unique(nearest):
        here = nearest == face
        s, t = (np.arctan(direction[here] @ BASIS[face, axis] / along[here][:, face]) * 4 / np.pi for axis in (1, 2))
        for kind, values in out.items():
            if (face, kind) not in _mosaics:
                _mosaics[face, kind] = np.load(mosaic_path(face, kind), mmap_mode='r')
            grid = _mosaics[face, kind]
            size = grid.shape[0] - 1
            values[here] = bilinear(grid, (1 - t) / 2 * size, (s + 1) / 2 * size)
    return out['img'], out['dem']


def read_tile(south, west):
    """The image and its three terrain regressors for one JAXA tile, north up."""
    span = CELL + 2 * MARGIN
    steps = (np.arange(int(round(span * PPD))) + 0.5) / PPD
    lat = np.clip(south + CELL + MARGIN - steps, -89.99, 89.99)
    lat, lon = np.meshgrid(lat, west - MARGIN + steps, indexing='ij')
    image, height = sample_faces(lat, lon)
    down, right = np.gradient(height)
    east, north = right / np.cos(np.radians(lat)).astype(np.float32), -down
    narrow = np.cos(np.radians(south + CELL / 2))
    pad = int(MARGIN * PPD)

    def band(values):
        fine, broad = (ndimage.gaussian_filter(values, (m / MPP, m / MPP / narrow), truncate=3) for m in (FINE_M, BROAD_M))
        return (fine - broad)[pad:-pad, pad:-pad]

    return band(image), [band(x) for x in (east, north, np.hypot(east, north))]


def fit_offset(image, terrain, reach_rows, reach_cols):
    """Offset in pixels (right, up) where the terrain best explains the image."""
    rows, cols = image.shape
    taper = np.outer(np.hanning(rows + 2)[1:-1], np.hanning(cols + 2)[1:-1]).astype(np.float32)
    shape = fft.next_fast_len(rows + reach_rows), fft.next_fast_len(cols + reach_cols)

    def prepare(x):
        limit = 5 * (np.median(np.abs(x)) * 1.48 + 1e-6)
        x = np.clip(x, -limit, limit) * taper
        x = x - taper * (x.sum() / taper.sum())
        return x / (np.sqrt((x * x).sum()) + 1e-9)

    terrain = [prepare(x) for x in terrain]
    gram = np.array([[float((a * b).sum()) for b in terrain] for a in terrain])
    inverse = np.linalg.inv(gram + 1e-4 * np.eye(3))
    spectrum = fft.rfft2(prepare(image), shape)
    window = np.ix_(np.arange(-reach_rows, reach_rows + 1), np.arange(-reach_cols, reach_cols + 1))
    cross = np.stack([fft.irfft2(spectrum * np.conj(fft.rfft2(x, shape)), shape)[window] for x in terrain])
    fit = np.einsum('iab,ij,jab->ab', cross, inverse, cross)
    r, c = np.unravel_index(fit.argmax(), fit.shape)
    inside = 0 < r < 2 * reach_rows and 0 < c < 2 * reach_cols

    def vertex(before, peak, after):
        bend = before - 2 * peak + after
        return 0.5 * (before - after) / bend if bend < 0 else 0.0

    dr = vertex(fit[r - 1, c], fit[r, c], fit[r + 1, c]) if inside else 0.0
    dc = vertex(fit[r, c - 1], fit[r, c], fit[r, c + 1]) if inside else 0.0
    best, unmoved = float(fit[r, c]), float(fit[reach_rows, reach_cols])
    fit[max(0, r - 3):r + 4, max(0, c - 3):c + 4] = 0
    return c - reach_cols + dc, reach_rows - r - dr, best, unmoved, float(fit.max()), inside


def measure_tile(job):
    south, west = job
    image, terrain = read_tile(south, west)
    narrow = np.cos(np.radians(south + CELL / 2))
    size = image.shape[0]
    half, step = size // 2, size // 4
    windows = [(0, 0, size)] + [(r * step, c * step, half) for r in range(3) for c in range(3)]

    def run(reach):
        rows = []
        for i, (r, c, n) in enumerate(windows):
            part = np.s_[r:r + n, c:c + n]
            reach_cols = min(int(reach / MPP / narrow), n // 2)
            right, up, *rest = fit_offset(image[part], [x[part] for x in terrain], min(int(reach / MPP), n // 2), reach_cols)
            rows.append((south, west, i, right * MPP * narrow, up * MPP, *rest))
        return rows

    rows = run(SEARCH_M)
    apart = np.median([np.hypot(row[EAST] - rows[0][EAST], row[NORTH] - rows[0][NORTH]) for row in rows[1:]])
    if not rows[0][INSIDE] or rows[0][FIT] < WEAK_FIT or apart > AGREE_M:
        rows = run(WIDE_M)
    return rows


def measure(tiles, result, elevation):
    fetch_elevation(elevation)
    began = time.time()
    jobs = [(south, west) for south in range(-90, 90, CELL) for west in range(-180, 180, CELL)]
    with Pool() as pool:
        build_mosaics(pool, tiles, elevation)
        print(f'mosaics ready after {time.time() - began:.0f}s', flush=True)
        rows = []
        for i, tile in enumerate(pool.imap_unordered(measure_tile, jobs, chunksize=4), 1):
            rows += tile
            if i % 720 == 0:
                print(f'measured {i}/{len(jobs)} tiles, {time.time() - began:.0f}s', flush=True)
    rows = np.array(rows, float)
    np.save(result, rows[np.lexsort((rows[:, WINDOW], rows[:, LON], rows[:, LAT]))])


def grids(rows):
    """Whole-tile offsets (north to south, west to east, east/north) and which ones to believe.

    A tile counts when the best shift is inside the search range, explains the image,
    and either its own quarters or a neighbour to the north or south agree. Neighbours
    share their lighting and orbits in that direction only.
    """
    whole = rows[rows[:, WINDOW] == 0]
    parts = rows[rows[:, WINDOW] > 0].reshape(-1, 9, rows.shape[1])
    order = ((90 - CELL - whole[:, LAT]) / CELL).astype(int), ((whole[:, LON] + 180) / CELL).astype(int)
    offsets = np.full((ROWS, COLS, 2), np.nan)
    offsets[order] = whole[:, [EAST, NORTH]]
    apart = np.linalg.norm(parts[:, :, [EAST, NORTH]] - whole[:, None, [EAST, NORTH]], axis=-1)
    clear = np.zeros((ROWS, COLS), bool)
    clear[order] = (whole[:, INSIDE] > 0) & (whole[:, FIT] >= LEAST_FIT)
    agree = np.zeros((ROWS, COLS), bool)
    agree[order] = np.median(apart, axis=1) < AGREE_M
    near = np.linalg.norm(offsets[1:] - offsets[:-1], axis=-1) < AGREE_M
    near &= clear[1:] & clear[:-1]
    agree[1:] |= near
    agree[:-1] |= near
    return offsets, clear & agree


def make_map(rows, add):
    offsets, good = grids(rows)
    out = np.zeros((ROWS, COLS, 2))
    filled = zero = 0
    for r in range(ROWS):
        for c in range(COLS):
            if good[r, c]:
                out[r, c] = offsets[r, c]
                continue
            # Same longitude, so the same orbits and lighting.
            near = [i for i in range(max(0, r - 3), min(ROWS, r + 4)) if good[i, c]]
            if near:
                closest = min(abs(i - r) for i in near)
                out[r, c] = np.mean([offsets[i, c] for i in near if abs(i - r) == closest], axis=0)
                filled += 1
            else:
                zero += 1
    if add:
        with open(SHIFT_MAP) as handle:
            out += np.array(json.load(handle)['offsets_m'])
    save_map(out)
    print(f'{int(good.sum())} tiles measured, {filled} taken from the nearest in the same column, {zero} left unmoved')


def save_map(offsets):
    lines = ',\n'.join('  ' + json.dumps([[int(round(e)), int(round(n))] for e, n in row], separators=(',', ':')) for row in offsets)
    with open(SHIFT_MAP + '.part', 'w') as handle:
        handle.write('{\n"about": "Metres east and north each 3 degree Kaguya mosaic tile is displaced. '
                     'Rows run north to south from 90N, columns east from 180W. Written by kaguya_align.py.",\n'
                     f'"offsets_m": [\n{lines}\n]\n}}\n')
    os.replace(SHIFT_MAP + '.part', SHIFT_MAP)


def check(rows):
    offsets, good = grids(rows)
    error = np.linalg.norm(offsets, axis=-1)
    print(f'{int(good.sum())} of {ROWS * COLS} tiles measurable')
    for north in range(90, -90, -15):
        band = np.s_[(90 - north) // CELL:(105 - north) // CELL]
        if good[band].any():
            values = error[band][good[band]]
            print(f'lat {north - 15:4d}..{north:3d}  tiles {len(values):4d}  median {np.median(values):4.0f} m  p90 {np.percentile(values, 90):4.0f} m')
    middle, high = np.percentile(error[good], [50, 90])
    fine = middle <= 60 and high <= 150
    print(f'all  median {middle:.0f} m  p90 {high:.0f} m  {"aligned" if fine else "MISALIGNED"}')
    return fine


def main():
    args = [a for a in sys.argv[1:] if a != '--add']
    if len(args) in (3, 4) and args[0] == 'measure':
        measure(args[1], args[2], args[3] if len(args) == 4 else os.path.join(SCRATCH, 'e'))
    elif len(args) == 2 and args[0] == 'check':
        if not check(np.load(args[1])):
            raise SystemExit(1)
    elif len(args) == 2 and args[0] == 'map':
        make_map(np.load(args[1]), '--add' in sys.argv)
    else:
        raise SystemExit(__doc__)


if __name__ == '__main__':
    main()
