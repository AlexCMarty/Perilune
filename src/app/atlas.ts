/**
 * Decode a packed imagery atlas into an ImageBitmap.
 *
 * Firefox stalls animation frames when `createImageBitmap` decodes a
 * multi-megapixel WebP blob. `HTMLImageElement.decode` does that work without
 * holding the frame loop. Chrome is the reverse: blob decode stays off the
 * frame loop, while `createImageBitmap` on a decoded `<img>` hitches.
 */
export async function decodeAtlas(blob: Blob): Promise<ImageBitmap> {
  if (!navigator.userAgent.includes('Firefox')) return createImageBitmap(blob);
  const url = URL.createObjectURL(blob);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    return await createImageBitmap(image);
  } finally {
    URL.revokeObjectURL(url);
  }
}
