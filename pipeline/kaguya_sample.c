/* Sample cube-sphere imagery tiles out of raw uint8 raster planes.
 *
 * stdin:
 *   <shift map path, or - for none>
 *   <nplanes>
 *   <path> <width> <height> <col0> <row0>     repeated nplanes times
 *   <ntiles>
 *   <face> <x> <y>                            repeated ntiles times
 *
 * stdout, per tile: one status byte, then 384*384 bytes when status is 1.
 * Status 0 means at least one sample fell outside the planes.
 *
 * Coordinates match pipeline/cube.py. Source pixels are the Kaguya ortho:
 * longitude -180 + (col+0.5)*PX, latitude 90 - (row+0.5)*PX.
 *
 * The mosaic is made of 3x3 degree JAXA tiles, each with its own position error.
 * The shift map is text: CELLS_LAT * CELLS_LON pairs of east and north metres,
 * from the north-west tile, row by row. A pair says how far east and north of its
 * true place the mosaic shows the ground, so the sampler looks that far away.
 * Offsets step at a tile edge and are never blended across it.
 */
#include <fcntl.h>
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <unistd.h>

#define P 384
#define STEP 16
#define XSIZE 1474593      /* columns around the Moon */
#define IMAGE_COLS 1474577 /* the mosaic's last 16 columns are empty, so column 0 comes next */
#define PX 0.000244135
#define M_PER_DEG (2.0 * M_PI * 1737400.0 / 360.0)
#define CELL_DEG 3.0
#define CELLS_LAT 60
#define CELLS_LON 120
#define CELL_PX (CELL_DEG / PX)

static const double FACES[6][3][3] = {
    {{1, 0, 0}, {0, 1, 0}, {0, 0, 1}},
    {{0, 1, 0}, {-1, 0, 0}, {0, 0, 1}},
    {{-1, 0, 0}, {0, -1, 0}, {0, 0, 1}},
    {{0, -1, 0}, {1, 0, 0}, {0, 0, 1}},
    {{0, 0, 1}, {0, 1, 0}, {-1, 0, 0}},
    {{0, 0, -1}, {0, 1, 0}, {1, 0, 0}},
};

typedef struct {
    uint8_t *data;
    int width, height, col0, row0;
    size_t bytes;
} Plane;

static Plane planes[8];
static int nplanes;
static double shift_east[CELLS_LAT][CELLS_LON], shift_north[CELLS_LAT][CELLS_LON]; /* m */
static double max_shift; /* source rows */
static int pix[64], ns;
static int seg0[P], seg1[P];
static double frac[P];

static void die(const char *msg) {
    fprintf(stderr, "kaguya_sample: %s\n", msg);
    exit(1);
}

static void init_grid(void) {
    ns = 0;
    for (int p = 0; p < P; p += STEP) pix[ns++] = p;
    if (pix[ns - 1] != P - 1) pix[ns++] = P - 1;
    int s = 0;
    for (int p = 0; p < P; p++) {
        while (s + 1 < ns - 1 && pix[s + 1] <= p) s++;
        seg0[p] = s;
        seg1[p] = s + 1;
        frac[p] = (double)(p - pix[s]) / (double)(pix[s + 1] - pix[s]);
    }
}

/* Cosine of the latitude of a source row. Floored so a shift near a pole stays finite. */
static double row_cos(double row) {
    return fmax(cos((90.0 - (row + 0.5) * PX) * M_PI / 180.0), 0.05);
}

static int cell_of(double pos, int count) {
    int cell = (int)floor((pos + 0.5) / CELL_PX);
    return cell < 0 ? 0 : cell >= count ? count - 1 : cell;
}

static int col_cell(double col) {
    if (col < -0.5) col += XSIZE;
    if (col >= XSIZE - 0.5) col -= XSIZE;
    return cell_of(col, CELLS_LON);
}

/* The mosaic column that shows a moved position, carried across 180 degrees. */
static double fold_col(double col) {
    if (col < 0) return col + IMAGE_COLS;
    if (col >= IMAGE_COLS) return col - IMAGE_COLS;
    return col;
}

static void add_shift(int cy, int cx, double coslat, double *col, double *row) {
    *col += shift_east[cy][cx] / (M_PER_DEG * PX * coslat);
    *row -= shift_north[cy][cx] / (M_PER_DEG * PX);
}

/* Move a ground position to where the mosaic shows it, choosing between two JAXA
 * tiles near an edge. A tile is right when the moved position is still inside it.
 * Where tiles were pulled apart neither is, and the tile under the ground wins. */
