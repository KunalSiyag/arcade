// Headland heightfield + rock material bakes (CPU, seeded, run once at init).
'use strict';

// The headland spine runs from (-58, -10) to (360, 96), so the rectangle has to reach past the
// mainland end of it, or the headland is cut off in mid-air and the sea shows above its top.
const TERR = { ox: -300, oz: -170, sx: 760, sz: 380, N: 1024 };
const LHS = { x: 6, z: 4 };                       // lighthouse base (x, z)
const STACKS = [[-92, -30, 10, 19], [-128, -8, 6.5, 8.5], [-66, -52, 4.5, 5.5]];

function smooth5(x) { return x * x * x * (x * (x * 6 - 15) + 10); }
function clamp01(x) { return x < 0 ? 0 : (x > 1 ? 1 : x); }
function sstep(a, b, x) { const t = clamp01((x - a) / (b - a)); return t * t * (3 - 2 * t); }
function mix(a, b, t) { return a + (b - a) * t; }

function makeNoise2D(seed) {
  const rnd = mulberry32(seed);
  const tabs = new Map();
  function tab(P) {
    let t = tabs.get(P);
    if (!t) { t = new Float32Array(P * P); for (let i = 0; i < t.length; i++) t[i] = rnd(); tabs.set(P, t); }
    return t;
  }
  return function (x, y, P) {
    const t = tab(P);
    const ix = Math.floor(x), iy = Math.floor(y);
    const fx = smooth5(x - ix), fy = smooth5(y - iy);
    const x0 = ((ix % P) + P) % P, y0 = ((iy % P) + P) % P;
    const x1 = (x0 + 1) % P, y1 = (y0 + 1) % P;
    const a = t[x0 + y0 * P], b = t[x1 + y0 * P], c = t[x0 + y1 * P], d = t[x1 + y1 * P];
    return a + (b - a) * fx + (c - a) * fy + (a - b - c + d) * fx * fy;
  };
}
function fbm2(n2, x, y, base, oct, gain) {
  let s = 0, a = 0.5, f = base, n = 0;
  for (let o = 0; o < oct; o++) { s += a * n2(x * f, y * f, f); n += a; a *= gain; f *= 2; }
  return s / n;
}
function ridged2(n2, x, y, base, oct, gain) {
  let s = 0, a = 0.5, f = base, n = 0, w = 1;
  for (let o = 0; o < oct; o++) {
    const v = 1.0 - Math.abs(2.0 * n2(x * f, y * f, f) - 1.0);
    s += a * v * v * w; n += a; a *= gain; f *= 2; w = clamp01(v * 1.6);
  }
  return s / n;
}

