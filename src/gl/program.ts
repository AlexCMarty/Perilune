export interface LinkedProgram {
  program: WebGLProgram;
  uniforms: ReadonlyMap<string, WebGLUniformLocation>;
}

function shaderLog(gl: WebGL2RenderingContext, shader: WebGLShader): string {
  return gl.getShaderInfoLog(shader) ?? 'shader compile failed';
}

export function linkProgram(gl: WebGL2RenderingContext, vertexSource: string, fragmentSource: string): LinkedProgram {
  const compile = (type: number, source: string): WebGLShader => {
    const shader = gl.createShader(type);
    if (!shader) throw new Error('WebGL shader allocation failed');
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    const status: unknown = gl.getShaderParameter(shader, gl.COMPILE_STATUS);
    if (status !== true) {
      const log = shaderLog(gl, shader);
      gl.deleteShader(shader);
      throw new Error(log);
    }
    return shader;
  };
  const vertex = compile(gl.VERTEX_SHADER, vertexSource);
  const fragment = compile(gl.FRAGMENT_SHADER, fragmentSource);
  const program = gl.createProgram();
  if (!program) throw new Error('WebGL program allocation failed');
  gl.attachShader(program, vertex);
  gl.attachShader(program, fragment);
  gl.linkProgram(program);
  gl.deleteShader(vertex);
  gl.deleteShader(fragment);
  const linked: unknown = gl.getProgramParameter(program, gl.LINK_STATUS);
  if (linked !== true) {
    const log = gl.getProgramInfoLog(program) ?? 'program link failed';
    gl.deleteProgram(program);
    throw new Error(log);
  }
  const uniforms = new Map<string, WebGLUniformLocation>();
  const count: unknown = gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS);
  const n = typeof count === 'number' ? count : 0;
  for (let i = 0; i < n; i++) {
    const info = gl.getActiveUniform(program, i);
    if (!info) continue;
    const location = gl.getUniformLocation(program, info.name);
    if (location) uniforms.set(info.name, location);
  }
  return { program, uniforms };
}

/** Missing uniforms are inactive (compiled out). WebGL ignores a null location. */
export function uniform(program: LinkedProgram, name: string): WebGLUniformLocation | null {
  return program.uniforms.get(name) ?? null;
}
