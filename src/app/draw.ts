import {
  applyKeyZoom,
  applyTranslation,
  clampPitchOff,
  dampDirection,
  followGround,
  placeEye,
  stepFlight,
  sunTarget,
} from '../geo/camera';
import { IMAGE_LEVELS, IMAGE_TILE_PX, MAX_LEVEL, MESH_SIDE } from '../geo/constants';
import { clamp, len, sub } from '../geo/vec';
import { frustumPlanes, logDepthCoef, viewBasis, viewProjection } from '../geo/matrices';
import { uniform } from '../gl/program';
import { controlIntent } from '../input/intent';
import {
  compareLoad,
  imageryUv,
  loadEligible,
  loadsSaturated,
  morphRange,
  noiseOrigin,
  optBits,
  parentImageryUv,
  shadowStrength,
  signatureDirty,
  writeFrameSignature,
} from '../render/frame-math';
import { sameSequence, shadowHits, writeLightMatrix } from '../render/shadow';
import { horizonAngle, tileVisible } from '../render/visibility';
import { indexRange } from '../tiles/indexes';
import { chooseStride, shadowStride } from '../tiles/stride';
import { drawLabels } from './labels';
import { drawMeasure } from './measure';
import { updateHud } from './hud';
import { debugFlags, type Session } from './session';
import { groundHeight, type Tile } from './tile';

const SHADOW_RESOLUTION = 2048;

export function frame(session: Session, now: number): void {
  const started = performance.now();
  session.perf.rafs++;
  const dt = Math.min(0.1, (now - session.lastTime) / 1000);
  session.lastTime = now;
  session.perf.pre();

  if (!session.paused) {
    if (session.flying && stepFlight(session.cam, session.flying, dt)) session.flying = null;
    const intent = controlIntent(session.keys, session.joy[0], session.joy[1]);
    if (intent.forward || intent.side) applyTranslation(session.cam, intent.forward, intent.side, dt);
    applyKeyZoom(session.cam, intent.zoom, dt);
    clampPitchOff(session.cam);
  }

  const ground = groundHeight(session.roots, session.cam.u);
  if (ground !== null) {
    const followed = followGround(session.groundSmoothed, ground, dt);
    session.groundSmoothed = followed.smoothed;
    session.cam.ground = followed.ground;
  }
  placeEye(session.cam);
  const sun = sunTarget(session.cam.u, session.cam.h);
  const lightDir = dampDirection(session.lightDir, sun.direction, dt);
  session.lightDir = lightDir;

  writeFrameSignature(session.sigNow, {
    cam: session.cam,
    lightDir,
    width: session.width,
    height: session.height,
    bits: optBits(session.opt),
    debugFlags: debugFlags(),
    showLabels: session.showLabels,
    starCount: session.starCount,
    featuresReady: session.features !== null,
    tune: session.tune,
  });
  const dirty = signatureDirty(session.sigNow, session.sigLast, session.invalid, session.perf.force);
  if (session.opt.demand && !dirty && session.counters.epoch === session.seenEpoch) {
    session.perf.skipped++;
    tail(session, now, started);
    return;
  }

  session.frameNo++;
  session.seenEpoch = session.counters.epoch;
  const vp = viewProjection(viewBasis(session.cam), session.fovY, session.width, session.height);
  const planes = frustumPlanes(vp);
  traverse(session, planes);
  dispatch(session);
  evict(session);
  const earlyZ = session.useRenderTarget && session.opt.earlyZ === 1;
  if (earlyZ) session.drawList.sort((a, b) => a.distance - b.distance);
  if (session.opt.demand && !dirty) {
    let same = session.drawList.length === session.lastDraw.length;
    for (let i = 0; same && i < session.drawList.length; i++) if (session.drawList[i] !== session.lastDraw[i]) same = false;
    if (same) {
      session.perf.skipped++;
      tail(session, now, started);
      return;
    }
  }
  session.lastDraw = session.drawList.slice();
  session.sigLast.set(session.sigNow);
  session.invalid = false;
  session.perf.rendered++;
  session.stat.calls = 0;
  session.stat.tris = 0;
  session.stat.tiles = session.drawList.length;
  session.stat.strides.fill(0);

  const flags = debugFlags();
  const shadows = shadowStrength(session.cam.h, (flags & 64) !== 0);
  if (session.perf.timing) session.perf.lastGpu.shadow = 0;
  session.perf.gpuBegin('shadow');
  renderShadows(session, shadows);
  session.perf.gpuEnd();
  session.perf.gpuBegin('main');
  drawScene(session, vp, sun.exposure, shadows, flags);
  session.perf.gpuEnd();
  drawLabels(session);
  drawMeasure(session);
  if (window.__dbg) window.__dbg.drawn = session.drawList.length;
  if (session.perf.bench || session.perf.diff) {
    session.gl.readPixels(0, 0, 1, 1, session.gl.RGBA, session.gl.UNSIGNED_BYTE, session.syncPx);
    session.perf.post(performance.now() - started);
  } else session.perf.gpuPoll();
  tail(session, now, started);
}

