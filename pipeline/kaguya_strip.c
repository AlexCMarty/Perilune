/* Decode one horizontal strip of a single-tile JPEG2000 codestream to raw uint8. */
#include <stdio.h>
#include <stdlib.h>
#include <openjpeg.h>

static void on_error(const char *msg, void *unused) {
    (void)unused;
    fputs(msg, stderr);
}

static void on_warning(const char *msg, void *unused) {
    (void)unused;
    fputs(msg, stderr);
}

int main(int argc, char **argv) {
    if (argc != 4 && argc != 6) {
        fprintf(stderr, "usage: kaguya_strip tile.j2k y0 y1 [x0 x1]\n");
        return 2;
    }
    int y0 = atoi(argv[2]);
    int y1 = atoi(argv[3]);
    int x0 = argc == 6 ? atoi(argv[4]) : 0;
    int x1 = argc == 6 ? atoi(argv[5]) : 0;
    opj_dparameters_t params;
    opj_set_default_decoder_parameters(&params);
    if (getenv("KAGUYA_REDUCE")) params.cp_reduce = (unsigned)atoi(getenv("KAGUYA_REDUCE"));
    if (getenv("KAGUYA_LAYER")) params.cp_layer = (unsigned)atoi(getenv("KAGUYA_LAYER"));
    opj_codec_t *codec = opj_create_decompress(OPJ_CODEC_J2K);
    opj_set_error_handler(codec, on_error, NULL);
    opj_set_warning_handler(codec, on_warning, NULL);
    if (!opj_setup_decoder(codec, &params)) { fprintf(stderr, "setup failed\n"); return 1; }
    /* Some tiles in this mosaic trip a codeblock length check. Non-strict mode
     * keeps the rest of the tile instead of failing the decode. */
    opj_decoder_set_strict_mode(codec, 0);
    opj_codec_set_threads(codec, 3);
    opj_stream_t *stream = opj_stream_create_default_file_stream(argv[1], 1);
    if (!stream) { fprintf(stderr, "open failed\n"); return 1; }
    opj_image_t *image = NULL;
    if (!opj_read_header(stream, codec, &image)) { fprintf(stderr, "header failed\n"); return 1; }
    if (y0 < 0) y0 = 0;
    if (y1 > (int)image->y1) y1 = (int)image->y1;
    if (x1 == 0 || x1 > (int)image->x1) x1 = (int)image->x1;
    if (!opj_set_decode_area(codec, image, x0, y0, x1, y1)) { fprintf(stderr, "area failed\n"); return 1; }
    if (!opj_decode(codec, stream, image) || !opj_end_decompress(codec, stream)) { fprintf(stderr, "decode failed\n"); return 1; }
    unsigned w = image->comps[0].w;
    unsigned h = image->comps[0].h;
    OPJ_INT32 *src = image->comps[0].data;
    fprintf(stderr, "decoded %u x %u x0 %u y0 %u prec %u sgnd %u\n",
            w, h, image->comps[0].x0, image->comps[0].y0, image->comps[0].prec, image->comps[0].sgnd);
    unsigned char *row = malloc(w);
    if (!row) return 1;
    for (unsigned y = 0; y < h; y++) {
        OPJ_INT32 *in = src + (size_t)y * w;
        for (unsigned x = 0; x < w; x++) {
            int v = in[x];
            row[x] = (unsigned char)(v < 0 ? 0 : v > 255 ? 255 : v);
        }
        if (fwrite(row, 1, w, stdout) != w) return 1;
    }
    free(row);
    opj_destroy_codec(codec);
    opj_stream_destroy(stream);
    opj_image_destroy(image);
    return 0;
}
