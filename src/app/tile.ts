import { ELEVATION_LEVELS, FACE_ARC_M, IMAGE_LEVELS, IMAGE_TILE_PX, MESH_SIDE, MOON_RADIUS_M, PACKED_IMAGE_LEVELS, type Vec3 } from '../geo/constants';
import { dirST, faceOf } from '../geo/cube';
import { len, scl, sub } from '../geo/vec';
import { demFromAtlas, type DemGrid } from '../terrain/dem';
import type { GeomResponse } from '../terrain/protocol';
import { cellOf } from '../tiles/cell';
import { strideError } from '../tiles/stride';
import { MissingTile, type BundleCache } from './bundles';
import type { JobPool } from './jobs';
import { copyRedChannel } from './red-channel';

export interface TileHost {
  gl: WebGL2RenderingContext;
  aniso: EXT_texture_filter_anisotropic | null;
  maxAniso: number;
  indexBuffer: WebGLBuffer;
  counters: { epoch: number; liveGeoms: number };
  bundles: BundleCache;
  jobs: JobPool;
}

type TileState = -1 | 0 | 1 | 2;

const redScratch = new Uint8Array(IMAGE_TILE_PX * IMAGE_TILE_PX);
let uploadCanvas: HTMLCanvasElement | null = null;
let uploadCtx: CanvasRenderingContext2D | null = null;

/**
 * Firefox uploads a cropped ImageBitmap through texImage2D as the underlying
 * source image, so each tile would display its whole atlas. Copy the crop's
 * red channel out before the upload.
 */
function croppedRed(bitmap: ImageBitmap): Uint8Array {
  if (bitmap.width !== IMAGE_TILE_PX || bitmap.height !== IMAGE_TILE_PX) {
    throw new Error(`unexpected tile bitmap ${bitmap.width}x${bitmap.height}`);
  }
  if (!uploadCtx) {
    uploadCanvas = document.createElement('canvas');
    uploadCanvas.width = IMAGE_TILE_PX;
    uploadCanvas.height = IMAGE_TILE_PX;
    uploadCtx = uploadCanvas.getContext('2d', { willReadFrequently: true });
  }
  if (!uploadCtx) throw new Error('2d context unavailable');
  uploadCtx.drawImage(bitmap, 0, 0);
  copyRedChannel(uploadCtx.getImageData(0, 0, IMAGE_TILE_PX, IMAGE_TILE_PX).data, redScratch);
  return redScratch;
}

/** One cube-sphere quadtree node: bounds, streamed elevation, and an optional GPU mesh. */
export class Tile {
  readonly key: string;
  readonly s0: number;
  readonly t0: number;
  readonly sz: number;
  readonly cdir: Vec3;
  readonly es: Vec3;
  readonly et: Vec3;
  readonly rr: number;
  readonly sizeM: number;
  c: Vec3;
  hmin = -9500;
  hmax = 11000;
  state: TileState = 0;
  seen = 0;
  distance = 0;
  six = 0;
  siy = 0;
  dead = false;
  dem: Float32Array | null = null;
  /** Grid the `dem` samples belong to. A missing fine tile keeps an ancestor's grid. */
  demGrid: DemGrid | null = null;
  tex: WebGLTexture | null = null;
  vao: WebGLVertexArrayObject | null = null;
  vbo: WebGLBuffer | null = null;
  H: Float32Array | null = null;
  children: [Tile, Tile, Tile, Tile] | null = null;
  private bitmap: ImageBitmap | null = null;
  private strideErrors: Float32Array | null = null;
  private boundsMin = Number.NaN;
  private boundsMax = Number.NaN;
  private cachedBounds: [Vec3, number] = [[0, 0, 0], 0];

  constructor(
    private readonly host: TileHost,
    readonly L: number,
    readonly f: number,
    readonly x: number,
    readonly y: number,
    readonly parent: Tile | null,
  ) {
    this.key = `${L}/${f}/${x}/${y}`;
    const size = 2 / (1 << L);
    this.s0 = -1 + x * size;
    this.t0 = -1 + y * size;
    this.sz = size;
    this.cdir = dirST(f, this.s0 + size / 2, this.t0 + size / 2);
    this.c = scl(this.cdir, MOON_RADIUS_M);
    let radius = 0;
    for (const [a, b] of [[0, 0], [1, 0], [0, 1], [1, 1], [0.5, 0], [0, 0.5], [1, 0.5], [0.5, 1]] as const) {
      radius = Math.max(radius, len(sub(scl(dirST(f, this.s0 + a * size, this.t0 + b * size), MOON_RADIUS_M), this.c)));
    }
    this.rr = radius;
    const corner = (a: number, b: number): Vec3 => scl(dirST(f, this.s0 + a * size, this.t0 + b * size), MOON_RADIUS_M);
    this.es = sub(corner(1, 0.5), corner(0, 0.5));
    this.et = sub(corner(0.5, 1), corner(0.5, 0));
    this.sizeM = FACE_ARC_M / (1 << L);
  }