function traverse(session: Session, planes: Session['planes']): void {
  session.drawList = [];
  session.wantList = [];
  const eye = session.cam.eye;
  const horizon = horizonAngle(eye);
  const visit = (tile: Tile): void => {
    tile.seen = session.frameNo;
    if (!tileVisible(tile, eye, session.cam.u, horizon.angle, horizon.radius, planes, session.opt.horizon === 1)) return;
    const [center, radius] = tile.bounds;
    tile.distance = Math.max(0, len(sub(center, eye)) - radius);
    const split = tile.L < MAX_LEVEL && tile.distance < session.splitK * tile.sizeM;
    if (split) {
      tile.makeChildren();
      if (tile.childrenReady() && tile.children) {
        for (const child of tile.children) visit(child);
        return;
      }
      if (tile.children) {
        for (const child of tile.children) if (child.state === 0) session.wantList.push([child, tile.distance]);
      }
    }
    session.drawList.push(tile);
  };
  for (const root of session.roots) {
    if (root.state === 2) visit(root);
    else if (root.state === 0) session.wantList.push([root, 0]);
  }
}

function dispatch(session: Session): void {
  session.wantList.sort(compareLoad);
  for (const [tile] of session.wantList) {
    if (loadsSaturated(session.jobsInFlight, session.jobs.size)) break;
    if (!loadEligible({ L: tile.L, state: tile.state, parentDemReady: Boolean(tile.parent?.dem) })) continue;
    session.jobsInFlight++;
    void tile.load().finally(() => {
      session.jobsInFlight--;
      session.counters.epoch++;
    });
  }
}

function evict(session: Session): void {
  if (session.frameNo % 30) return;
  const stale = session.counters.liveGeoms > 900 ? 20 : 240;
  const walk = (tile: Tile): void => {
    if (!tile.children) return;
    if (session.frameNo - tile.seen > stale) {
      tile.freeChildren();
      return;
    }
    for (const child of tile.children) walk(child);
  };
  for (const root of session.roots) walk(root);
  session.bundles.trim();
}

