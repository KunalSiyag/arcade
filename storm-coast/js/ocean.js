// FFT ocean (Tessendorf-style) with a real directional spectrum, evolved on the GPU.
// Two band-limited cascades (long swell + wind sea, fine chop) are each transformed with a
// radix-2 FFT done in fragment shaders. Two real fields are packed per complex transform.
// A lagged pair of transforms gives the Jacobian at earlier times so foam can be left behind
// by crests that have moved on (stateless, so the frame is a pure function of t).
'use strict';

const OCEAN = (function () {
  const G = 9.81;
  const WIND = [0.906, 0.423];          // unit direction the sea travels toward (x, z)
  const KCUT = 2 * Math.PI / 46.0;      // band split between the cascades (wavelength 46 m)
  const CASC = [
    { N: 128, L: 320.0 },               // wavelengths 46 m .. 320 m
    { N: 256, L: 46.0 },                // wavelengths 0.36 m .. 46 m
  ];
  const LAGS = [0.55, 1.6];             // seconds, for the foam history
  const CHOP = 1.05;                    // horizontal displacement scale

  function gam(x) {                     // gamma function (Lanczos)
    const g = 7, p = [0.99999999999980993, 676.5203681218851, -1259.1392167224028,
      771.32342877765313, -176.61502916214059, 12.507343278686905, -0.13857109526572012,
      9.9843695780195716e-6, 1.5056327351493116e-7];
    if (x < 0.5) return Math.PI / (Math.sin(Math.PI * x) * gam(1 - x));
    x -= 1;
    let a = p[0];
    const t = x + g + 0.5;
    for (let i = 1; i < g + 2; i++) a += p[i] / (x + i);
    return Math.sqrt(2 * Math.PI) * Math.pow(t, x + 0.5) * Math.exp(-t) * a;
  }
  // integral of cos^(2s)(theta/2) over -pi..pi
  function dirNorm(s) { return 2 * Math.sqrt(Math.PI) * gam(s + 1) / gam(s + 1.5); }

  function sat(x) { return x < 0 ? 0 : (x > 1 ? 1 : x); }
  function sstep(a, b, x) { const t = sat((x - a) / (b - a)); return t * t * (3 - 2 * t); }

  // 2D Cartesian spectral density E(kx,kz) such that sum(E)*dk^2 = m0 (height variance)
  function spec2d(kx, kz, P, band) {
    const k = Math.hypot(kx, kz);
    if (k < 1e-7) return 0;
    const w = Math.sqrt(G * k);
    const c = Math.max(-1, Math.min(1, (kx * WIND[0] + kz * WIND[1]) / k));
    const hf2 = Math.cos(Math.acos(c) * 0.5);
    const wp = 2 * Math.PI / P.Tp;
    const ratio = wp / w;
    const sig = ratio <= 1 ? 0.07 : 0.09;
    const r = Math.exp(-(1 / ratio - 1) * (1 / ratio - 1) / (2 * sig * sig));
    let S = P.alpha * G * G * Math.pow(w, -5) * Math.exp(-1.25 * Math.pow(ratio, 4)) * Math.pow(P.gamma, r);
    S *= G / (2 * w);                                    // -> S(k)
    const s = P.sHi + (P.sLo - P.sHi) * sat(ratio * 0.9);
    let E = S * dirNorm(s) * Math.pow(hf2, 2 * s) / k;
    // long swell from the same storm
    const kp2 = 2 * Math.PI / P.Ls;
    const gs = Math.exp(-(k - kp2) * (k - kp2) / (2 * P.sigS * P.sigS));
    E += P.As * gs * dirNorm(P.swellPow) * Math.pow(hf2, 2 * P.swellPow) / k;
    // band limit (soft, so the two cascades blend)
    const m = band === 0 ? 1 - sstep(0.80 * KCUT, 1.25 * KCUT, k) : sstep(0.80 * KCUT, 1.25 * KCUT, k);
    // extra high-frequency cutoff (capillary viscosity)
    return E * m * Math.exp(-k * 0.0009);
  }

  function buildCascade(c, P) {
    const N = c.N, dk = 2 * Math.PI / c.L;
    const h0 = new Float32Array(N * N * 2), h0c = new Float32Array(N * N * 2);
    const g = gaussRng(P.seed);
    let m0 = 0, vsx = 0, vsz = 0;
    // cumulative slope variance above a wavenumber (for the roughness of filtered waves)
    const KB = [0, 0.15, 0.3, 0.6, 1.2, 2.4, 4.8, 9.6, 19.2, 1e9];
    const cum = new Float32Array(KB.length);
    for (let n = 0; n < N; n++) for (let m = 0; m < N; m++) {
      const kx = (m < N / 2 ? m : m - N) * dk, kz = (n < N / 2 ? n : n - N) * dk;
      const k = Math.hypot(kx, kz);
      const i = (m + n * N) * 2;
      if (k < 1e-7) continue;
      const E = spec2d(kx, kz, P, c.band);
      const v = E * dk * dk;                              // contribution to m0
      const sig = Math.sqrt(v * 0.5);
      h0[i] = g() * sig; h0[i + 1] = g() * sig;
      m0 += v;
      vsx += v * kx * kx; vsz += v * kz * kz;
      for (let b = 0; b < KB.length; b++) if (k > KB[b]) cum[b] += v * (kx * kx + kz * kz);
    }
    // h0c holds conj(h0) mirrored to -k, which makes h(k,t) = h0(k)e^{iwt} + conj(h0(-k))e^{-iwt}
    // exactly Hermitian, so the inverse transform is real.
    for (let n = 0; n < N; n++) for (let m = 0; m < N; m++) {
      const i = (m + n * N) * 2, j = (((N - m) % N) + ((N - n) % N) * N) * 2;
      h0c[i] = h0[j]; h0c[i + 1] = -h0[j + 1];
    }
    return { h0, h0c, m0, vsx, vsz, cum, KB };
  }

  const VS = `#version 300 es
layout(location=0) in vec2 aPos; out vec2 vUv;
void main(){ vUv = aPos*0.5+0.5; gl_Position = vec4(aPos,0.0,1.0); }`;

  const FS_EVOLVE = `#version 300 es
precision highp float; precision highp int;
in vec2 vUv; out vec4 o;
uniform sampler2D uH0, uH0c;
uniform float uL, uT; uniform int uPair, uBits;
const float PI = 3.14159265359;
const float G = 9.81;
int bitrev(int x, int bits){ int r = 0; for (int i = 0; i < bits; i++) r = (r << 1) | ((x >> i) & 1); return r; }
vec2 cmul(vec2 a, vec2 b){ return vec2(a.x*b.x - a.y*b.y, a.x*b.y + a.y*b.x); }
void main(){
  ivec2 ip = ivec2(gl_FragCoord.xy);
  int N = 1 << uBits;
  ivec2 m = ivec2(bitrev(ip.x, uBits), bitrev(ip.y, uBits));
  vec2 kv = vec2(float(m.x < N/2 ? m.x : m.x - N), float(m.y < N/2 ? m.y : m.y - N)) * (2.0*PI/uL);
  float k = length(kv), ik = 1.0 / max(k, 1e-6);
  float ph = sqrt(G*k) * uT;
  vec2 e = vec2(cos(ph), sin(ph));
  vec2 a = texelFetch(uH0, m, 0).rg;
  vec2 b = texelFetch(uH0c, m, 0).rg;      // already conj(h0) mirrored to -k
  vec2 h = cmul(a, e) + cmul(b, vec2(e.x, -e.y));
  float kx = kv.x, kz = kv.y;
  // Two real fields are packed into one complex transform: C = h*(M1 + i*M2), so that
  // ifft(C) = ifft(h*M1) + i*ifft(h*M2). M1 and M2 must be real multipliers of h, which is
  // Hermitian; real-even and imaginary-odd multipliers both give real fields.
  //   pair 0: h   = ifft(h)            jxx = ifft(h * kx^2/|k|)
  //   pair 1: jzz = ifft(h * kz^2/|k|)  jxz = ifft(h * kx*kz/|k|)
  //   pair 2: Dx  = ifft(-i h kx/|k|)   Dz  = ifft(-i h kz/|k|)
  //   pair 3: sx  = ifft(i h kx)        sz  = ifft(i h kz)
  vec2 q;
  if (uPair == 0) q = cmul(h, vec2(1.0, kx * kx * ik));
  else if (uPair == 1) q = cmul(h, vec2(kz * kz * ik, kx * kz * ik));
  else if (uPair == 2) q = cmul(h, vec2(kz * ik, -kx * ik));
  else q = cmul(h, vec2(-kz, kx));
  o = vec4(q, 0.0, 1.0);
}`;

  const FS_FFT = `#version 300 es
precision highp float; precision highp int;
in vec2 vUv; out vec4 o;
uniform sampler2D uTex; uniform int uAxis, uStage, uBits;
const float PI = 3.14159265359;
vec2 cmul(vec2 a, vec2 b){ return vec2(a.x*b.x - a.y*b.y, a.x*b.y + a.y*b.x); }
void main(){
  ivec2 ip = ivec2(gl_FragCoord.xy);
  int i = (uAxis == 0) ? ip.x : ip.y;
  int hf2 = 1 << uStage;
  int pos = i & ((hf2 << 1) - 1);
  int base = i - pos;
  int k = pos & (hf2 - 1);
  float ang = PI * float(k) / float(hf2);
  vec2 w = vec2(cos(ang), sin(ang));
  ivec2 ia = (uAxis == 0) ? ivec2(base + k, ip.y) : ivec2(ip.x, base + k);
  ivec2 ib = (uAxis == 0) ? ivec2(base + k + hf2, ip.y) : ivec2(ip.x, base + k + hf2);
  vec2 a = texelFetch(uTex, ia, 0).rg;
  vec2 b = texelFetch(uTex, ib, 0).rg;
  vec2 r = (pos < hf2) ? (a + cmul(w, b)) : (a - cmul(w, b));
  o = vec4(r, 0.0, 1.0);
}`;

  // pack the eight real fields into two RGBA16F textures (with mips)
  const FS_PACK = `#version 300 es
precision highp float;
in vec2 vUv; layout(location=0) out vec4 o0; layout(location=1) out vec4 o1;
uniform sampler2D uC0, uC1, uC2, uC3; uniform float uChop, uScale;
void main(){
  ivec2 ip = ivec2(gl_FragCoord.xy);
  vec2 c0 = texelFetch(uC0, ip, 0).rg, c1 = texelFetch(uC1, ip, 0).rg;
  vec2 c2 = texelFetch(uC2, ip, 0).rg, c3 = texelFetch(uC3, ip, 0).rg;
  // the FFT outputs are still in unit-variance spectrum units: scale them to metres first, then
  // take the Jacobian of the *scaled* displacement (J is dimensionless, so it is not scaled again)
  float h = c0.x * uScale, jxx = c0.y * uScale, jzz = c1.x * uScale, jxz = c1.y * uScale;
  float dx = c2.x * uScale, dz = c2.y * uScale, sx = c3.x * uScale, sz = c3.y * uScale;
  float J = (1.0 + uChop * jxx) * (1.0 + uChop * jzz) - uChop * uChop * jxz * jxz;
  o0 = vec4(h, dx, dz, J);
  o1 = vec4(sx, sz, jxx, jzz);
}`;

  // foam history: the wave steepness at two earlier times (cascade 0)
  const FS_LAGPACK = `#version 300 es
precision highp float;
in vec2 vUv; out vec4 o;
uniform sampler2D uA, uB; uniform float uScale;
void main(){
  ivec2 ip = ivec2(gl_FragCoord.xy);
  // each lag is one transform of pair 3: Re = sx, Im = sz
  vec2 a = texelFetch(uA, ip, 0).rg, b = texelFetch(uB, ip, 0).rg;
  o = vec4(length(a), length(b), 0.0, 1.0) * uScale;
}`;

  let prog = null;
  const casc = [];

  function mkField(gl, N, ifmt, fmt, type, filter, wrap, mips) {
    const tex = GLX.tex2D(N, N, ifmt, fmt, type, null, {
      min: mips ? gl.LINEAR_MIPMAP_LINEAR : filter, mag: filter, wrap: wrap || gl.REPEAT,
    });
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return { tex, fb, w: N, h: N, n: 1 };
  }

  function init(gl) {
    prog = {
      evolve: GLX.program(VS, FS_EVOLVE), fft: GLX.program(VS, FS_FFT),
      pack: GLX.program(VS, FS_PACK), lagpack: GLX.program(VS, FS_LAGPACK),
    };
    // one spectrum for the whole sea, split between the two cascades by wavenumber
    const P = {
      seed: 1207, Tp: 6.5, alpha: 0.0090, gamma: 2.2, sLo: 5.0, sHi: 1.5,
      Ls: 125, sigS: 0.012, As: 2.1, swellPow: 12.0,
    };
    const sp0 = buildCascade({ N: CASC[0].N, L: CASC[0].L, band: 0 }, P);
    const sp1 = buildCascade({ N: CASC[1].N, L: CASC[1].L, band: 1 }, P);
    // one amplitude scale so the two cascades are consistent with each other
    const m0 = sp0.m0 + sp1.m0;
    const scale = (3.9 / 4) / Math.sqrt(m0);          // significant wave height 3.9 m
    for (let c = 0; c < 2; c++) {
      const N = CASC[c].N, bits = Math.log2(N);
      const sp = c === 0 ? sp0 : sp1;
      const h0 = GLX.tex2D(N, N, gl.RG32F, gl.RG, gl.FLOAT, sp.h0, { min: gl.NEAREST, mag: gl.NEAREST, wrap: gl.REPEAT });
      const h0c = GLX.tex2D(N, N, gl.RG32F, gl.RG, gl.FLOAT, sp.h0c, { min: gl.NEAREST, mag: gl.NEAREST, wrap: gl.REPEAT });
      const in4 = [0, 1, 2, 3].map(() => mkField(gl, N, gl.RG32F, gl.RG, gl.FLOAT, gl.NEAREST));
      // each pair gets its own ping-pong pair, so the four results stay distinct
      const tmp = [0, 1, 2, 3].map(() => [0, 1].map(() => mkField(gl, N, gl.RG32F, gl.RG, gl.FLOAT, gl.NEAREST)));
      const A = mkField(gl, N, gl.RGBA16F, gl.RGBA, gl.HALF_FLOAT, gl.LINEAR, gl.REPEAT, true);
      const B = mkField(gl, N, gl.RGBA16F, gl.RGBA, gl.HALF_FLOAT, gl.LINEAR, gl.REPEAT, true);
      const mrt = GLX.targetMRT(N, N, [A.tex, B.tex]);
      const cum = Array.from(sp.cum).map((v) => v * scale * scale);
      casc.push({
        N, bits, L: CASC[c].L, h0, h0c, in4, tmp, A, B, mrt, sp,
        scale, varS: (sp.vsx + sp.vsz) * scale * scale, cum, KB: sp.KB,
      });
    }
    // foam history: the wave steepness at two earlier times (cascade 0)
    const N0 = CASC[0].N, bits0 = Math.log2(N0);
    const lag = LAGS.map(() => ({
      in1: mkField(gl, N0, gl.RG32F, gl.RG, gl.FLOAT, gl.NEAREST),
      tmp: [0, 1].map(() => [0, 1].map(() => mkField(gl, N0, gl.RG32F, gl.RG, gl.FLOAT, gl.NEAREST))),
    }));
    const lagTex = mkField(gl, N0, gl.RGBA16F, gl.RGBA, gl.HALF_FLOAT, gl.LINEAR, gl.REPEAT, true);
    return { lag, lagTex };
  }

  function fft(gl, src, tmp) {
    const bits = Math.log2(src.w);
    let a = src, b = tmp[0], bi = 0;
    for (let axis = 0; axis < 2; axis++) {
      for (let s = 0; s < bits; s++) {
        GLX.bind(0, a.tex);
        GLX.draw(b, prog.fft, { uTex: 0, uAxis: axis, uStage: s, uBits: bits });
        const t = a; a = b; b = tmp[1 - bi]; bi = 1 - bi;
      }
    }
    return a;
  }

  function run(gl, c, t, pairs, out) {
    for (const p of pairs) {
      GLX.bind(0, c.h0); GLX.bind(1, c.h0c);
      GLX.draw(c.in4[p], prog.evolve, { uH0: 0, uH0c: 1, uL: c.L, uT: t, uPair: p, uBits: c.bits });
      out[p] = fft(gl, c.in4[p], c.tmp[p]);
    }
  }

  function update(gl, t, state) {
    for (let c = 0; c < 2; c++) {
      const k = casc[c];
      const res = [];
      run(gl, k, t, [0, 1, 2, 3], res);
      GLX.bind(0, res[0].tex); GLX.bind(1, res[1].tex); GLX.bind(2, res[2].tex); GLX.bind(3, res[3].tex);
      GLX.draw(k.mrt, prog.pack, { uC0: 0, uC1: 1, uC2: 2, uC3: 3, uChop: CHOP, uScale: k.scale });
      gl.bindTexture(gl.TEXTURE_2D, k.A.tex); gl.generateMipmap(gl.TEXTURE_2D);
      gl.bindTexture(gl.TEXTURE_2D, k.B.tex); gl.generateMipmap(gl.TEXTURE_2D);
    }
    // foam history: the wave steepness at two earlier times
    const k0 = casc[0];
    const lres = [];
    for (let i = 0; i < LAGS.length; i++) {
      const lg = state.lag[i];
      GLX.bind(0, k0.h0); GLX.bind(1, k0.h0c);
      GLX.draw(lg.in1, prog.evolve, { uH0: 0, uH0c: 1, uL: k0.L, uT: t - LAGS[i], uPair: 3, uBits: k0.bits });
      lres.push(fft(gl, lg.in1, lg.tmp[0]));
    }
    GLX.bind(0, lres[0].tex); GLX.bind(1, lres[1].tex);
    GLX.draw(state.lagTex, prog.lagpack, { uA: 0, uB: 1, uScale: k0.scale });
    gl.bindTexture(gl.TEXTURE_2D, state.lagTex.tex); gl.generateMipmap(gl.TEXTURE_2D);
  }

  // read the cascade-0 height back (used once at init to build the camera clearance table)
  function readHeights(gl, out) {
    const k = casc[0];
    gl.bindFramebuffer(gl.FRAMEBUFFER, k.A.fb);
    gl.readPixels(0, 0, k.N, k.N, gl.RGBA, gl.FLOAT, out);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  return { init, update, readHeights, casc, CASC, KCUT, LAGS, CHOP, WIND, G };
})();