  get bounds(): readonly [Vec3, number] {
    if (this.boundsMin !== this.hmin || this.boundsMax !== this.hmax) {
      const mid = (this.hmin + this.hmax) / 2;
      const half = (this.hmax - this.hmin) / 2;
      this.cachedBounds = [scl(this.cdir, MOON_RADIUS_M + mid), this.rr + half + 1];
      this.boundsMin = this.hmin;
      this.boundsMax = this.hmax;
    }
    return this.cachedBounds;
  }

  strideErr(ix: number, iy: number): number {
    const key = iy * 7 + ix;
    if (!this.strideErrors) this.strideErrors = new Float32Array(49).fill(-1);
    const cached = this.strideErrors[key];
    if (cached !== undefined && cached >= 0) return cached;
    if (!this.H) throw new Error(`height grid missing for ${this.key}`);
    const err = strideError(this.H, ix, iy);
    this.strideErrors[key] = err;
    return err;
  }

  /** Nearest loaded imagery, walking from this tile toward the root. */
  imageryAnchor(): Tile {
    let tile: Tile | null = this;
    while (tile && !tile.tex) tile = tile.parent;
    return tile ?? this;
  }

  async load(): Promise<void> {
    this.state = 1;
    try {
      await this.ensureElevation();
      await this.ensureImagery();
      const grid = this.demGrid;
      const parentGrid = this.L === 0 ? grid : this.parent?.demGrid ?? null;
      if (!grid || !parentGrid) throw new Error(`dem not ready ${this.key}`);
      const mesh = await this.host.jobs.geom({
        L: this.L,
        f: this.f,
        x: this.x,
        y: this.y,
        dem: grid,
        demP: parentGrid,
      });
      if (this.dead) return;
      this.upload(mesh);
      this.state = 2;
      this.host.counters.epoch++;
    } catch (err) {
      console.warn(err);
      this.state = -1;
      window.setTimeout(() => {
        if (!this.dead) {
          this.state = 0;
          this.host.counters.epoch++;
        }
      }, 3000);
    }
  }

  private async ensureImagery(): Promise<void> {
    if (this.L <= PACKED_IMAGE_LEVELS || this.L > IMAGE_LEVELS || this.bitmap) return;
    const [name, cx, cy] = cellOf(this.L, this.f, this.x, this.y);
    try {
      const bundle = await this.host.bundles.getImagery(name);
      const atlas = await this.host.bundles.atlas(bundle);
      this.bitmap = await createImageBitmap(atlas, cx * IMAGE_TILE_PX, cy * IMAGE_TILE_PX, IMAGE_TILE_PX, IMAGE_TILE_PX);
    } catch (err) {
      if (!(err instanceof MissingTile)) throw err;
    }
  }

  private async ensureElevation(): Promise<void> {
    if (this.L <= PACKED_IMAGE_LEVELS) {
      const [name, cx, cy] = cellOf(this.L, this.f, this.x, this.y);
      const bundle = await this.host.bundles.get(name);
      this.dem = demFromAtlas(bundle.dem, bundle.width, cx, cy);
      this.demGrid = { L: this.L, x: this.x, y: this.y, data: this.dem };
      const atlas = await this.host.bundles.atlas(bundle);
      this.bitmap = await createImageBitmap(atlas, cx * IMAGE_TILE_PX, cy * IMAGE_TILE_PX, IMAGE_TILE_PX, IMAGE_TILE_PX);
      return;
    }
    if (this.L <= ELEVATION_LEVELS) {
      const [name, cx, cy] = cellOf(this.L, this.f, this.x, this.y);
      try {
        const bundle = await this.host.bundles.getElevation(name);
        this.dem = demFromAtlas(bundle.dem, bundle.width, cx, cy);
        this.demGrid = { L: this.L, x: this.x, y: this.y, data: this.dem };
        return;
      } catch (err) {
        if (!(err instanceof MissingTile)) throw err;
      }
    }
    const inherited = inheritedElevation(this);
    this.dem = inherited.data;
    this.demGrid = inherited;
  }

