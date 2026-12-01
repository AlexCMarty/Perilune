export function createGl(canvas: HTMLCanvasElement, legacy: boolean): WebGL2RenderingContext | null {
  return canvas.getContext('webgl2', legacy
    ? { antialias: true, alpha: false, powerPreference: 'high-performance' }
    : { antialias: false, alpha: true, premultipliedAlpha: false, depth: false, stencil: false, powerPreference: 'high-performance' });
}

export function anisotropy(gl: WebGL2RenderingContext): { ext: EXT_texture_filter_anisotropic | null; max: number } {
  const ext = gl.getExtension('EXT_texture_filter_anisotropic');
  if (!ext) return { ext: null, max: 0 };
  const value: unknown = gl.getParameter(ext.MAX_TEXTURE_MAX_ANISOTROPY_EXT);
  const max = typeof value === 'number' ? Math.min(8, value) : 0;
  return { ext, max };
}
