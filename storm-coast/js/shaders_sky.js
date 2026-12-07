// Sky, atmosphere and volumetric clouds (GLSL ES 3.00).
'use strict';

const GLSL_SKY_COMMON = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
precision highp sampler3D;
` + GLSL_NOISE + `
uniform vec3 uSunDir;        // unit vector toward the sun
uniform vec3 uSunE;          // sun irradiance at the top of the atmosphere (arbitrary units)
uniform float uSunVis;       // 0..1 how much of the sun gets through the deck
uniform float uBreak;        // 0..1 storm breaking open
uniform vec3 uCamPos;
uniform float uT;

// ---- atmosphere: single scattering, numerically integrated -----------------------
const float RE = 6360e3;
const float RA = 6460e3;
const vec3 BR = vec3(5.8e-6, 13.5e-6, 33.1e-6);
const float BM = 1.1e-5;                     // marine haze
const float HR = 8000.0, HM = 1100.0;
const vec3 BO = vec3(0.65e-6, 1.88e-6, 0.085e-6);   // ozone

// relative optical air mass of the direct beam (Kasten & Young), from the sun's elevation
float airMass(float mu){
  float el = asin(clamp(mu, 0.0, 1.0)) * 57.29578;
  return 1.0 / (max(mu, 0.0) + 0.50572 * pow(max(el + 6.07995, 0.5), -1.6364));
}
// optical depth from a point at height h toward the sun
float lightOD(vec3 q){
  float h = max(length(q) - RE, 0.0);
  float am = airMass(uSunDir.y);
  return (HR * exp(-h / HR) + 0.9 * HM * exp(-h / HM) + 0.3 * 1.6 * 8000.0 * exp(-h / 8000.0)) * am;
}
vec3 skyScatter(vec3 rd){
  vec3 p = vec3(0.0, RE + max(uCamPos.y, 1.0), 0.0);
  rd.y = max(rd.y, 0.0);
  float b = dot(p, rd), c = dot(p, p) - RA * RA;
  float t1 = -b + sqrt(max(b * b - c, 0.0));
  const int NS = 16;
  float mu = dot(rd, uSunDir);
  float pr = 3.0 / (16.0 * PI) * (1.0 + mu * mu);
  const float g = 0.76;
  float pm = 3.0 / (8.0 * PI) * ((1.0 - g * g) * (1.0 + mu * mu)) / ((2.0 + g * g) * pow(1.0 + g * g - 2.0 * g * mu, 1.5));
  float odR = 0.0, odM = 0.0, odO = 0.0;
  vec3 sumR = vec3(0.0), sumM = vec3(0.0), sumMs = vec3(0.0);
  float tprev = 0.0;
  for (int i = 0; i < NS; i++) {
    // quadratic step distribution: the dense low atmosphere is sampled finely, the thin upper air coarsely
    float f1 = float(i + 1) / float(NS);
    float tnext = t1 * f1 * f1;
    float dt = tnext - tprev;
    float tm = tprev + dt * 0.5;
    tprev = tnext;
    vec3 q = p + rd * tm;
    float h = max(length(q) - RE, 0.0);
    float hr = exp(-h / HR), hm = exp(-h / HM), ho = exp(-h / 8000.0) * 1.6;
    odR += hr * dt; odM += hm * dt; odO += ho * dt;
    float l = lightOD(q);
    vec3 tau = BR * (odR + l) + BM * (odM + l * 0.9) + BO * (odO + l * 0.3);
    vec3 att = exp(-tau);
    sumR += att * hr * dt; sumM += att * hm * dt;
    // multiple scattering: the diffuse field is lit through a much thinner path than the direct beam
    float lms = l * 0.22;
    vec3 attMs = exp(-(BR * (odR + lms) + BM * (odM + lms * 0.9) + BO * (odO + lms * 0.3)));
    sumMs += attMs * hr * dt;
  }
  vec3 single = sumR * BR * pr + sumM * BM * pm;
  // multiple scattering: a blue-ish diffuse field that keeps the sky from going black
  vec3 ms = sumMs * (BR * 1.0 + vec3(2.2e-6, 2.6e-6, 3.0e-6)) * (0.9 / (4.0 * PI));
  return uSunE * (single + ms);
}
// sun transmittance to the ground (colour of the direct beam)
vec3 sunTransmittance(){
  vec3 p = vec3(0.0, RE + max(uCamPos.y, 1.0), 0.0);
  float l = lightOD(p);
  return exp(-(BR * l + BM * l * 0.9 + BO * l * 0.3));
}

