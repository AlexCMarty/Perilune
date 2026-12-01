export function requireElement<T extends HTMLElement>(id: string, ctor: new () => T): T {
  const el = document.getElementById(id);
  if (!(el instanceof ctor)) throw new Error(`#${id} is missing or has the wrong element type`);
  return el;
}

export function requireCanvas(id: string): HTMLCanvasElement {
  return requireElement(id, HTMLCanvasElement);
}

export function glNumber(gl: WebGL2RenderingContext, pname: number): number {
  const value: unknown = gl.getParameter(pname);
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`WebGL parameter ${pname} was not a finite number`);
  }
  return value;
}