static void shift_pixel(double *col, double *row) {
    if (*col >= XSIZE - 0.5) *col -= XSIZE;
    int cy = cell_of(*row, CELLS_LAT), cx = cell_of(*col, CELLS_LON);
    double coslat = row_cos(*row);
    double c = *col, r = *row;
    add_shift(cy, cx, coslat, &c, &r);
    c = fold_col(c);
    int ny = cell_of(r, CELLS_LAT), nx = cell_of(c, CELLS_LON);
    if (ny != cy || nx != cx) {
        double c2 = *col, r2 = *row;
        /* The same ground, counted from the other tile's side of 180 degrees. */
        if (nx - cx > CELLS_LON / 2) c2 += XSIZE;
        if (cx - nx > CELLS_LON / 2) c2 -= XSIZE;
        add_shift(ny, nx, coslat, &c2, &r2);
        if (cell_of(r2, CELLS_LAT) == ny && c2 >= 0 && c2 < IMAGE_COLS && cell_of(c2, CELLS_LON) == nx) {
            c = c2;
            r = r2;
        }
    }
    *col = c;
    *row = r;
}

static void lonlat_to_colrow(double lon, double lat, double *col, double *row) {
    *col = (lon + 180.0) / PX - 0.5;
    *row = (90.0 - lat) / PX - 0.5;
}

/* a and b are the tangents of a face position's s and t. */
static inline void tan_to_colrow(int face, double a, double b, double *col, double *row) {
    const double *n = FACES[face][0];
    const double *r = FACES[face][1];
    const double *u = FACES[face][2];
    double dx = n[0] + a * r[0] + b * u[0];
    double dy = n[1] + a * r[1] + b * u[1];
    double dz = n[2] + a * r[2] + b * u[2];
    double inv = 1.0 / sqrt(dx * dx + dy * dy + dz * dz);
    double lat = asin(fmax(-1.0, fmin(1.0, dz * inv))) * (180.0 / M_PI);
    double lon = atan2(dy * inv, dx * inv) * (180.0 / M_PI);
    lonlat_to_colrow(lon, lat, col, row);
}

static void st_to_colrow(int face, double s, double t, double *col, double *row) {
    tan_to_colrow(face, tan(s * M_PI / 4.0), tan(t * M_PI / 4.0), col, row);
}

/* c0 <= c1 and r0 <= r1. */
static int bbox_hits(double c0, double c1, double r0, double r1) {
    double pad_r = 16.0 + max_shift;
    double pad_c = 16.0 + max_shift / fmin(row_cos(r0), row_cos(r1));
    c0 -= pad_c;
    c1 += pad_c;
    r0 -= pad_r;
    r1 += pad_r;
    for (int i = 0; i < nplanes; i++) {
        Plane *p = &planes[i];
        if (r1 < p->row0 || r0 >= p->row0 + p->height) continue;
        double pc0 = p->col0, pc1 = p->col0 + p->width;
        if (!(c1 < pc0 || c0 >= pc1)) return 1;
        if (!(c1 + XSIZE < pc0 || c0 + XSIZE >= pc1)) return 1;
        if (!(c1 - XSIZE < pc0 || c0 - XSIZE >= pc1)) return 1;
    }
    return 0;
}

static const uint8_t *at(int col, int row) {
    for (int i = 0; i < nplanes; i++) {
        Plane *p = &planes[i];
        if (col < p->col0 || row < p->row0) continue;
        if (col >= p->col0 + p->width || row >= p->row0 + p->height) continue;
        return p->data + ((size_t)(row - p->row0) * (size_t)p->width) + (size_t)(col - p->col0);
    }
    return NULL;
}

static int sample_bilinear(double col, double row, uint8_t *out) {
    col = fold_col(col);
    int c0 = (int)floor(col);
    int r0 = (int)floor(row);
    double fc = col - floor(col);
    double fr = row - floor(row);
    int c1 = c0 + 1;
    int r1 = r0 + 1;
    if (c0 >= IMAGE_COLS) c0 -= IMAGE_COLS;
    if (c1 >= IMAGE_COLS) c1 -= IMAGE_COLS;
    const uint8_t *a = at(c0, r0);
    const uint8_t *b = at(c1, r0);
    const uint8_t *c = at(c0, r1);
    const uint8_t *d = at(c1, r1);
    if (!a || !b || !c || !d) return 0;
    double v = (double)(*a) + ((double)(*b) - (double)(*a)) * fc;
    double w = (double)(*c) + ((double)(*d) - (double)(*c)) * fc;
    v = v + (w - v) * fr;
    int iv = (int)lrint(v);
    if (iv < 0) iv = 0;
    if (iv > 255) iv = 255;
    *out = (uint8_t)iv;
    return 1;
}