// how much of the sky's diffuse light reaches the ground through the deck
float deckTransmit(){ return mix(0.085, 1.0, smoothstep(0.0, 0.85, uSunVis)); }
// ---- low-level haze for aerial perspective --------------------------------------
vec3 hazeExt(){ return vec3(0.00016, 0.00021, 0.00029) * mix(1.9, 1.0, uBreak); }
float hazeDensity(float y){ return exp(-max(y, 0.0) / 380.0); }
`;

// ---------------------------------------------------------------- cloud map
// R = column coverage, G = vertical shape, B = sun optical depth at sea level
const FS_CLOUDMAP = GLSL_SKY_COMMON + `
in vec2 vUv; out vec4 o;
uniform sampler3D uNoise3;
uniform vec2 uCloudOrigin; uniform float uCloudSize, uCloudBase, uCloudTop, uCloudCover, uCloudOpen;
float coverage(vec2 xz){
  vec2 p = xz * 0.00011;
  float big = pfbm2(p * 0.9 + vec2(3.7, 1.9), 1000.0, 4);
  float mid = pfbm2(p * 3.1 + vec2(0.13, 0.4), 1000.0, 4);
  float c = mix(big, mid, 0.40);
  // the tear: a ragged slot along the sun azimuth, widening as the storm breaks
  vec2 sdir = normalize(uSunDir.xz);
  vec2 rel = xz - uCamPos.xz;
  float along = dot(rel, sdir), across = dot(rel, vec2(-sdir.y, sdir.x));
  // ragged edges at several scales
  float rag = pfbm2(p * 7.0 + vec2(1.7, 4.2), 1000.0, 5) - 0.5;
  float rag2 = pfbm2(p * 23.0 + vec2(5.1, 0.7), 1000.0, 4) - 0.5;
  float wid = 700.0 + 3200.0 * uCloudOpen + 1100.0 * rag + 500.0 * rag2;
  // a soft-edged slot: the Gaussian is replaced by a smoother falloff so the deck thins out
  // gradually into broken cloud rather than ending at a hard line
  float u = abs(across) / wid;
  float slot = exp(-u * u) * smoothstep(400.0, 2200.0, along) * (1.0 - smoothstep(30000.0, 44000.0, along));
  // a second break to the side of the sun
  float hole = exp(-pow((along - 7500.0) / 3800.0, 2.0) - pow((across + 3800.0) / (1300.0 + 1700.0 * uCloudOpen), 2.0));
  // the noise is damped inside the slot so the break really clears
  float cover = uCloudCover - (slot * 1.25 + hole * 0.85) * uCloudOpen + (c - 0.5) * 2.2 * (1.0 - 0.75 * slot * uCloudOpen);
  cover += (0.45 * rag + 0.28 * rag2) * uCloudOpen * (1.0 - 0.6 * slot);
  return cover;
}
float colDens(vec2 xz){
  float c = coverage(xz);
  // break the coverage with 3D noise at three scales: this is what makes the edge of the deck ragged
  float n = texture(uNoise3, vec3(xz * 0.000085, 0.37)).r * 0.55
          + texture(uNoise3, vec3(xz * 0.00031, 0.71)).g * 0.30
          + texture(uNoise3, vec3(xz * 0.00105, 0.13)).b * 0.15;
  // inside the tear the noise is damped so that the slot is really clear sky
  vec2 sdir = normalize(uSunDir.xz);
  vec2 rel = xz - uCamPos.xz;
  float along = dot(rel, sdir), across = dot(rel, vec2(-sdir.y, sdir.x));
  float u = abs(across) / (700.0 + 3200.0 * uCloudOpen);
  float damp = 1.0 - 0.70 * uCloudOpen * exp(-u * u) * smoothstep(400.0, 2200.0, along);
  return saturate(c + (n - 0.5) * 0.95 * damp);
}
void main(){
  vec2 xz = uCloudOrigin + vUv * uCloudSize;
  float c = colDens(xz);
  float od = 0.0;
  float ta = uCloudBase / uSunDir.y, tb = uCloudTop / uSunDir.y;
  for (int i = 0; i < 10; i++) {
    vec2 q = xz + uSunDir.xz * mix(ta, tb, (float(i) + 0.5) / 10.0);
    od += colDens(q) / 10.0;
  }
  o = vec4(c, saturate(c * 1.6 - 0.1), od * (tb - ta) * 0.0012, 1.0);
}`;

// ---- clouds
const GLSL_CLOUDS = `
uniform sampler3D uNoise3;
uniform sampler2D uCloudMap;
uniform vec2 uCloudOrigin; uniform float uCloudSize, uCloudBase, uCloudTop;