function makeTerrain(seed) {
  const n2 = makeNoise2D(seed);
  const ax = -58, az = -10, bx = 360, bz = 96;      // headland spine, tip to mainland
  const dx = bx - ax, dz = bz - az, L2 = dx * dx + dz * dz;
  function H(x, z) {
    let s = ((x - ax) * dx + (z - az) * dz) / L2;
    const sc = clamp01(s);
    const px = ax + dx * sc, pz = az + dz * sc;
    const d = Math.hypot(x - px, z - pz);
    const wn = fbm2(n2, x * 0.011, z * 0.011, 4, 4, 0.5) - 0.5;
    const w = 26 + 66 * sc + 22 * wn;
    // Past the end of the spine the headland joins the mainland, so the width keeps growing
    // instead of being clamped: clamping left a notch at the far end through which the horizon
    // showed as a flat rectangle between two buttresses.
    const far = Math.max(0, s - 1.0);
    const top = 31 + 15 * sc + 9 * (fbm2(n2, x * 0.013 + 3.1, z * 0.013, 4, 4, 0.5) - 0.5);
    const e = w + far * 260.0 - d;                    // >0 inside the headland
    // the seabed at the foot of the cliff, continuous across e = 0 so that the profile has no
    // step there: a step showed up as a flat shelf of bare rock at the waterline
    const pl = sstep(-16, 0, e);
    const seabed = -3.4 + 1.6 * pl - Math.min(40, -e * 0.5)
      + (fbm2(n2, x * 0.09, z * 0.09, 4, 3, 0.5) - 0.5) * 2.4 * sstep(-22, -2, e);
    let h;
    if (e > 0) {
      // stepped cliff: a steep face rising out of the seabed, a wave-cut bench near the
      // waterline, a rounded grassy top
      const face = sstep(0, 9, e);
      const bench = sstep(0, 3.0, e);
      h = Math.max(seabed, top * Math.pow(face, 0.62) + 2.2 * bench);
      const r = ridged2(n2, x * 0.040, z * 0.040, 4, 4, 0.55);
      // All of the ragged detail is confined to the face, below the lip. The skyline of a headland
      // seen from sea level is the lip itself, and anything that sticks up there reads as debris
      // on a paused frame, so the lip is rolled off over the last few metres of the face.
      const lip = 1.0 - sstep(4.0, 11.0, e);
      h += (r - 0.42) * 12.0 * lip;
      // buttresses and gullies: the face breaks into columns of varying width
      const col = ridged2(n2, x * 0.085 + 5.3, z * 0.085 + 1.7, 4, 3, 0.5);
      h += (col - 0.45) * 7.5 * sstep(0.5, 4, e) * lip;
      h += (fbm2(n2, x * 0.15, z * 0.15, 4, 3, 0.5) - 0.5) * 3.6 * sstep(0, 3, e) * lip;
      // bedding planes: ledges that follow the (warped) height
      const warp = 5.0 * (fbm2(n2, x * 0.022, z * 0.022, 4, 3, 0.5) - 0.5);
      const bed = h + warp;
      const step = Math.sin(bed * 0.95) + 0.35 * Math.sin(bed * 2.7 + 1.3);
      h += 1.5 * step * sstep(0, 4, e) * lip;
    } else {
      // wave-cut platform and shoaling seabed, continuous with the foot of the cliff
      h = seabed;
    }
    // sea stacks and skerries
    for (const st of STACKS) {
      const rn = 0.8 + 0.55 * fbm2(n2, x * 0.07, z * 0.07, 4, 3, 0.5);
      const ds = Math.hypot(x - st[0], z - st[1]) / (st[2] * rn);
      if (ds < 1.5) {
        const rr = ridged2(n2, x * 0.11 + 9.0, z * 0.11, 4, 3, 0.55);
        const hs = st[3] * Math.pow(sstep(1.05, 0.30, ds), 0.7) + (rr - 0.4) * 5.0 * sstep(1.2, 0.5, ds);
        const base = -1.0 - 3.0 * sstep(0.9, 1.5, ds);
        h = Math.max(h, hs + base);
      }
    }
    return h;
  }
  const N = TERR.N;
  const data = new Float32Array(N * N);
  // oversampled: the profile is evaluated at 2x resolution and reduced with a 3x3 tent, which
  // removes the single-texel spikes that a point-sampled ridged field leaves in the silhouette
  const OS = 2, W = N * OS, tmp = new Float32Array(W * W);
  const tent = [1, 2, 1, 2, 4, 2, 1, 2, 1];
  for (let j = 0; j < W; j++) for (let i = 0; i < W; i++) {
    const x = TERR.ox + (i + 0.5) / W * TERR.sx, z = TERR.oz + (j + 0.5) / W * TERR.sz;
    let h = H(x, z);
    const ex = Math.min(i, W - 1 - i) / (28 * OS), ez = Math.min(j, W - 1 - j) / (28 * OS);
    const m = Math.min(1, Math.min(ex, ez));
    if (m < 1) h = Math.min(h, -8 + (h + 8) * m);
    tmp[i + j * W] = h;
  }
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
    let s = 0;
    for (let b = -1; b <= 1; b++) for (let a = -1; a <= 1; a++) {
      const ii = Math.min(W - 1, Math.max(0, i * OS + a)), jj = Math.min(W - 1, Math.max(0, j * OS + b));
      s += tmp[ii + jj * W] * tent[(a + 1) + (b + 1) * 3];
    }
    data[i + j * N] = s / 16;
  }
  // Conservative horizontal distance fields for the ray march. For each of eight height
  // thresholds, band k stores the distance from every texel to the nearest texel that is higher
  // than the threshold. A ray at height y can then be advanced by the distance of the highest
  // band whose threshold is still below y: no terrain within that distance can reach the ray.
  // (A max-height pyramid cannot do this: one tall cliff inside a coarse cell makes every ray
  // below it crawl, however far away the cliff is.)
  const BANDS = [-6, 0, 6, 12, 20, 28, 36, 44];
  const dist = BANDS.map((T) => {
    const f = new Float32Array(N * N);
    for (let i = 0; i < N * N; i++) f[i] = data[i] > T ? 0 : 1e12;
    edt2d(f, N);
    for (let i = 0; i < N * N; i++) f[i] = Math.sqrt(f[i]);
    return f;
  });
  // packed two per texture, in metres, as RGBA16F so the shader needs two taps per march step
  const pack = (a, b, c, d) => {
    const o = new Float32Array(N * N * 4);
    const ts = Math.min(TERR.sx, TERR.sz) / N;
    for (let i = 0; i < N * N; i++) { o[i * 4] = dist[a][i] * ts; o[i * 4 + 1] = dist[b][i] * ts; o[i * 4 + 2] = dist[c][i] * ts; o[i * 4 + 3] = dist[d][i] * ts; }
    return o;
  };
  return { data, H, distPacked: [pack(0, 1, 2, 3), pack(4, 5, 6, 7)], BANDS };
}

