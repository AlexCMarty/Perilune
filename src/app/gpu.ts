import { glNumber } from '../dom';
import { linkProgram, uniform, type LinkedProgram } from '../gl/program';
import {
  NOISE_BAKE_FS,
  NOISE_BAKE_VS,
  SHADOW_FS,
  SHADOW_VS,
  STAR_FS,
  STAR_VS,
  terrainFragmentSource,
  terrainVertexSource,
  type TerrainDefines,
} from '../gl/shaders';
import { SHADOW_MAP_PX } from '../geo/constants';
import { createShadowFrame, type ShadowFrame } from '../render/shadow';
import { buildGridMesh, type GridMesh } from '../tiles/indexes';

export interface GpuShadow {
  tex: WebGLTexture;
  fbo: WebGLFramebuffer;
  frame: ShadowFrame;
}

export interface RenderTarget {
  fbo: WebGLFramebuffer | null;
  color: WebGLRenderbuffer | null;
  depth: WebGLRenderbuffer | null;
  w: number;
  h: number;
}

export interface GpuKit {
  terrain(flags: TerrainDefines): LinkedProgram;
  star: LinkedProgram;
  shadowProgram: LinkedProgram;
  shadows: [GpuShadow, GpuShadow];
  target: RenderTarget;
  msaa: number;
  noise: WebGLTexture | null;
  indexBuffer: WebGLBuffer;
  mesh: GridMesh;
  ensureTarget(width: number, height: number): void;
  ensureNoise(): WebGLTexture;
}

function must<T>(value: T | null, label: string): T {
  if (value === null) throw new Error(`${label} allocation failed`);
  return value;
}

function boundProgram(gl: WebGL2RenderingContext): WebGLProgram | null {
  const value: unknown = gl.getParameter(gl.CURRENT_PROGRAM);
  return value instanceof WebGLProgram ? value : null;
}

function boundFramebuffer(gl: WebGL2RenderingContext): WebGLFramebuffer | null {
  const value: unknown = gl.getParameter(gl.FRAMEBUFFER_BINDING);
  return value instanceof WebGLFramebuffer ? value : null;
}

function viewportOf(gl: WebGL2RenderingContext): Int32Array {
  const value: unknown = gl.getParameter(gl.VIEWPORT);
  if (value instanceof Int32Array && value.length >= 4) return value;
  return new Int32Array([0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight]);
}

function makeShadow(gl: WebGL2RenderingContext): GpuShadow {
  const tex = must(gl.createTexture(), 'shadow texture');
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.DEPTH_COMPONENT24, SHADOW_MAP_PX, SHADOW_MAP_PX);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_MODE, gl.COMPARE_REF_TO_TEXTURE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_FUNC, gl.LEQUAL);
  const fbo = must(gl.createFramebuffer(), 'shadow framebuffer');
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, tex, 0);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  return { tex, fbo, frame: createShadowFrame() };
}

export function createGpu(gl: WebGL2RenderingContext, useRenderTarget: boolean): GpuKit {
  const terrainCache = new Map<number, LinkedProgram>();
  const mesh = buildGridMesh();
  const indexBuffer = must(gl.createBuffer(), 'index buffer');
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indexBuffer);
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.indices, gl.STATIC_DRAW);
  const kit: GpuKit = {
    terrain(flags) {
      const key = (flags.earlyZ ? 1 : 0) | (flags.skipUnlit ? 2 : 0) | (flags.octStart ? 4 : 0) | (flags.texNoise ? 8 : 0);
      let program = terrainCache.get(key);
      if (!program) {
        program = linkProgram(gl, terrainVertexSource(flags.earlyZ), terrainFragmentSource(flags));
        terrainCache.set(key, program);
      }
      return program;
    },
    star: linkProgram(gl, STAR_VS, STAR_FS),
    shadowProgram: linkProgram(gl, SHADOW_VS, SHADOW_FS),
    shadows: [makeShadow(gl), makeShadow(gl)],
    target: { fbo: null, color: null, depth: null, w: 0, h: 0 },
    msaa: Math.min(4, glNumber(gl, gl.MAX_SAMPLES)),
    noise: null,
    indexBuffer,
    mesh,
    ensureTarget(width, height) {
      const rt = kit.target;
      if (!useRenderTarget || (rt.fbo && rt.w === width && rt.h === height)) return;
      if (rt.fbo) {
        gl.deleteFramebuffer(rt.fbo);
        if (rt.color) gl.deleteRenderbuffer(rt.color);
        if (rt.depth) gl.deleteRenderbuffer(rt.depth);
      }
      rt.fbo = must(gl.createFramebuffer(), 'render target');
      rt.color = must(gl.createRenderbuffer(), 'color buffer');
      rt.depth = must(gl.createRenderbuffer(), 'depth buffer');
      gl.bindFramebuffer(gl.FRAMEBUFFER, rt.fbo);
      gl.bindRenderbuffer(gl.RENDERBUFFER, rt.color);
      gl.renderbufferStorageMultisample(gl.RENDERBUFFER, kit.msaa, gl.RGBA8, width, height);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, rt.color);
      gl.bindRenderbuffer(gl.RENDERBUFFER, rt.depth);
      gl.renderbufferStorageMultisample(gl.RENDERBUFFER, kit.msaa, gl.DEPTH_COMPONENT32F, width, height);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, rt.depth);
      gl.bindRenderbuffer(gl.RENDERBUFFER, null);
      rt.w = width;
      rt.h = height;
    },
    ensureNoise() {
      if (kit.noise) return kit.noise;
      const previousProgram = boundProgram(gl);
      const previousFbo = boundFramebuffer(gl);
      const previousViewport = viewportOf(gl);
      const depthWasOn = gl.isEnabled(gl.DEPTH_TEST);
      const program = linkProgram(gl, NOISE_BAKE_VS, NOISE_BAKE_FS);
      const tex = must(gl.createTexture(), 'noise texture');
      gl.bindTexture(gl.TEXTURE_3D, tex);
      gl.texStorage3D(gl.TEXTURE_3D, 1, gl.RGBA8, 128, 128, 128);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      for (const wrap of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T, gl.TEXTURE_WRAP_R]) {
        gl.texParameteri(gl.TEXTURE_3D, wrap, gl.REPEAT);
      }
      const fbo = must(gl.createFramebuffer(), 'noise framebuffer');
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.viewport(0, 0, 128, 128);
      gl.useProgram(program.program);
      gl.disable(gl.DEPTH_TEST);
      for (let z = 0; z < 128; z++) {
        gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, tex, 0, z);
        gl.uniform1f(uniform(program, 'uZ'), z);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, previousFbo);
      gl.viewport(previousViewport[0], previousViewport[1], previousViewport[2], previousViewport[3]);
      if (depthWasOn) gl.enable(gl.DEPTH_TEST);
      gl.useProgram(previousProgram);
      gl.deleteFramebuffer(fbo);
      gl.deleteProgram(program.program);
      kit.noise = tex;
      return tex;
    },
  };
  return kit;
}