function renderShadows(session: Session, amount: number): void {
  const gl = session.gl;
  session.stat.shTiles = 0;
  session.stat.shCulled = 0;
  session.stat.shSkip = 0;
  if (amount <= 0 || !session.lightDir) {
    session.shadowPass.cache.valid = false;
    return;
  }
  const light = session.lightDir;
  const near = clamp(session.cam.h * 6 + 5, 5, 6000);
  writeLightMatrix(session.gpu.shadows[0].frame, light, session.cam, near);
  writeLightMatrix(session.gpu.shadows[1].frame, light, session.cam, near * 10);
  const eye = session.cam.eye;
  for (let map = 0; map < 2; map++) {
    const shadow = session.gpu.shadows[map];
    if (!shadow) continue;
    const list = session.shadowPass.lists[map];
    const strides = session.shadowPass.strides[map];
    list.length = 0;
    strides.length = 0;
    for (const tile of session.drawList) {
      if (tile.L < 5) continue;
      if (session.opt.shCull && !shadowHits(shadow.frame, light, tile.bounds, eye)) {
        session.stat.shCulled++;
        continue;
      }
      list.push(tile);
      strides.push(session.opt.decim ? shadowStride(tile.sizeM, shadow.frame.texel) : 0);
    }
  }
  const cache = session.shadowPass.cache;
  if (session.opt.shCache && !session.perf.noCache && cache.valid
    && sameSequence(session.gpu.shadows[0].frame.M, cache.M[0])
    && sameSequence(session.gpu.shadows[1].frame.M, cache.M[1])
    && sameSequence(session.shadowPass.lists[0], cache.lists[0])
    && sameSequence(session.shadowPass.lists[1], cache.lists[1])
    && sameSequence(session.shadowPass.strides[0], cache.strides[0])
    && sameSequence(session.shadowPass.strides[1], cache.strides[1])) {
    session.stat.shSkip = 1;
    return;
  }
  const program = session.gpu.shadowProgram;
  gl.useProgram(program.program);
  gl.enable(gl.DEPTH_TEST);
  gl.depthFunc(gl.LESS);
  gl.depthMask(true);
  gl.clearDepth(1);
  gl.enable(gl.POLYGON_OFFSET_FILL);
  gl.polygonOffset(2.5, 6);
  gl.colorMask(false, false, false, false);
  for (let map = 0; map < 2; map++) {
    const shadow = session.gpu.shadows[map];
    const list = session.shadowPass.lists[map];
    const strides = session.shadowPass.strides[map];
    if (!shadow || !list || !strides) continue;
    gl.bindFramebuffer(gl.FRAMEBUFFER, shadow.fbo);
    gl.viewport(0, 0, SHADOW_RESOLUTION, SHADOW_RESOLUTION);
    gl.clear(gl.DEPTH_BUFFER_BIT);
    gl.uniformMatrix4fv(uniform(program, 'uLVP'), false, shadow.frame.M);
    for (let i = 0; i < list.length; i++) {
      const tile = list[i];
      const stride = strides[i] ?? 0;
      if (!tile?.vao) continue;
      gl.uniform3f(uniform(program, 'uOff'), tile.c[0] - eye[0], tile.c[1] - eye[1], tile.c[2] - eye[2]);
      const morph = morphRange(tile.L, tile.sizeM, session.splitK);
      gl.uniform2f(uniform(program, 'uMorph'), morph[0], morph[1]);
      gl.bindVertexArray(tile.vao);
      const range = indexRange(session.gpu.mesh, stride, stride);
      gl.drawElements(gl.TRIANGLES, range.count, gl.UNSIGNED_SHORT, range.off);
      session.stat.calls++;
      session.stat.tris += range.count / 3;
      session.stat.shTiles++;
    }
  }
  gl.bindVertexArray(null);
  gl.colorMask(true, true, true, true);
  gl.disable(gl.POLYGON_OFFSET_FILL);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  cache.M[0].set(session.gpu.shadows[0].frame.M);
  cache.M[1].set(session.gpu.shadows[1].frame.M);
  cache.lists[0] = session.shadowPass.lists[0].slice();
  cache.lists[1] = session.shadowPass.lists[1].slice();
  cache.strides[0] = session.shadowPass.strides[0].slice();
  cache.strides[1] = session.shadowPass.strides[1].slice();
  cache.valid = true;
}