// exact squared Euclidean distance transform (Felzenszwalb & Huttenlocher), in place
function edt2d(f, N) {
  const INF = 1e12;
  const n = N, d = new Float32Array(n), v = new Int32Array(n), z = new Float32Array(n + 1);
  const g = new Float32Array(n);
  for (let x = 0; x < n; x++) {
    for (let y = 0; y < n; y++) g[y] = f[x + y * n];
    dt1d(g, n, d, v, z, INF);
    for (let y = 0; y < n; y++) f[x + y * n] = d[y];
  }
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) g[x] = f[x + y * n];
    dt1d(g, n, d, v, z, INF);
    for (let x = 0; x < n; x++) f[x + y * n] = d[x];
  }
}
function dt1d(f, n, d, v, z, INF) {
  let k = 0;
  v[0] = 0; z[0] = -INF; z[1] = INF;
  for (let q = 1; q < n; q++) {
    let s;
    for (;;) {
      const p = v[k];
      s = ((f[q] + q * q) - (f[p] + p * p)) / (2 * q - 2 * p);
      if (s <= z[k] && k > 0) k--; else break;
    }
    k++; v[k] = q; z[k] = s; z[k + 1] = INF;
  }
  k = 0;
  for (let q = 0; q < n; q++) {
    while (z[k + 1] < q) k++;
    const p = v[k];
    d[q] = (q - p) * (q - p) + f[p];
  }
}