static int corners_plausible(int face, int x, int y) {
    double size = 2.0 / 1024.0;
    double s0 = -1.0 + x * size;
    double t1 = -1.0 + (y + 1) * size;
    double t0 = -1.0 + y * size;
    double cols[4], rows[4];
    st_to_colrow(face, s0, t1, &cols[0], &rows[0]);
    st_to_colrow(face, s0 + size, t1, &cols[1], &rows[1]);
    st_to_colrow(face, s0, t0, &cols[2], &rows[2]);
    st_to_colrow(face, s0 + size, t0, &cols[3], &rows[3]);
    double cmin = cols[0], cmax = cols[0], rmin = rows[0], rmax = rows[0];
    for (int i = 1; i < 4; i++) {
        if (cols[i] < cmin) cmin = cols[i];
        if (cols[i] > cmax) cmax = cols[i];
        if (rows[i] < rmin) rmin = rows[i];
        if (rows[i] > rmax) rmax = rows[i];
    }
    if (cmax - cmin > 8000.0) return 1;
    return bbox_hits(cmin, cmax, rmin, rmax);
}

static int emit_tile(int face, int x, int y, uint8_t *out) {
    if (!corners_plausible(face, x, y)) return 0;
    double size = 2.0 / 1024.0;
    double s0 = -1.0 + x * size;
    double t0 = -1.0 + y * size;
    double colc[64 * 64], rowc[64 * 64];
    double aa[64], bb[64];
    for (int i = 0; i < ns; i++) {
        double ks = (double)pix[i] / (double)(P - 1);
        aa[i] = tan((s0 + size * ks) * M_PI / 4.0);
        bb[i] = tan((t0 + size * (1.0 - ks)) * M_PI / 4.0);
    }
    int wrap = 0;
    double cmin = 1e300, cmax = -1e300, rmin = 1e300, rmax = -1e300;
    for (int iy = 0; iy < ns; iy++) {
        for (int ix = 0; ix < ns; ix++) {
            double col, row;
            tan_to_colrow(face, aa[ix], bb[iy], &col, &row);
            colc[iy * ns + ix] = col;
            rowc[iy * ns + ix] = row;
            if (col < cmin) cmin = col;
            if (col > cmax) cmax = col;
            if (row < rmin) rmin = row;
            if (row > rmax) rmax = row;
            if (ix > 0 && fabs(col - colc[iy * ns + ix - 1]) > 2500.0) wrap = 1;
            if (iy > 0 && fabs(col - colc[(iy - 1) * ns + ix]) > 2500.0) wrap = 1;
        }
    }
    if (!wrap && !bbox_hits(cmin - 4.0, cmax + 4.0, rmin - 4.0, rmax + 4.0)) return 0;
    /* Away from a JAXA tile edge one offset serves the whole cube tile. */
    double reach_c = max_shift / fmin(row_cos(rmin), row_cos(rmax)) + 2.0;
    int cy = cell_of(rmin - max_shift - 2.0, CELLS_LAT), cx = col_cell(cmin - reach_c);
    int whole = !wrap && cmax - cmin < CELL_PX && cy == cell_of(rmax + max_shift + 2.0, CELLS_LAT) &&
                cx == col_cell(cmax + reach_c);
    if (whole) {
        cmin = rmin = 1e300;
        cmax = rmax = -1e300;
        for (int i = 0; i < ns * ns; i++) {
            add_shift(cy, cx, row_cos(rowc[i]), &colc[i], &rowc[i]);
            cmin = fmin(cmin, colc[i]);
            cmax = fmax(cmax, colc[i]);
            rmin = fmin(rmin, rowc[i]);
            rmax = fmax(rmax, rowc[i]);
        }
    }
    if (whole && cmin > 1.0 && cmax < IMAGE_COLS - 3.0) {
        for (int i = 0; i < nplanes; i++) {
            Plane *p = &planes[i];
            if (cmin - 2.0 < p->col0 || cmax + 2.0 >= p->col0 + p->width) continue;
            if (rmin - 2.0 < p->row0 || rmax + 2.0 >= p->row0 + p->height) continue;
            const uint8_t *base = p->data;
            int stride = p->width;
            double coff = -(double)p->col0;
            double roff = -(double)p->row0;
            for (int ypix = 0; ypix < P; ypix++) {
                int rs = seg0[ypix], rt = seg1[ypix];
                double fy = frac[ypix];
                uint8_t *dst = out + ypix * P;
                for (int xpix = 0; xpix < P; xpix++) {
                    int cs = seg0[xpix], ct = seg1[xpix];
                    double fx = frac[xpix];
                    double a = colc[rs * ns + cs] * (1.0 - fx) + colc[rs * ns + ct] * fx;
                    double b = colc[rt * ns + cs] * (1.0 - fx) + colc[rt * ns + ct] * fx;
                    double col = (a * (1.0 - fy) + b * fy) + coff;
                    a = rowc[rs * ns + cs] * (1.0 - fx) + rowc[rs * ns + ct] * fx;
                    b = rowc[rt * ns + cs] * (1.0 - fx) + rowc[rt * ns + ct] * fx;
                    double row = (a * (1.0 - fy) + b * fy) + roff;
                    int c0 = (int)col;
                    int r0 = (int)row;
                    double fc = col - c0;
                    double fr = row - r0;
                    const uint8_t *p0 = base + (size_t)r0 * stride + c0;
                    const uint8_t *p1 = p0 + stride;
                    double v = p0[0] + (p0[1] - p0[0]) * fc;
                    double w = p1[0] + (p1[1] - p1[0]) * fc;
                    int iv = (int)lrint(v + (w - v) * fr);
                    dst[xpix] = (uint8_t)iv;
                }
            }
            return 1;
        }
    }
    for (int ypix = 0; ypix < P; ypix++) {
        int r0 = seg0[ypix], r1 = seg1[ypix];
        double fy = frac[ypix];
        for (int xpix = 0; xpix < P; xpix++) {
            double col, row;
            if (wrap) {
                double ks = (double)xpix / (double)(P - 1);
                double kt = (double)ypix / (double)(P - 1);
                st_to_colrow(face, s0 + size * ks, t0 + size * (1.0 - kt), &col, &row);
            } else {
                int c0 = seg0[xpix], c1 = seg1[xpix];
                double fx = frac[xpix];
                double a = colc[r0 * ns + c0] * (1.0 - fx) + colc[r0 * ns + c1] * fx;
                double b = colc[r1 * ns + c0] * (1.0 - fx) + colc[r1 * ns + c1] * fx;
                col = a * (1.0 - fy) + b * fy;
                a = rowc[r0 * ns + c0] * (1.0 - fx) + rowc[r0 * ns + c1] * fx;
                b = rowc[r1 * ns + c0] * (1.0 - fx) + rowc[r1 * ns + c1] * fx;
                row = a * (1.0 - fy) + b * fy;
            }
            if (!whole) shift_pixel(&col, &row);
            if (!sample_bilinear(col, row, &out[ypix * P + xpix])) return 0;
        }
    }
    return 1;
}

