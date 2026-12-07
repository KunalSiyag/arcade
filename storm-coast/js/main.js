// "The storm breaks" - real-time procedural shot. Raw WebGL2, no external assets.
'use strict';

(function () {
  const canvas = document.getElementById('c');
  const gl = GLX.init(canvas);
  const _err = (m) => { console.error(m); try { document.title = 'ERR ' + m; } catch (e) {} };

  const SCALE = 0.80;
  let W = 0, H = 0, SW = 0, SH = 0;
  let prog = {}, tex = {}, tgt = {}, bloom = [], oceanState = null;
  let lhBaseY = 30, terrData = null;
  const FOVY = 40 * Math.PI / 180;
  // the sun: low, in the gap of the deck, to the left of the headland
  const SUN = (() => { const v = [0.660, 0.100, -0.745]; const l = Math.hypot(v[0], v[1], v[2]); return [v[0] / l, v[1] / l, v[2] / l]; })();
  const SUN_E = [22.0, 21.0, 20.0];           // solar irradiance scale (arbitrary units)
  const CLOUD = { ox: -32000, oz: -32000, size: 64000, base: 900, top: 3400 };

  function norm3(v) { const l = Math.hypot(v[0], v[1], v[2]); return [v[0] / l, v[1] / l, v[2] / l]; }
  function cross(a, b) { return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]; }
  function sstep(a, b, x) { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); }
  function mix(a, b, t) { return a + (b - a) * t; }

  // ---- the shot, as a pure function of time ------------------------------------
  function shotState(t) {
    const u = t / 10;
    const e = u * u * (3 - 2 * u) * 0.30 + u * 0.70;
    // camera skims low over the water toward the headland, rising as it closes in
    const cam = [mix(-262, -150, e), mix(4.6, 12.5, Math.pow(u, 1.2)), mix(118, 62, e)];
    cam[0] += Math.sin(t * 0.55 + 0.4) * 0.45; cam[2] += Math.cos(t * 0.47) * 0.35;
    cam[1] += Math.sin(t * 0.8 + 1.0) * 0.14;
    const look = [mix(-2, -12, u), mix(17, 22, u), mix(10, -4, u)];
    const fwd = norm3([look[0] - cam[0], look[1] - cam[1], look[2] - cam[2]]);
    const roll = Math.sin(t * 0.62 + 0.3) * 0.010 + Math.sin(t * 1.13) * 0.003;
    const right = norm3(cross(fwd, [0, 1, 0]));
    const up = cross(right, fwd);
    const cr = Math.cos(roll), sr = Math.sin(roll);
    const r2 = [right[0] * cr + up[0] * sr, right[1] * cr + up[1] * sr, right[2] * cr + up[2] * sr];
    const u2 = [up[0] * cr - right[0] * sr, up[1] * cr - right[1] * sr, up[2] * cr - right[2] * sr];
    const brk = sstep(0.4, 8.4, t);
    const sunVis = sstep(1.6, 7.8, t);
    const lhInt = mix(1.0, 0.05, sstep(3.0, 8.8, t));
    const ang = 1.9 + t * (2 * Math.PI / 6.5);
    const lhBeam = norm3([Math.cos(ang), -0.03, Math.sin(ang)]);
    return {
      t, cam, fwd, right: r2, up: u2, brk, sunVis, lhInt, lhBeam,
      exposure: mix(1.05, 0.40, sstep(1.0, 8.0, t)),
      tanY: Math.tan(FOVY * 0.5), tanX: Math.tan(FOVY * 0.5) * (W / H),
    };
  }

  function resize() {
    const w = Math.max(2, Math.round(window.innerWidth * (window.devicePixelRatio || 1)));
    const h = Math.max(2, Math.round(window.innerHeight * (window.devicePixelRatio || 1)));
    if (w === W && h === H) return;
    W = w; H = h;
    canvas.width = W; canvas.height = H;
    SW = Math.max(2, Math.round(W * SCALE)); SH = Math.max(2, Math.round(H * SCALE));
    const del = (t) => { if (t) { gl.deleteTexture(t.tex); gl.deleteFramebuffer(t.fb); } };
    del(tgt.scene); del(tgt.ldr); bloom.forEach(del);
    tgt.scene = GLX.target(SW, SH, GLX.hdr, gl.RGBA, GLX.hdrType);
    tgt.ldr = GLX.target(W, H, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE);
    bloom = [];
    let bw = SW, bh = SH;
    for (let i = 0; i < 6; i++) {
      bw = Math.max(2, bw >> 1); bh = Math.max(2, bh >> 1);
      bloom.push(GLX.target(bw, bh, GLX.hdr, gl.RGBA, GLX.hdrType));
    }
  }

  function init() {
    const VS = `#version 300 es
layout(location=0) in vec2 aPos; out vec2 vUv;
void main(){ vUv = aPos*0.5+0.5; gl_Position = vec4(aPos,0.0,1.0); }`;
    prog.cloudMap = GLX.program(VS, FS_CLOUDMAP);
    prog.sky = GLX.program(VS, FS_SKY);
    prog.scene = GLX.program(VS, GLSL_SCENE);
    prog.down = GLX.program(VS, FS_DOWN);
    prog.up = GLX.program(VS, FS_UP);
    prog.tone = GLX.program(VS, FS_TONE);
    prog.fxaa = GLX.program(VS, FS_FXAA);

    // ---- bakes
    tex.rock = GLX.tex2D(512, 512, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, bakeRock(512),
      { wrap: gl.REPEAT, min: gl.LINEAR_MIPMAP_LINEAR, mips: true });
    tex.foam = GLX.tex2D(512, 512, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, bakeFoam(512),
      { wrap: gl.REPEAT, min: gl.LINEAR_MIPMAP_LINEAR, mips: true });
    const n3 = bakeCloudNoise(64);
    tex.noise3 = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_3D, tex.noise3);
    gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGBA8, 64, 64, 64, 0, gl.RGBA, gl.UNSIGNED_BYTE, n3);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    for (const w of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T, gl.TEXTURE_WRAP_R]) gl.texParameteri(gl.TEXTURE_3D, w, gl.REPEAT);

    const terr = makeTerrain(77);
    terrData = terr;
    tex.height = GLX.tex2D(TERR.N, TERR.N, gl.R16F, gl.RED, gl.FLOAT, terr.data,
      { wrap: gl.CLAMP_TO_EDGE, min: gl.LINEAR, mag: gl.LINEAR });
    // conservative distance fields for the ray march: dist[k] = distance to terrain above BANDS[k]
    tex.tdist = terr.distPacked.map((d) => GLX.tex2D(TERR.N, TERR.N, gl.RGBA16F, gl.RGBA, gl.FLOAT, d,
      { wrap: gl.CLAMP_TO_EDGE, min: gl.LINEAR, mag: gl.LINEAR }));
    lhBaseY = terr.H(LHS.x, LHS.z) - 0.5;

    oceanState = OCEAN.init(gl);
    tgt.cloudMap = GLX.target(512, 512, GLX.hdr, gl.RGBA, GLX.hdrType);
    tgt.sky = GLX.target(640, 360, GLX.hdr, gl.RGBA, GLX.hdrType);
    tgt.env = GLX.target(512, 256, GLX.hdr, gl.RGBA, GLX.hdrType, true);
    resize();
  }

  // ---- one frame -----------------------------------------------------------------
  let envRow = 0, lastEnvT = -1;
  const ENV_ROWS = 16;                    // the environment map is refreshed in 16 slices
  function renderAt(t, fullEnv) {
    t = Math.min(10, Math.max(0, t));
    resize();
    const s = shotState(t);
    const dbg = +(window.__DBG || 0);
    const frame = Math.floor(t * 60 + 0.5);
    const pixAngle = 2 * s.tanY / SH;

    const common = {
      uSunDir: SUN, uSunE: SUN_E, uSunVis: s.sunVis, uBreak: s.brk,
      uCamPos: s.cam, uT: t,
      uCamRight: s.right, uCamUp: s.up, uCamFwd: s.fwd, uTan: [s.tanX, s.tanY],
    };
    const cloudU = {
      uCloudOrigin: [CLOUD.ox, CLOUD.oz], uCloudSize: CLOUD.size,
      uCloudBase: CLOUD.base, uCloudTop: CLOUD.top,
      uCloudCover: mix(0.60, 0.46, s.brk), uCloudOpen: s.brk,
    };

    // 1. ocean spectra -> displaced surface fields
    OCEAN.update(gl, t, oceanState);

    // 2. cloud map
    GLX.bind(0, tex.noise3, true);
    GLX.draw(tgt.cloudMap, prog.cloudMap, Object.assign({}, common, cloudU, { uNoise3: 0 }));
    gl.bindTexture(gl.TEXTURE_2D, tgt.cloudMap.tex);
    gl.generateMipmap(gl.TEXTURE_2D);

    // 3. sky (screen) and 4. environment hemisphere
    // The environment map is only sampled at blurry mips for the water's reflection, so it is
    // refreshed in slices: 1/16 of the rows per frame (all of them when the time jumps).
    //
    // The loop wraps from t=10 back to t=0, which used to be treated as "the time jumped" and
    // refreshed every row at once: that frame cost 275 ms, a visible hitch every ten seconds.
    // The wrap is periodic, so the map is simply continued around the loop (the last slice of the
    // old pass is followed by the first of the new one); a wrap of exactly one period is the same
    // as any other small step as far as the reflection is concerned.
    if (fullEnv || lastEnvT < 0) envRow = 0;
    const dEnv = lastEnvT < 0 ? 1 : Math.abs(t - lastEnvT);
    if (dEnv > 0.25 && !(lastEnvT > 9.5 && t < 0.5)) envRow = 0;
    const full = fullEnv || envRow === 0;
    const skyU = Object.assign({}, common, cloudU, { uNoise3: 0, uCloudMap: 1, uMode: 0, uSteps: 104, uBandV: [0, 1, 0, 0] });
    GLX.bind(0, tex.noise3, true);
    GLX.bind(1, tgt.cloudMap.tex);
    GLX.draw(tgt.sky, prog.sky, skyU);
    GLX.draw(tgt.env, prog.sky, Object.assign({}, skyU, {
      uMode: 1, uSteps: 32,
      uBandV: full ? [0, 1, 0, 0] : [envRow / ENV_ROWS, (envRow + 1) / ENV_ROWS, 0, 0],
    }));
    lastEnvT = t;
    envRow = (envRow + 1) % ENV_ROWS;
    gl.bindTexture(gl.TEXTURE_2D, tgt.env.tex);
    gl.generateMipmap(gl.TEXTURE_2D);

    // 5. scene
    const c0 = OCEAN.casc[0], c1 = OCEAN.casc[1];
    // exclusive slope-variance bands (variance, centre wavenumber) for the unresolved roughness.
    // The two cascades are band-limited halves of one spectrum, so each band is the sum of both.
    const KB = [0, 0.15, 0.3, 0.6, 1.2, 2.4, 4.8, 9.6, 19.2, 1e9];
    const uBand = [];
    for (let b = 0; b < 9; b++) {
      const v = (c0.cum[b] + c1.cum[b]) - (c0.cum[b + 1] + c1.cum[b + 1]);
      const kc = KB[b + 1] > 1e8 ? 25.0 : Math.sqrt(KB[b] * KB[b + 1]);
      uBand.push(v, kc);
    }
    GLX.bind(0, tex.noise3, true);
    GLX.bind(1, tgt.cloudMap.tex);
    GLX.bind(2, tgt.sky.tex);
    GLX.bind(3, tgt.env.tex);
    GLX.bind(4, tex.height);
    GLX.bind(5, tex.rock);
    GLX.bind(6, tex.foam);
    GLX.bind(7, c0.A.tex);
    GLX.bind(8, c0.B.tex);
    GLX.bind(9, c1.A.tex);
    GLX.bind(10, c1.B.tex);
    GLX.bind(11, oceanState.lagTex.tex);
    tex.tdist.forEach((t, i) => GLX.bind(12 + i, t));
    GLX.draw(tgt.scene, prog.scene, Object.assign({}, common, cloudU, {
      uSkyTex: 2, uEnvTex: 3, uHeightTex: 4, uRockTex: 5, uFoamTex: 6,
      uOA: 7, uOB: 8, uO2A: 9, uO2B: 10, uLag: 11,
      uDistA: 12, uDistB: 13,
      uTerrRect: [TERR.ox, TERR.oz, 1 / TERR.sx, 1 / TERR.sz],
      uTerrTexel: [TERR.sx / TERR.N, TERR.sz / TERR.N],
      uBandTA: terrData.BANDS.slice(0, 4), uBandTB: terrData.BANDS.slice(4, 8),
      uBand,
      uWind: OCEAN.WIND,
      uWaveA: [OCEAN.WIND[0] * 2 * Math.PI / 118, OCEAN.WIND[1] * 2 * Math.PI / 118, 0],
      uWaveB: [0, 0, 0], uSwellAmp: 1,
      uPixAngle: pixAngle, uDebug: dbg,
      uLHPos: [LHS.x, lhBaseY + 23.9, LHS.z], uLHBeam: s.lhBeam, uLHInt: s.lhInt, uLHBaseY: lhBaseY,
    }));

    // 6. bloom
    GLX.bind(0, tgt.scene.tex);
    GLX.draw(bloom[0], prog.down, { uTex: 0, uTexel: [1 / SW, 1 / SH], uFirst: 1 });
    for (let i = 1; i < bloom.length; i++) {
      GLX.bind(0, bloom[i - 1].tex);
      GLX.draw(bloom[i], prog.down, { uTex: 0, uTexel: [1 / bloom[i - 1].w, 1 / bloom[i - 1].h], uFirst: 0 });
    }
    gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE);
    for (let i = bloom.length - 1; i > 0; i--) {
      GLX.bind(0, bloom[i].tex);
      GLX.draw(bloom[i - 1], prog.up, { uTex: 0, uTexel: [1 / bloom[i].w, 1 / bloom[i].h] });
    }
    gl.disable(gl.BLEND);

    // 7. tone map, 8. FXAA + dither
    GLX.bind(0, tgt.scene.tex);
    GLX.bind(1, bloom[0].tex);
    GLX.draw(tgt.ldr, prog.tone, { uScene: 0, uBloom: 1, uExposure: s.exposure, uFrame: frame, uRes: [W, H], uRaw: dbg });
    GLX.bind(0, tgt.ldr.tex);
    GLX.draw(null, prog.fxaa, { uTex: 0, uTexel: [1 / W, 1 / H], uFrame: frame });
    gl.flush();
  }

  let loopRaf = 0;
  window.renderAt = function (t) {
    if (loopRaf) { cancelAnimationFrame(loopRaf); loopRaf = 0; }
    if (prog.scene) renderAt(t, true);
  };
  window.ready = new Promise((resolve) => {
    if (!gl) { _err('WebGL2 not available'); resolve(false); return; }
    requestAnimationFrame(() => setTimeout(() => {
      try { init(); renderAt(0); } catch (e) { console.error(e); try { document.title = 'ERR ' + e.message; } catch (e2) {} }
      resolve(true);
    }, 0));
  });

  window.ready.then(() => {
    if (/[?&]still/.test(location.search)) return;
    const t0 = performance.now();
    const tick = () => {
      if (!loopRaf) return;
      renderAt(((performance.now() - t0) / 1000) % 10);
      loopRaf = requestAnimationFrame(tick);
    };
    loopRaf = requestAnimationFrame(tick);
  });
  window.addEventListener('resize', () => { W = 0; });
})();
