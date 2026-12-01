/** The star catalogue is base64-encoded float32 records: xyz direction plus magnitude and colour index. */
export function decodeStarCatalog(text: string): Float32Array {
  const bin = atob(text.trim());
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Float32Array(bytes.buffer);
}
