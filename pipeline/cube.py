"""Cube-sphere tiling shared definitions. Must match the JS renderer exactly."""
import numpy as np

R_MOON = 1737400.0
P_IMG = 384          # image tile size (edge-centred samples)
G_DEM = 129          # dem tile size (edge-centred samples)
MAX_IMG_LEVEL = 10
MAX_WAC_LEVEL = 6
MAX_DEM_LEVEL = 8
FOLDERS = {5: 'b', 6: 'c', 7: 'd', 8: 'e', 9: 'f', 10: 'g'}  # 8x8 atlases of each level

# face: (n, r, u)
FACES = [
    ((1, 0, 0), (0, 1, 0), (0, 0, 1)),
    ((0, 1, 0), (-1, 0, 0), (0, 0, 1)),
    ((-1, 0, 0), (0, -1, 0), (0, 0, 1)),
    ((0, -1, 0), (1, 0, 0), (0, 0, 1)),
    ((0, 0, 1), (0, 1, 0), (-1, 0, 0)),
    ((0, 0, -1), (0, 1, 0), (1, 0, 0)),
]
FACES = [tuple(np.array(v, dtype=np.float64) for v in f) for f in FACES]


def tile_st(level, x, y, n):
    """s,t grids (n x n), row 0 at top (high t)."""
    size = 2.0 / (1 << level)
    s0 = -1.0 + x * size
    t0 = -1.0 + y * size
    k = np.arange(n, dtype=np.float64) / (n - 1)
    s = s0 + size * k
    t = t0 + size * (1.0 - k)
    S, T = np.meshgrid(s, t)
    return S, T


def st_to_dir(face, S, T):
    n, r, u = FACES[face]
    a = np.tan(S * np.pi / 4)
    b = np.tan(T * np.pi / 4)
    d = n[None, None, :] + a[..., None] * r[None, None, :] + b[..., None] * u[None, None, :]
    d /= np.linalg.norm(d, axis=-1, keepdims=True)
    return d


def dir_to_latlon(d):
    lat = np.degrees(np.arcsin(np.clip(d[..., 2], -1, 1)))
    lon = np.degrees(np.arctan2(d[..., 1], d[..., 0]))
    return lat, lon


def latlon_to_dir(lat, lon):
    lat, lon = np.radians(lat), np.radians(lon)
    return np.stack((np.cos(lat) * np.cos(lon), np.cos(lat) * np.sin(lon), np.sin(lat)), axis=-1)