function drawScene(
  session: Session,
  vp: Float32Array,
  exposure: number,
  shadows: number,
  flags: number,
): void {
  const gl = session.gl;
  const light = session.lightDir;
  if (!light) return;
  if (session.useRenderTarget) {
    session.gpu.ensureTarget(session.width, session.height);
    if (session.gpu.target.fbo) gl.bindFramebuffer(gl.FRAMEBUFFER, session.gpu.target.fbo);
  }
  gl.viewport(0, 0, session.width, session.height);
  gl.clearColor(0, 0, 0, 1);
  gl.clearDepth(1);
  gl.depthMask(true);
  gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
  if (session.starVao) {
    gl.disable(gl.DEPTH_TEST);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE);
    gl.useProgram(session.gpu.star.program);
    gl.uniformMatrix4fv(uniform(session.gpu.star, 'uVP'), false, vp);
    gl.uniform1f(uniform(session.gpu.star, 'uScale'), session.dpr * 0.85);
    gl.bindVertexArray(session.starVao);
    gl.drawArrays(gl.POINTS, 0, session.starCount);
    gl.disable(gl.BLEND);
  }
  gl.enable(gl.DEPTH_TEST);
  gl.depthFunc(gl.LESS);
  const program = session.gpu.terrain({
    earlyZ: session.useRenderTarget && session.opt.earlyZ === 1,
    skipUnlit: session.opt.skipUnlit === 1,
    octStart: session.opt.octStart === 1,
    texNoise: session.opt.texNoise === 1,
  });
  gl.useProgram(program.program);
  gl.uniformMatrix4fv(uniform(program, 'uVP'), false, vp);
  gl.uniform1f(uniform(program, 'uLogCh'), logDepthCoef());
  gl.uniform3fv(uniform(program, 'uL'), light);
  gl.uniform1f(uniform(program, 'uExpo'), exposure);
  gl.uniform1i(uniform(program, 'uDbg'), flags);
  gl.uniform3f(uniform(program, 'uEye'), session.cam.eye[0], session.cam.eye[1], session.cam.eye[2]);
  gl.uniform3f(uniform(program, 'uShP'), shadows, session.gpu.shadows[0].frame.texel, session.gpu.shadows[1].frame.texel);
  gl.uniform2f(uniform(program, 'uShB'), session.gpu.shadows[0].frame.bias, session.gpu.shadows[1].frame.bias);
  gl.uniformMatrix4fv(uniform(program, 'uLVP0'), false, session.gpu.shadows[0].frame.M);
  gl.uniformMatrix4fv(uniform(program, 'uLVP1'), false, session.gpu.shadows[1].frame.M);
  gl.uniform1f(uniform(program, 'uNoiseK'), session.tune.noiseK);
  gl.activeTexture(gl.TEXTURE1);
  gl.bindTexture(gl.TEXTURE_2D, session.gpu.shadows[0].tex);
  gl.uniform1i(uniform(program, 'uSh0'), 1);
  gl.activeTexture(gl.TEXTURE2);
  gl.bindTexture(gl.TEXTURE_2D, session.gpu.shadows[1].tex);
  gl.uniform1i(uniform(program, 'uSh1'), 2);
  if (session.opt.texNoise) {
    gl.activeTexture(gl.TEXTURE4);
    gl.bindTexture(gl.TEXTURE_3D, session.gpu.ensureNoise());
    gl.uniform1i(uniform(program, 'uNoise'), 4);
  }
  gl.uniform1i(uniform(program, 'uTexP'), 3);
  gl.activeTexture(gl.TEXTURE0);
  gl.uniform1i(uniform(program, 'uTex'), 0);
  const eye = session.cam.eye;
  const focal = (session.height / 2) / Math.tan(session.fovY / 2);
  if (flags & 32) gl.enable(gl.RASTERIZER_DISCARD);
  for (const tile of session.drawList) {
    if (!tile.vao) continue;
    const anchor = tile.L > IMAGE_LEVELS ? tile.ancestorAtImageLevel() : tile;
    if (!anchor.tex) continue;
    gl.bindTexture(gl.TEXTURE_2D, anchor.tex);
    const parent = tile.L > 0 && tile.L <= IMAGE_LEVELS && tile.parent?.tex ? tile.parent : null;
    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, parent?.tex ?? anchor.tex);
    gl.activeTexture(gl.TEXTURE0);
    if (parent) {
      const uv = parentImageryUv(tile.x, tile.y);
      gl.uniform4f(uniform(program, 'uUVxP'), uv[0], uv[1], uv[2], uv[3]);
    }
    const uv = imageryUv(tile.L, tile.x, tile.y, anchor.x, anchor.y);
    gl.uniform4f(uniform(program, 'uUVx'), uv[0], uv[1], uv[2], uv[3]);
    if (tile.L > IMAGE_LEVELS) gl.uniform4f(uniform(program, 'uUVxP'), uv[0], uv[1], uv[2], uv[3]);
    else if (!parent) gl.uniform4f(uniform(program, 'uUVxP'), 1, 1, 0, 0);
    gl.uniform1f(uniform(program, 'uTexM'), anchor.sizeM / (IMAGE_TILE_PX - 1));
    gl.uniform1f(uniform(program, 'uSpacing'), tile.sizeM / (MESH_SIDE - 1));
    gl.uniform3f(uniform(program, 'uOff'), tile.c[0] - eye[0], tile.c[1] - eye[1], tile.c[2] - eye[2]);
    const morph = morphRange(tile.L, tile.sizeM, session.splitK);
    gl.uniform2f(uniform(program, 'uMorph'), morph[0], morph[1]);
    const detail = tile.L >= 9;
    gl.uniform1f(uniform(program, 'uDetail'), detail ? 1 : 0);
    if (detail) {
      const origin = noiseOrigin(tile.c);
      gl.uniform3f(uniform(program, 'uNO'), origin.coarse[0], origin.coarse[1], origin.coarse[2]);
      gl.uniform3f(uniform(program, 'uNO2'), origin.fine[0], origin.fine[1], origin.fine[2]);
    }
    let ix = 0;
    let iy = 0;
    if (session.opt.decim && tile.H) {
      const chosen = chooseStride(
        { center: tile.c, es: tile.es, et: tile.et, rr: tile.rr, six: tile.six, siy: tile.siy },
        vp,
        eye,
        focal,
        session.width,
        session.height,
        session.tune.quad,
        session.tune.err,
        (sx, sy) => tile.strideErr(sx, sy),
      );
      tile.six = chosen.six;
      tile.siy = chosen.siy;
      ix = chosen.six;
      iy = chosen.siy;
    }
    const range = indexRange(session.gpu.mesh, ix, iy);
    gl.bindVertexArray(tile.vao);
    gl.drawElements(gl.TRIANGLES, range.count, gl.UNSIGNED_SHORT, range.off);
    session.stat.calls++;
    session.stat.tris += range.count / 3;
    const strideStat = session.stat.strides[Math.max(ix, iy)];
    if (strideStat !== undefined) session.stat.strides[Math.max(ix, iy)] = strideStat + 1;
  }
  gl.bindVertexArray(null);
  if (flags & 32) gl.disable(gl.RASTERIZER_DISCARD);
  if (session.useRenderTarget && session.gpu.target.fbo) {
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, session.gpu.target.fbo);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
    gl.blitFramebuffer(0, 0, session.width, session.height, 0, 0, session.width, session.height, gl.COLOR_BUFFER_BIT, gl.NEAREST);
    gl.invalidateFramebuffer(gl.READ_FRAMEBUFFER, [gl.DEPTH_ATTACHMENT, gl.COLOR_ATTACHMENT0]);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }
}

function tail(session: Session, now: number, started: number): void {
  updateHud(session, now);
  if (!session.started && session.roots.every((root) => root.state === 2)) {
    session.started = true;
    document.body.classList.add('ready');
  }
  session.perf.cpu += (performance.now() - started - session.perf.cpu) * 0.1;
  if (session.perf.timing) session.perf.gpuPoll();
  session.perf.tickUi(now);
}