// ---- rock material texture (tileable, 512^2, RGBA8) -----------------------------
// R = height (ridged strata + cracks), G/B = d(height)/dx, d/dy, A = large-scale tonal variation
function bakeRock(S) {
  const n2 = makeNoise2D(9001), n3 = makeNoise2D(3311);
  const f = new Float32Array(S * S);
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
    const u = x / S, v = y / S;
    // bedding: stretched along u, warped
    const warp = fbm2(n2, u * 6, v * 6, 6, 4, 0.55) * 0.10;
    const bed = fbm2(n3, u * 3 + warp, (v + warp) * 22, 3, 4, 0.6);
    const rid = ridged2(n2, u * 8, v * 8, 8, 5, 0.55);
    const fine = fbm2(n3, u * 32, v * 32, 32, 4, 0.6);
    // cracks: thin dark lines from a ridged field
    const cr = ridged2(n2, u * 5 + 0.37, v * 5 + 0.11, 5, 4, 0.5);
    const crack = sstep(0.80, 0.97, cr);
    f[x + y * S] = clamp01(bed * 0.42 + rid * 0.40 + fine * 0.18 - crack * 0.35);
  }
  const out = new Uint8Array(S * S * 4);
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
    const i = x + y * S;
    const xm = (x + S - 1) % S, xp = (x + 1) % S, ym = (y + S - 1) % S, yp = (y + 1) % S;
    const gx = (f[xp + y * S] - f[xm + y * S]) * 0.5, gy = (f[x + yp * S] - f[x + ym * S]) * 0.5;
    const tone = fbm2(n3, x / S * 4 + 5.0, y / S * 4, 4, 5, 0.55);
    out[i * 4] = Math.round(f[i] * 255);
    out[i * 4 + 1] = Math.round(clamp01(0.5 + gx * 7.0) * 255);
    out[i * 4 + 2] = Math.round(clamp01(0.5 + gy * 7.0) * 255);
    out[i * 4 + 3] = Math.round(clamp01(tone) * 255);
  }
  return out;
}

// ---- foam texture (tileable, 512^2): R = bubbly foam mask, G = thin streak mask ------
function bakeFoam(S) {
  const n2 = makeNoise2D(5150), n3 = makeNoise2D(7711);
  const out = new Uint8Array(S * S * 4);
  const wor = (x, y, P, seed) => {
    // tileable worley on a jittered grid
    const ix = Math.floor(x), iy = Math.floor(y);
    let best = 9, second = 9;
    for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) {
      const cx = ix + i, cy = iy + j;
      const wx = ((cx % P) + P) % P, wy = ((cy % P) + P) % P;
      const h1 = n2(wx + seed, wy + seed * 1.7, P), h2 = n3(wx + seed * 2.3, wy + 0.5, P);
      const px = cx + h1 - x, py = cy + h2 - y;
      const d = px * px + py * py;
      if (d < best) { second = best; best = d; } else if (d < second) second = d;
    }
    return [Math.sqrt(best), Math.sqrt(second)];
  };
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
    const u = x / S, v = y / S;
    // cellular bubbles: thin bright cell walls
    const w1 = wor(u * 12, v * 12, 12, 1.0);
    const w2 = wor(u * 30, v * 30, 30, 4.0);
    const w3 = wor(u * 72, v * 72, 72, 9.0);
    const wall = (w) => 1.0 - sstep(0.0, 0.16, w[1] - w[0]);
    let cell = wall(w1) * 0.5 + wall(w2) * 0.35 + wall(w3) * 0.28;
    const blot = fbm2(n2, u * 4, v * 4, 4, 5, 0.6);
    const bub = clamp01(cell * (0.55 + 0.9 * blot) + 0.25 * blot * blot);
    // streaks: strongly anisotropic, tileable
    const st = fbm2(n3, u * 2.0 + 0.3 * fbm2(n2, u * 3, v * 3, 3, 3, 0.5), v * 26, 2, 4, 0.62);
    const st2 = fbm2(n3, u * 6.0, v * 60 + 3.0, 6, 3, 0.6);
    const streak = clamp01(sstep(0.42, 0.78, st) * 0.75 + sstep(0.5, 0.85, st2) * 0.35);
    const i = (x + y * S) * 4;
    out[i] = Math.round(bub * 255);
    out[i + 1] = Math.round(streak * 255);
    out[i + 2] = Math.round(clamp01(blot) * 255);
    out[i + 3] = Math.round(clamp01(fbm2(n2, u * 8 + 2.0, v * 8 + 1.0, 8, 5, 0.6)) * 255);
  }
  return out;
}

