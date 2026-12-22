/** Atlas folders of levels 5–10. Matches `FOLDERS` in `pipeline/cube.py`. */
const FOLDERS = 'bcdefg';

/**
 * Address of a quadtree cell inside a packed imagery/elevation bundle.
 * The layout matches `layout()` in `pipeline/pack2.py`.
 * Levels 5–10 use the same 8×8 packing. `d/` and `e/` are shared by elevation
 * PNGs and Kaguya imagery WebPs; `f/` and `g/` are imagery only.
 * Returns [bundle name, column, row] with row 0 at the bottom of the atlas.
 */
export function cellOf(level: number, face: number, x: number, y: number): [string, number, number] {
  if (level === 0) return ['base', face, 0];
  if (level === 1) return ['base', face, 1 + x + 2 * y];
  if (level === 2) return [`l2/${face}`, x, 3 - y];
  if (level <= 4) {
    const shift = level - 1;
    const X = x >> shift;
    const Y = y >> shift;
    const name = `a/${face}_${X}_${Y}`;
    if (level === 4) return [name, x - (X << 3), 7 - (y - (Y << 3))];
    return [name, 8 + x - (X << 2), 3 - (y - (Y << 2))];
  }
  const folder = FOLDERS[level - 5];
  if (!folder) throw new RangeError(`level ${level} is not packed`);
  return [`${folder}/${face}_${x >> 3}_${y >> 3}`, x & 7, 7 - (y & 7)];
}