static void map_plane(const char *path, int width, int height, int col0, int row0) {
    if (nplanes >= 8) die("too many planes");
    int fd = open(path, O_RDONLY);
    if (fd < 0) die(path);
    size_t bytes = (size_t)width * (size_t)height;
    uint8_t *data = mmap(NULL, bytes, PROT_READ, MAP_SHARED, fd, 0);
    close(fd);
    if (data == MAP_FAILED) die("mmap");
    planes[nplanes++] = (Plane){data, width, height, col0, row0, bytes};
}

static void load_shifts(const char *path) {
    if (strcmp(path, "-") == 0) return;
    FILE *handle = fopen(path, "r");
    if (!handle) die(path);
    for (int y = 0; y < CELLS_LAT; y++) {
        for (int x = 0; x < CELLS_LON; x++) {
            if (fscanf(handle, "%lf %lf", &shift_east[y][x], &shift_north[y][x]) != 2) die("shift map is short");
            double reach = hypot(shift_east[y][x], shift_north[y][x]) / (M_PER_DEG * PX);
            if (reach > max_shift) max_shift = reach;
        }
    }
    fclose(handle);
}

int main(void) {
    init_grid();
    char path[1024];
    if (scanf("%1023s", path) != 1) die("shift map");
    load_shifts(path);
    int np = 0;
    if (scanf("%d", &np) != 1) die("nplanes");
    for (int i = 0; i < np; i++) {
        int width, height, col0, row0;
        if (scanf("%1023s %d %d %d %d", path, &width, &height, &col0, &row0) != 5) die("plane");
        map_plane(path, width, height, col0, row0);
    }
    int ntiles = 0;
    if (scanf("%d", &ntiles) != 1) die("ntiles");
    uint8_t *tile = malloc((size_t)P * P);
    if (!tile) die("oom");
    for (int i = 0; i < ntiles; i++) {
        int face, x, y;
        if (scanf("%d %d %d", &face, &x, &y) != 3) die("tile");
        if (face < 0 || face > 5) die("face");
        int ok = emit_tile(face, x, y, tile);
        uint8_t status = ok ? 1 : 0;
        if (fwrite(&status, 1, 1, stdout) != 1) die("write");
        if (ok && fwrite(tile, 1, (size_t)P * P, stdout) != (size_t)P * P) die("write");
    }
    free(tile);
    for (int i = 0; i < nplanes; i++) munmap(planes[i].data, planes[i].bytes);
    return 0;
}