// a broken storm deck: ragged, with a relief underside, holes and towering tops
float cloudDensity(vec3 p, out float hf, out float thick){
  float h = (p.y - uCloudBase) / (uCloudTop - uCloudBase);
  hf = h;
  thick = 0.0;
  if (h < 0.0 || h > 1.0) return 0.0;
  vec2 uv = (p.xz - uCloudOrigin) / uCloudSize;
  vec4 cm = texture(uCloudMap, uv);
  if (cm.r <= 0.001) return 0.0;
  vec3 q = p * vec3(0.00034, 0.00058, 0.00034) + vec3(uT * 0.012, 0.0, uT * 0.005);
  vec4 n = texture(uNoise3, q);
  vec4 n2 = texture(uNoise3, q * 3.7 + vec3(0.31, 0.57, 0.13));
  float bill = n.r * 0.62 + n2.b * 0.38;
  // the base is lower where the deck is thick, so the underside hangs in mammatus-like lobes
  float baseH = 0.05 + 0.42 * (1.0 - smoothstep(0.10, 0.95, cm.r)) + 0.34 * (bill - 0.5);
  float topH = mix(0.26, 1.0, smoothstep(0.35, 0.95, cm.r)) + 0.22 * (bill - 0.5);
  float hg = smoothstep(baseH - 0.16, baseH + 0.12, h) * (1.0 - smoothstep(topH * 0.55, topH, h));
  // the underside is mammatus-like: lumpy, with hanging lobes
  float lump = texture(uNoise3, q * 2.3 + vec3(0.11, 0.42, 0.83)).g;
  float s = hg * 2.1 - (1.0 - bill) * 1.15;
  s -= (1.0 - lump) * 0.45 * (1.0 - smoothstep(baseH, baseH + 0.30, h));
  // overhead optical depth: how much cloud is above this point (drives the dark underside)
  thick = max(topH - h, 0.0) * (0.45 + 1.1 * cm.r);
  if (s <= 0.0) return 0.0;
  vec3 q2 = p * 0.00130 + vec3(uT * 0.03, 0.0, uT * 0.012);
  vec4 e1 = texture(uNoise3, q2);
  vec4 e2 = texture(uNoise3, q2 * 4.1 + vec3(0.7, 0.2, 0.5));
  // optically soft, so the march can see the relief of the underside
  float d = s * 0.0030;
  // worley erosion carves the cauliflower edges
  d = max(d - (e1.g * 0.5 + e1.a * 0.3 + e2.g * 0.2) * 0.0026 * (1.0 - saturate(s * 1.5)), 0.0);
  return d;
}
// high, thin veil above the deck (gives the bright streaks around the sun)
float veilDensity(vec3 p){
  float h = (p.y - 5200.0) / 900.0;
  if (h < 0.0 || h > 1.0) return 0.0;
  vec2 q = p.xz * 0.000045 + vec2(uT * 0.0015, 0.0);
  float n = pfbm2(q * vec2(1.0, 3.2) + 4.0, 1000.0, 5);
  float n2 = pfbm2(q * 7.0 + 9.0, 1000.0, 4);
  return smoothstep(0.38, 0.75, n * 0.75 + n2 * 0.35) * sin(h * PI) * 0.0011;
}
vec4 marchClouds(vec3 ro, vec3 rd, float jitter, int steps){
  vec4 res = vec4(0.0, 0.0, 0.0, 1.0);
  if (rd.y < 0.006) return res;
  // the deck's underside hangs below uCloudBase, so the march starts lower
  float lo = uCloudBase * 0.45, hi = uCloudTop;
  float t0 = max((lo - ro.y) / rd.y, 0.0);
  float t1 = min((hi - ro.y) / rd.y, t0 + 30000.0);
  float mu = dot(rd, uSunDir);
  const float g1 = 0.80;
  float ph = mix(0.075, 0.28, pow(saturate(mu * 0.5 + 0.5), 2.5))
           + 1.0 * pow(saturate(mu), 22.0) + 0.30 * pow(saturate(mu), 4.0);
  vec3 sunT = sunTransmittance();
  // light reaching the deck from above: warm and strong, the cloud tops catch the sun
  vec3 sunL = uSunE * mix(vec3(1.0, 0.74, 0.50), vec3(1.0), 0.25) * (0.05 + 0.95 * uSunVis) * 0.030;
  vec3 ambTop = skyScatter(vec3(0.0, 1.0, 0.0)) * 1.3 + skyScatter(normalize(vec3(uSunDir.x, 0.25, uSunDir.z))) * 0.9;
  // the underside is lit by the sea and the sky below: cool and dim
  vec3 ambBot = skyScatter(normalize(vec3(rd.x, 0.06, rd.z))) * 0.10 + skyScatter(vec3(0.0, 1.0, 0.0)) * 0.10
              + vec3(0.10, 0.14, 0.20) * 0.02;
  // silver lining: thin cloud near the sun scatters forward
  vec3 silver = sunL * (0.9 * pow(saturate(mu), 10.0) + 3.5 * pow(saturate(mu), 60.0));
  if (t1 > t0) {
    float dt = (t1 - t0) / float(steps);
    // start at the density-weighted height where the deck actually begins
    float t = t0 + dt * jitter;
    for (int i = 0; i < 96; i++) {
      if (i >= steps) break;
      vec3 p = ro + rd * t;
      float hf, th;
      float d = cloudDensity(p, hf, th);
      if (d > 0.0) {
        // light: three taps along the sun direction
        float od = 0.0;
        float hf2, th2;
        od += cloudDensity(p + uSunDir * 80.0, hf2, th2) * 80.0;
        od += cloudDensity(p + uSunDir * 320.0, hf2, th2) * 320.0 * 0.8;
        od += cloudDensity(p + uSunDir * 900.0, hf2, th2) * 900.0 * 0.6;
        float Tl = exp(-od) + 0.022 * exp(-od * 0.08);
        // optical depth from the top of the deck down to this point (for the ambient gradient)
        float up = exp(-th * 3.0);
        // a thick deck is dark underneath: this is what makes a storm sky read as a storm
        float dark = exp(-th * 1.9);
        vec3 L = sunL * Tl * ph * mix(0.12, 1.0, dark) + mix(ambBot, ambTop, up) * 0.30 * mix(0.25, 1.0, dark);
        // powder: the edges of a thick cloud are darker, which gives the deck its body
        L *= 1.0 - 0.50 * exp(-d * 900.0);
        // thin cloud in front of the sun glows
        L += silver * exp(-od * 0.55) * (1.0 - exp(-d * 180.0));
        float a = 1.0 - exp(-d * dt);
        res.rgb += res.a * L * a;
        res.a *= 1.0 - a;
        if (res.a < 0.015) { res.a = 0.0; break; }
      }
      t += dt;
    }
  }
  // high veil: thin cloud far above, seen only where the deck has opened
  float v0 = (5200.0 - ro.y) / rd.y, v1 = (6100.0 - ro.y) / rd.y;
  if (v0 < 60000.0) {
    float vt = min(v1, 60000.0);
    float acc = 0.0;
    for (int i = 0; i < 6; i++) acc += veilDensity(ro + rd * mix(v0, vt, (float(i) + 0.5) / 6.0));
    float a = 1.0 - exp(-acc * (vt - v0) / 6.0);
    vec3 L = sunL * (0.35 + 1.4 * pow(saturate(mu), 6.0)) + ambTop * 0.35;
    res.rgb = res.rgb * (1.0 - a * res.a) + L * a * res.a;
    res.a *= 1.0 - a;
  }
  return res;
}
`;

// ---------------------------------------------------------------- sky pass
const FS_SKY = GLSL_SKY_COMMON + GLSL_CLOUDS + `
in vec2 vUv; out vec4 o;
uniform int uMode;                 // 0 = screen, 1 = hemisphere environment
uniform int uSteps;                // cloud march steps (screen: full, environment: reduced)
uniform vec4 uBandV;               // v0, v1 of the environment rows to refresh this frame
uniform vec3 uCamRight, uCamUp, uCamFwd; uniform vec2 uTan;
void main(){
  vec3 rd; float jit;
  if (uMode == 0) {
    vec2 ndc = vUv * 2.0 - 1.0;
    rd = normalize(uCamFwd + uCamRight * ndc.x * uTan.x + uCamUp * ndc.y * uTan.y);
    jit = 0.5 + 0.5 * (ign(gl_FragCoord.xy) - 0.5);
  } else {
    float az = (vUv.x - 0.5) * 2.0 * PI;
    float el = vUv.y * vUv.y;
    rd = normalize(vec3(cos(az) * sqrt(max(1.0 - el * el, 0.0)), el, sin(az) * sqrt(max(1.0 - el * el, 0.0))));
    jit = ign(gl_FragCoord.xy + 17.0);
    // the environment map is refreshed a few rows per frame (see main.js); rows outside the
    // slice are discarded so the previous content of the texture is kept
    if (vUv.y < uBandV.x || vUv.y >= uBandV.y) discard;
  }
  vec3 sky = skyScatter(rd);
  vec4 cl = marchClouds(uCamPos, rd, jit, uSteps);
  // distant cloud sinks into the marine haze
  float tH = uCloudBase / max(rd.y, 0.02);
  vec3 Tc = exp(-hazeExt() * min(tH, 40000.0) * 0.22);
  vec3 hz = skyScatter(normalize(vec3(rd.x, 0.035, rd.z))) * deckTransmit();
  vec3 col = mix(hz, sky * cl.a + cl.rgb, Tc);
  // the sun disc and its aureole, seen through the gaps in the deck
  float mu = dot(rd, uSunDir);
  vec3 sunT = sunTransmittance();
  // forward scattering by the haze and thin cloud: a wide aureole plus the disc itself
  float aurel = 0.012 * pow(saturate(mu), 40.0) + 0.070 * pow(saturate(mu), 400.0) + 0.40 * pow(saturate(mu), 4000.0);
  float thin = cl.a * 0.6 + 0.4 * smoothstep(0.15, 0.9, cl.a);
  col += uSunE * sunT * uSunVis * thin * (0.45 * smoothstep(0.99986, 0.99995, mu) + aurel);
  // the sky pass is rendered at lower resolution than the scene: a small 4-tap blur hides the
  // blocky edges of the cloud against the bright sky
  o = vec4(col, cl.a);
}`;