// ---- 3D cloud noise (64^3, RGBA8): R = perlin-worley, G = worley fbm, B = perlin fbm, A = worley hi
function bakeCloudNoise(S) {
  const n2 = makeNoise2D(2718);
  const out = new Uint8Array(S * S * S * 4);
  const v3 = (x, y, z, P, seed) => {
    const ix = Math.floor(x), iy = Math.floor(y), iz = Math.floor(z);
    const fx = smooth5(x - ix), fy = smooth5(y - iy), fz = smooth5(z - iz);
    const w = (a, b, c) => n2((((a % P) + P) % P) + seed, (((b % P) + P) % P) + (((c % P) + P) % P) * 0.731, P);
    const a = w(ix, iy, iz), b = w(ix + 1, iy, iz), c = w(ix, iy + 1, iz), d = w(ix + 1, iy + 1, iz);
    const e = w(ix, iy, iz + 1), g = w(ix + 1, iy, iz + 1), h = w(ix, iy + 1, iz + 1), k = w(ix + 1, iy + 1, iz + 1);
    const x00 = a + (b - a) * fx, x10 = c + (d - c) * fx, x01 = e + (g - e) * fx, x11 = h + (k - h) * fx;
    return (x00 + (x10 - x00) * fy) * (1 - fz) + (x01 + (x11 - x01) * fy) * fz;
  };
  const wor3 = (x, y, z, P, seed) => {
    const ix = Math.floor(x), iy = Math.floor(y), iz = Math.floor(z);
    let best = 9;
    for (let dz = -1; dz <= 1; dz++) for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const cx = ix + dx, cy = iy + dy, cz = iz + dz;
      const wx = ((cx % P) + P) % P, wy = ((cy % P) + P) % P, wz = ((cz % P) + P) % P;
      const px = cx + n2(wx + seed, wy + wz * 1.3, P) - x;
      const py = cy + n2(wy + seed * 1.9, wz + wx * 0.7, P) - y;
      const pz = cz + n2(wz + seed * 2.7, wx + wy * 0.9, P) - z;
      const d = px * px + py * py + pz * pz;
      if (d < best) best = d;
    }
    return 1.0 - Math.min(1, Math.sqrt(best));
  };
  let i = 0;
  for (let z = 0; z < S; z++) for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
    const u = x / S, v = y / S, w = z / S;
    const p = v3(u * 4, v * 4, w * 4, 4, 0.0) * 0.55 + v3(u * 8, v * 8, w * 8, 8, 1.0) * 0.3 + v3(u * 16, v * 16, w * 16, 16, 2.0) * 0.15;
    const w1 = wor3(u * 4, v * 4, w * 4, 4, 3.0) * 0.625 + wor3(u * 8, v * 8, w * 8, 8, 4.0) * 0.25 + wor3(u * 16, v * 16, w * 16, 16, 5.0) * 0.125;
    const w2 = wor3(u * 8, v * 8, w * 8, 8, 6.0) * 0.625 + wor3(u * 16, v * 16, w * 16, 16, 7.0) * 0.25 + wor3(u * 32, v * 32, w * 32, 32, 8.0) * 0.125;
    const w3 = wor3(u * 16, v * 16, w * 16, 16, 9.0) * 0.7 + wor3(u * 32, v * 32, w * 32, 32, 10.0) * 0.3;
    const pw = clamp01((p - (w1 - 1.0)) / (1.0 - (w1 - 1.0)));
    out[i++] = Math.round(pw * 255);
    out[i++] = Math.round(clamp01(w2) * 255);
    out[i++] = Math.round(clamp01(p) * 255);
    out[i++] = Math.round(clamp01(w3) * 255);
  }
  return out;
}