  private upload(mesh: GeomResponse): void {
    const gl = this.host.gl;
    if (this.bitmap) {
      const red = croppedRed(this.bitmap);
      const tex = gl.createTexture();
      if (!tex) throw new Error('texture allocation failed');
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, IMAGE_TILE_PX, IMAGE_TILE_PX, 0, gl.RED, gl.UNSIGNED_BYTE, red);
      gl.generateMipmap(gl.TEXTURE_2D);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      if (this.host.aniso) gl.texParameterf(gl.TEXTURE_2D, this.host.aniso.TEXTURE_MAX_ANISOTROPY_EXT, this.host.maxAniso);
      this.bitmap.close();
      this.bitmap = null;
      this.tex = tex;
    }
    const vao = gl.createVertexArray();
    const vbo = gl.createBuffer();
    if (!vao || !vbo) throw new Error('mesh buffer allocation failed');
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, mesh.buf, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 44, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 44, 12);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 4, gl.SHORT, true, 44, 24);
    gl.enableVertexAttribArray(3);
    gl.vertexAttribPointer(3, 4, gl.SHORT, true, 44, 32);
    gl.enableVertexAttribArray(4);
    gl.vertexAttribPointer(4, 2, gl.UNSIGNED_SHORT, true, 44, 40);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.host.indexBuffer);
    gl.bindVertexArray(null);
    this.vao = vao;
    this.vbo = vbo;
    this.H = mesh.H;
    this.hmin = mesh.hmin;
    this.hmax = mesh.hmax;
    this.c = mesh.center;
    this.host.counters.liveGeoms++;
  }

  makeChildren(): void {
    if (this.children) return;
    const level = this.L + 1;
    this.children = [
      new Tile(this.host, level, this.f, 2 * this.x, 2 * this.y, this),
      new Tile(this.host, level, this.f, 2 * this.x + 1, 2 * this.y, this),
      new Tile(this.host, level, this.f, 2 * this.x, 2 * this.y + 1, this),
      new Tile(this.host, level, this.f, 2 * this.x + 1, 2 * this.y + 1, this),
    ];
    for (const child of this.children) {
      child.hmin = this.hmin - 50;
      child.hmax = this.hmax + 50;
    }
  }

  childrenReady(): boolean {
    return this.children !== null && this.children.every((child) => child.state === 2);
  }

  freeChildren(): void {
    if (!this.children) return;
    for (const child of this.children) {
      child.freeChildren();
      child.free();
    }
    this.children = null;
  }

  free(): void {
    this.dead = true;
    this.host.counters.epoch++;
    const gl = this.host.gl;
    if (this.vao) {
      gl.deleteVertexArray(this.vao);
      if (this.vbo) gl.deleteBuffer(this.vbo);
      this.host.counters.liveGeoms--;
    }
    if (this.tex) gl.deleteTexture(this.tex);
    if (this.bitmap) this.bitmap.close();
    this.vao = null;
    this.vbo = null;
    this.tex = null;
    this.H = null;
    this.dem = null;
    this.demGrid = null;
    this.bitmap = null;
  }

  heightAt(s: number, t: number): number {
    if (!this.H) throw new Error(`height grid missing for ${this.key}`);
    const u = Math.min(1, Math.max(0, (s - this.s0) / this.sz)) * (MESH_SIDE - 1);
    const v = Math.min(1, Math.max(0, 1 - (t - this.t0) / this.sz)) * (MESH_SIDE - 1);
    const i = Math.min(MESH_SIDE - 2, Math.floor(u));
    const j = Math.min(MESH_SIDE - 2, Math.floor(v));
    const fx = u - i;
    const fy = v - j;
    const a = this.H[j * MESH_SIDE + i] ?? 0;
    const b = this.H[j * MESH_SIDE + i + 1] ?? 0;
    const c = this.H[(j + 1) * MESH_SIDE + i] ?? 0;
    const d = this.H[(j + 1) * MESH_SIDE + i + 1] ?? 0;
    const top = a + (b - a) * fx;
    const bot = c + (d - c) * fx;
    return top + (bot - top) * fy;
  }
}

function inheritedElevation(tile: Tile): DemGrid {
  let parent = tile.parent;
  while (parent) {
    if (parent.demGrid) return parent.demGrid;
    parent = parent.parent;
  }
  throw new Error(`no elevation above ${tile.key}`);
}

export function groundHeight(roots: readonly Tile[], direction: Vec3): number | null {
  const [face, s, t] = faceOf(direction);
  let tile = roots[face];
  if (!tile || tile.state !== 2) return null;
  while (tile.children && tile.childrenReady()) {
    const half = tile.sz / 2;
    const i = s >= tile.s0 + half ? 1 : 0;
    const j = t >= tile.t0 + half ? 1 : 0;
    tile = tile.children[j * 2 + i] ?? tile;
  }
  return tile.heightAt(s, t);
}
