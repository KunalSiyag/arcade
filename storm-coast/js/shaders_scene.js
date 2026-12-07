// Main scene pass: geometry (heightfield headland, SDF lighthouse, FFT ocean), materials,
// spray, light shafts, aerial perspective. One full-screen pass.
'use strict';

const GLSL_SCENE = GLSL_SKY_COMMON + `
in vec2 vUv; out vec4 o;
uniform sampler2D uCloudMap;
uniform vec2 uCloudOrigin; uniform float uCloudSize;
uniform vec3 uCamRight, uCamUp, uCamFwd; uniform vec2 uTan;
uniform sampler2D uSkyTex;         // half-res sky: rgb radiance, a = cloud transmittance
uniform sampler2D uEnvTex;         // hemisphere environment, mips = blur
uniform sampler2D uHeightTex;      // terrain height (R16F)
uniform sampler2D uRockTex;        // rock detail: height, slopes, tone
uniform sampler2D uFoamTex;        // foam: bubbles, streaks, blotches, fbm
uniform sampler2D uOA, uOB, uLag;  // ocean cascade 0 (h, dx, dz, J | sx, sz, jxx, jzz)
uniform sampler2D uO2A, uO2B;      // ocean cascade 1
uniform sampler2D uDistA, uDistB;   // distance to terrain above each threshold, four bands per texture
uniform vec4 uBandTA, uBandTB;      // the height thresholds of those bands
uniform vec4 uTerrRect;            // ox, oz, 1/sx, 1/sz
uniform vec2 uTerrTexel;           // world size of one height texel (x, z)
uniform vec2 uBand[9];            // exclusive slope-variance bands: (variance, centre wavenumber)
uniform vec2 uWind;                // unit wind direction (x,z)
uniform vec3 uWaveA, uWaveB;       // swell phase = dot(uWaveA.xy, x) + uWaveA.z
uniform float uPixAngle;
uniform float uLHBaseY;
uniform vec3 uLHPos, uLHBeam; uniform float uLHInt;
uniform float uSwellAmp;
uniform int uDebug;

// ---------------------------------------------------------------- environment lookup
vec2 envUV(vec3 d){
  float az = atan(d.z, d.x) / (2.0 * PI) + 0.5;
  return vec2(az, sqrt(max(d.y, 0.0)));
}
vec3 envSample(vec3 d, float lod){
  vec2 uv = envUV(d);
  float l0 = floor(lod), f = lod - l0;
  vec2 sz = vec2(256.0, 128.0) / exp2(l0);
  vec2 fuv = uv * sz - 0.5;
  vec2 base = (floor(fuv) + 0.5) / sz;
  vec2 fr = fract(fuv);
  vec3 a = mix(mix(textureLod(uEnvTex, base, l0).rgb, textureLod(uEnvTex, base + vec2(1.0 / sz.x, 0.0), l0).rgb, fr.x),
               mix(textureLod(uEnvTex, base + vec2(0.0, 1.0 / sz.y), l0).rgb, textureLod(uEnvTex, base + vec2(1.0 / sz.x, 1.0 / sz.y), l0).rgb, fr.x), fr.y);
  float l1 = l0 + 1.0;
  vec2 sz1 = sz * 0.5;
  vec2 fuv1 = uv * sz1 - 0.5;
  vec2 base1 = (floor(fuv1) + 0.5) / sz1;
  vec2 fr1 = fract(fuv1);
  vec3 b = mix(mix(textureLod(uEnvTex, base1, l1).rgb, textureLod(uEnvTex, base1 + vec2(1.0 / sz1.x, 0.0), l1).rgb, fr1.x),
               mix(textureLod(uEnvTex, base1 + vec2(0.0, 1.0 / sz1.y), l1).rgb, textureLod(uEnvTex, base1 + vec2(1.0 / sz1.x, 1.0 / sz1.y), l1).rgb, fr1.x), fr1.y);
  return mix(a, b, f);
}

// ---------------------------------------------------------------- terrain
float terrH(vec2 xz){ return texture(uHeightTex, (xz - uTerrRect.xy) * uTerrRect.zw).r; }
float terrHLod(vec2 xz, float lod){ return textureLod(uHeightTex, (xz - uTerrRect.xy) * uTerrRect.zw, lod).r; }
// Conservative horizontal distance to terrain above a height threshold (one texture per band).
// The fields are stored in texels; bilinear interpolation of a distance field is not itself an
// upper bound, so a margin of one and a half texels is added. The smaller texel size is used for
// the conversion, which under-estimates the distance and is therefore safe.
// the eight bands, packed: bands 0..3 in uDistA, bands 4..7 in uDistB (metres).
// Outside the terrain rectangle the fields would clamp to their border value, which is near
// zero where the headland crosses the border; there is no terrain out there, so the distance is
// reported as very large instead.
void terrDist8(vec2 xz, out vec4 a, out vec4 b){
  vec2 uv = (xz - uTerrRect.xy) * uTerrRect.zw;
  float m = max(uTerrTexel.x, uTerrTexel.y) * 1.5;
  vec2 inside = step(vec2(0.0), uv) * step(uv, vec2(1.0));
  float out_ = (1.0 - inside.x * inside.y) * 4000.0;
  a = textureLod(uDistA, uv, 0.0) + m + out_;
  b = textureLod(uDistB, uv, 0.0) + m + out_;
}
// distance to the nearest ground above sea level: used to place the spray at the shoreline
float terrDist8b(vec2 xz){ vec4 a, b; terrDist8(xz, a, b); return a.y; }
vec3 terrN(vec2 xz, float e){
  float hx = terrH(xz + vec2(e, 0.0)) - terrH(xz - vec2(e, 0.0));
  float hz = terrH(xz + vec2(0.0, e)) - terrH(xz - vec2(0.0, e));
  return normalize(vec3(-hx, 2.0 * e, -hz));
}

// ---------------------------------------------------------------- lighthouse SDF
float sdCyl(vec3 p, float r, float h){ vec2 d = vec2(length(p.xz) - r, abs(p.y - h * 0.5) - h * 0.5); return min(max(d.x, d.y), 0.0) + length(max(d, 0.0)); }
float sdBox(vec3 p, vec3 b){ vec3 q = abs(p) - b; return length(max(q, 0.0)) + min(max(q.x, max(q.y, q.z)), 0.0); }
float sdLH(vec3 p){
  // tapered masonry tower with a slight batter, on a stepped plinth
  float r = mix(4.1, 2.75, pow(saturate(p.y / 22.0), 0.85));
  float d = sdCyl(p, r, 22.0) - 0.04;
  d = min(d, sdCyl(p, 5.2, 1.2));
  d = min(d, sdCyl(p - vec3(0, 1.2, 0), 4.6, 0.7));
  // corbelled gallery deck and railing
  float flare = mix(2.9, 3.9, saturate((p.y - 21.2) / 0.8));
  d = min(d, sdCyl(p - vec3(0, 21.2, 0), flare, 0.8));
  d = min(d, sdCyl(p - vec3(0, 22.0, 0), 3.95, 0.22));
  d = min(d, sdCyl(p - vec3(0, 22.6, 0), 3.9, 0.12));
  float rr = length(p.xz);
  float aa = atan(p.z, p.x);
  float shell = abs(rr - 3.85) - 0.05;                  // railing ring
  d = min(d, max(shell, abs(p.y - 22.75) - 0.05));
  float seg = PI * 2.0 / 20.0;
  float a2 = mod(aa + seg * 0.5, seg) - seg * 0.5;
  float rp = rr * abs(sin(a2));
  d = min(d, max(max(rp - 0.045, abs(rr - 3.85) - 0.06), abs(p.y - 22.4) - 0.4));
  // lantern room: glazed drum with a low wall
  d = min(d, sdCyl(p - vec3(0, 22.1, 0), 2.55, 1.0));
  d = min(d, sdCyl(p - vec3(0, 23.1, 0), 2.35, 2.3));
  // glazing bars (limited to the lantern shell)
  float bs = PI * 2.0 / 12.0;
  float b2 = mod(aa + bs * 0.5, bs) - bs * 0.5;
  d = min(d, max(max(rr * abs(sin(b2)) - 0.05, abs(rr - 2.38) - 0.07), abs(p.y - 23.9) - 1.25));
  // roof: ring, cone, ventilator ball and finial
  d = min(d, sdCyl(p - vec3(0, 25.4, 0), 2.75, 0.35));
  vec3 q = p - vec3(0, 25.6, 0);
  float cone = max(rr - 2.6 * (1.0 - saturate(q.y / 2.6)), -q.y);
  cone = max(cone, q.y - 2.6);
  d = min(d, cone - 0.03);
  d = min(d, length(p - vec3(0, 28.5, 0)) - 0.38);
  d = min(d, max(rr - 0.05, abs(p.y - 29.3) - 0.7));
  return d;
}
float mapLH(vec3 p){ return sdLH(p - vec3(uLHPos.x, uLHBaseY, uLHPos.z)); }

// ---------------------------------------------------------------- clouds -> sun
// The shadow map is read at a mip chosen from the distance travelled to the sample, which is
// the footprint of the point-spread of this integral: a low mip is a wider blur, so the shaft
// edges stay soft at every distance and the integral cannot alias.
float sunAt(vec3 p){
  vec2 q = p.xz - uSunDir.xz * (p.y / uSunDir.y);
  vec2 uv = (q - uCloudOrigin) / uCloudSize;
  float dist = length(p - uCamPos);
  float lod = clamp(log2(max(dist * 0.02, 1.0)), 1.0, 5.0);
  return exp(-textureLod(uCloudMap, uv, lod).b);
}

// ---------------------------------------------------------------- ocean
const float L0 = 320.0, L1 = 46.0;
vec3 oceanA0(vec2 x){ return texture(uOA, x / L0).rgb; }       // h, dx, dz
vec3 oceanA1(vec2 x){ return texture(uO2A, x / L1).rgb; }
vec4 oceanB0(vec2 x){ return texture(uOB, x / L0); }          // sx, sz, jxx, jzz
vec4 oceanB1(vec2 x){ return texture(uO2B, x / L1); }
float oceanH(vec2 x){
  // the large cascade is sampled with the bilinear filter: that already averages the shortest waves
  return texture(uOA, x / L0).r + texture(uO2A, x / L1).r;
}
// inverted displacement: the surface point above (x) - two fixed-point iterations
vec2 oceanInv(vec2 x){
  vec2 d = textureLod(uOA, x / L0, 0.0).gb + textureLod(uO2A, x / L1, 0.0).gb;
  vec2 q = x - d;
  d = textureLod(uOA, q / L0, 0.0).gb + textureLod(uO2A, q / L1, 0.0).gb;
  q = x - d;
  return q;
}
vec2 oceanSlope(vec2 x){
  return texture(uOB, x / L0).rg + texture(uO2B, x / L1).rg;
}
float swellPhase(vec2 x){ return dot(uWaveA.xy, x) + uWaveA.z; }

// walk the ray down to the water surface
float waterMarch(vec3 ro, vec3 rd, float tmax, out float tHit){
  tHit = -1.0;
  if (rd.y > -0.0006) return -1.0;
  float t = (ro.y - 6.5) / (-rd.y);
  if (t > tmax) return -1.0;
  t = max(t, 0.0);
  float tprev = t;
  // the step grows with distance, because a pixel there covers more of the surface than the
  // wave height does: at 500 m the pixel is 0.6 m wide but the ray is only 3 m below the crest
  float stp = 0.55 + t * 0.012;
  for (int i = 0; i < 150; i++) {
    vec3 p = ro + rd * t;
    float dh = p.y - oceanH(p.xz);
    if (dh < 0.0) {
      float a = tprev, b = t;
      for (int k = 0; k < 6; k++) {
        float m = 0.5 * (a + b);
        vec3 pm = ro + rd * m;
        if (pm.y - oceanH(pm.xz) < 0.0) b = m; else a = m;
      }
      tHit = 0.5 * (a + b);
      return 1.0;
    }
    tprev = t;
    // The step is bounded by the height above the surface, and by the footprint of the pixel:
    // at a distance the ray is close to the surface for a long stretch, and a constant minimum
    // step there ran out of iterations before reaching the surface, which left the whole band
    // of water at the foot of the cliff at one constant depth (a flat slab).
    float stp2 = max(stp, 0.02 * t);
    t += max(min(stp2, dh * 0.5), 0.02 * t + 0.02) + t * 0.03;
    if (t > tmax) break;
  }
  // the march ran out of steps while still above the surface, which happens for rays that graze
  // a crest. The surface is then taken where the ray meets the mean level rather than at the
  // last step: taking the last step left horizontal bands of constant depth in the far water.
  tHit = min((ro.y - 0.0) / (-rd.y), tmax);
  return 1.0;
}

// ---------------------------------------------------------------- lighthouse beam
vec3 lighthouseBeam(vec3 ro, vec3 rd, float tmax){
  if (uLHInt <= 0.001) return vec3(0.0);
  vec3 w0 = ro - uLHPos;
  float b = dot(rd, uLHBeam), d = dot(rd, w0), e = dot(uLHBeam, w0);
  float den = 1.0 - b * b;
  float par = smoothstep(0.03, 0.16, den);
  if (par <= 0.0) return vec3(0.0);
  float tc = (b * e - d) / max(den, 1e-3);
  float sc = (e - b * d) / max(den, 1e-3);
  if (tc < 0.0 || sc < 0.0 || sc > 7000.0) return vec3(0.0);
  vec3 pv = ro + rd * tc, pb = uLHPos + uLHBeam * sc;
  float r = length(pv - pb);
  // the beam spreads with distance; its edges are soft because the haze is not uniform
  float wid = 0.9 + sc * 0.030;
  float core = exp(-r * r / (wid * wid));
  float halo = 0.030 / (1.0 + r * r / (wid * wid * 3.0));
  // inverse-square falloff from the lamp, and it thins out as the haze thins with height
  float fall = 1.0 / (1.0 + sc * 0.0075);
  float lim = 1.0 - smoothstep(0.7, 1.0, tc / max(tmax, 1.0));
  return vec3(1.0, 0.93, 0.78) * uLHInt * (core * 0.10 + halo * 0.03) * fall * lim * par;
}
vec3 lighthouseGlow(vec3 ro, vec3 rd){
  vec3 w = uLHPos - ro; float t = dot(w, rd);
  if (t < 0.0) return vec3(0.0);
  float r = length(ro + rd * t - uLHPos);
  float facing = saturate(dot(-uLHBeam, rd));
  float s = 0.25 + 0.75 * pow(facing, 5.0);
  return vec3(1.0, 0.92, 0.75) * uLHInt * s * (0.8 * exp(-r * r / 0.8) + 0.45 * exp(-r * r / 22.0) + 0.010 / (1.0 + r * r * 0.02));
}

// ---------------------------------------------------------------- main
void main(){
  vec2 ndc = vUv * 2.0 - 1.0;
  vec3 ro = uCamPos;
  vec3 rd = normalize(uCamFwd + uCamRight * ndc.x * uTan.x + uCamUp * ndc.y * uTan.y);
  // the sky pass is lower resolution than the scene: a 4-tap tent filter removes its blocky edges
  vec2 sk = 1.0 / vec2(textureSize(uSkyTex, 0));
  vec4 skyS = 0.25 * (texture(uSkyTex, vUv + sk * vec2(-0.75, -0.75)) + texture(uSkyTex, vUv + sk * vec2(0.75, -0.75))
                    + texture(uSkyTex, vUv + sk * vec2(-0.75, 0.75)) + texture(uSkyTex, vUv + sk * vec2(0.75, 0.75)));
  float jit = ign(gl_FragCoord.xy);
  vec3 sdn = uSunDir;
  vec3 sunE = uSunE * sunTransmittance() * uSunVis;
  float deckT = deckTransmit();
  vec3 skyAmbRaw = skyScatter(vec3(0.0, 1.0, 0.0)) * 1.15 + skyScatter(normalize(vec3(rd.x, 0.08, rd.z))) * 0.55
             + vec3(0.020, 0.030, 0.045) * 0.35;
  vec3 skyAmb = skyAmbRaw * deckT;

  // ---------------- terrain (heightfield ray march, accelerated by distance fields)
  // The old fixed-step march ran out of steps wherever the plateau was seen edge-on, and the
  // silhouette there broke into floating fragments that changed from frame to frame. The ray is
  // now advanced by a conservative bound from the distance fields, and the crossing is resolved
  // by bisection, so the edge of the top is hit exactly and the result does not depend on where
  // the steps happen to land.
  float tT = -1.0;
  {
    float t = 0.0, tprev = 0.0;
    float rdxz = max(length(rd.xz), 1e-4);
    for (int i = 0; i < 150; i++) {
      vec3 p = ro + rd * t;
      if (p.y > 110.0 && rd.y > 0.0) break;
      // below the deepest trough the water march has already found the surface, so the seabed
      // (which is part of this heightfield) can never be the visible surface
      if (p.y < -6.0 && rd.y <= 0.0) break;
      float h = terrH(p.xz);
      if (p.y < h) {
        float a = tprev, b = t;
        for (int k = 0; k < 9; k++) {
          float m = 0.5 * (a + b);
          vec3 pm = ro + rd * m;
          if (pm.y < terrH(pm.xz)) b = m; else a = m;
        }
        tT = 0.5 * (a + b);
        break;
      }
      // Empty space is skipped with the distance fields: d_k is the horizontal distance to the
      // nearest terrain above the threshold T_k.
      //  - a rising ray can only ever hit terrain above its own height, so the tightest bound is
      //    the field of the highest threshold that is still below it;
      //  - a falling ray at height y can only hit terrain above y, so the bound is the field of
      //    the highest threshold below y; it must not be advanced past the height at which that
      //    threshold stops being valid, so the step is capped by the ray's own descent.
      // A grazing ray over the plateau top is therefore followed in texel-sized steps and its
      // crossing is resolved by bisection, instead of being abandoned mid-air the way a
      // fixed-step march does.
      vec4 dA, dB;
      terrDist8(p.xz, dA, dB);
      float irxz = 1.0 / rdxz;
      float adv;
      {
        // the highest band that is still below the ray, and the distance to the height at which
        // the next band up takes over
        float T = uBandTA.x, d = dA.x, gap = uBandTA.y - uBandTA.x;
        if (p.y > uBandTA.y) { T = uBandTA.y; d = dA.y; gap = uBandTA.z - uBandTA.y; }
        if (p.y > uBandTA.z) { T = uBandTA.z; d = dA.z; gap = uBandTA.w - uBandTA.z; }
        if (p.y > uBandTA.w) { T = uBandTA.w; d = dA.w; gap = uBandTB.x - uBandTA.w; }
        if (p.y > uBandTB.x) { T = uBandTB.x; d = dB.x; gap = uBandTB.y - uBandTB.x; }
        if (p.y > uBandTB.y) { T = uBandTB.y; d = dB.y; gap = uBandTB.z - uBandTB.y; }
        if (p.y > uBandTB.z) { T = uBandTB.z; d = dB.z; gap = uBandTB.w - uBandTB.z; }
        if (p.y > uBandTB.w) { T = uBandTB.w; d = dB.w; gap = 1e3; }
        adv = d;
        if (rd.y < 0.0) adv = min(adv, (p.y - T) / max(-rd.y, 1e-5));
        else adv = min(adv, gap / max(rd.y, 1e-5));
      }
      adv = max(adv * irxz, max(uTerrTexel.x, uTerrTexel.y) * irxz);
      tprev = t;
      t += adv;
      if (t > 3600.0) break;
    }
  }
  // ---------------- lighthouse
  float tL = -1.0;
  {
    vec3 c = vec3(uLHPos.x, uLHBaseY + 15.0, uLHPos.z);
    vec3 oc = ro - c;
    float bq = dot(oc, rd), cq = dot(oc, oc) - 20.0 * 20.0;
    float disc = bq * bq - cq;
    if (disc > 0.0) {
      float sq = sqrt(disc);
      float t0 = max(-bq - sq, 0.0), t1 = -bq + sq;
      if (t1 > 0.0) {
        float t = t0;
        for (int i = 0; i < 72; i++) {
          float d = mapLH(ro + rd * t);
          if (d < 0.012) { tL = t; break; }
          t += d * 0.85;
          if (t > t1) break;
        }
      }
    }
  }
  // ---------------- water
  // The seabed is part of the same heightfield as the headland, so the terrain march can report
  // a hit that is below the water surface. Such a hit is never visible, and drawing it produced
  // a curtain of rock under the waterline where the swell trough dipped below the foot of the
  // cliff. The test is a fixed level rather than the local water height: the local height is
  // itself a displaced sample, and using it discarded the real cliff foot wherever a crest
  // happened to be in front of it, which left a band of water showing through the rock.
  if (tT > 0.0 && (ro.y + rd.y * tT) < -0.5) tT = -1.0;
  float wHit = -1.0, tW = -1.0;
  // The water march must not be clamped to the terrain hit distance. It starts at the top of the
  // swell, which for a near-horizontal ray is hundreds of metres out, and clamping it to the
  // rock made the march stop above the surface; the fallback then put the whole band of water at
  // the foot of the cliff at one depth, which rendered as a flat slab drawn over the rock.
  // It is not clamped *to* the terrain hit either: that made the fallback land exactly on the
  // rock (tW == tT), so the water won the depth test and painted a flat slab over the cliff foot.
  // A margin past the rock is enough: any water found beyond the rock is hidden behind it, and
  // the fallback then lands behind the rock too, so the march does not run to the horizon.
  float tmaxW = 12000.0;
  if (tL > 0.0) tmaxW = min(tmaxW, tL + 40.0);
  if (tT > 0.0) tmaxW = min(tmaxW, tT + 40.0);
  if (rd.y < 0.0) wHit = waterMarch(ro, rd, tmaxW, tW);

  vec3 col; float tScene = 1e9; int mat = 0;
  if (tL > 0.0 && (tT < 0.0 || tL < tT) && (wHit < 0.0 || tL < tW)) { mat = 2; tScene = tL; }
  else if (wHit > 0.0 && (tT < 0.0 || tW <= tT)) { mat = 3; tScene = tW; }
  else if (tT > 0.0) { mat = 1; tScene = tT; }

  vec3 n = vec3(0.0, 1.0, 0.0); float foamDbg = 0.0; float sigDbg = 0.0;

  if (mat == 0) {
    col = skyS.rgb;
  } else if (mat == 1 || mat == 2) {
    vec3 p = ro + rd * tScene;
    vec3 alb; float rough; float wet;
    if (mat == 1) {
      // ---- rock: bedding, joints, facets
      float dist = tScene;
      vec2 xz = p.xz;
      // The normal is filtered with distance: at 400 m a pixel covers about 0.5 m, and the
      // finest rock detail is finer than that. The fine scales are faded out as they stop being
      // resolvable and their lost slope variance is added to the roughness instead, so a distant
      // wet face is a soft sheen rather than a field of single-pixel sparkles.
      float foot = dist * uPixAngle;
      float f2 = saturate(1.0 - foot * 2.2), f3 = saturate(1.0 - foot * 6.0), f4 = saturate(1.0 - foot * 18.0);
      vec3 n0 = terrN(xz, 0.55 + dist * 0.0025);
      vec3 n1 = terrN(xz, 1.6 + dist * 0.006);
      n = normalize(mix(n0, n1, 0.45));
      float steep = 1.0 - n.y;
      // detail textures: bedded and jointed rock, in a surface frame that follows the cliff face
      // (the horizontal run of the face is used as the texture's u, so there is no stretching)
      vec2 fwd = normalize(vec2(n.x, n.z) + 1e-5);
      vec2 run = vec2(p.x, p.z) + fwd * p.y * 0.35;
      vec4 r1 = texture(uRockTex, vec2(run.x + run.y * 0.7, p.y * 1.5) * 0.0085);
      vec4 r2 = texture(uRockTex, vec2(run.x * 0.8 - run.y * 0.6, p.y * 1.4) * 0.031 + 0.31);
      vec4 r3 = texture(uRockTex, vec2(run.x + run.y * 0.5, p.y * 1.2) * 0.113 + 0.67);
      vec4 r4 = texture(uRockTex, vec2(run.x - run.y * 0.7, p.y * 1.1) * 0.41);
      float det = saturate(1.0 - dist / 700.0);
      vec2 dn = (r1.gb - 0.5) * 1.0 + (r2.gb - 0.5) * 1.2 * f2 + (r3.gb - 0.5) * 1.0 * f2 * f3 + (r4.gb - 0.5) * 0.55 * f2 * f3 * f4;
      n = normalize(n + vec3(dn.x, 0.3 * dn.y, dn.y) * (0.5 + 0.7 * steep));
      float lost = 1.0 - f2 * f3 * f4;
      // bedding ledges: step the height slightly
      float hgt = r1.r * 0.5 + r2.r * 0.3 + r3.r * 0.2;
      // colour: dark basaltic grey with warmer weathered faces and paler lichen
      float tone = r1.a * 0.6 + r2.a * 0.4;
      alb = mix(vec3(0.045, 0.043, 0.042), vec3(0.130, 0.118, 0.104), smoothstep(0.25, 0.75, tone));
      alb = mix(alb, vec3(0.17, 0.155, 0.13), 0.30 * smoothstep(0.55, 0.85, hgt) * det);
      alb *= 0.70 + 0.55 * hgt;
      // dark joints
      float joint = smoothstep(0.42, 0.30, r2.r) * smoothstep(0.35, 0.55, r3.a);
      alb *= 1.0 - 0.45 * joint * det;
      // pale lichen / guano streaks below the ledges
      float guano = smoothstep(0.62, 0.82, r1.a) * smoothstep(0.2, 0.6, r3.r) * steep * det;
      alb = mix(alb, vec3(0.30, 0.29, 0.26), 0.22 * guano);
      // sea thrift / grass on the flat tops, away from the spray
      float flat_ = smoothstep(0.80, 0.96, n.y);
      float grass = flat_ * smoothstep(15.0, 26.0, p.y) * smoothstep(0.30, 0.55, r2.a + 0.35 * r1.a);
      vec3 gcol = mix(vec3(0.055, 0.075, 0.030), vec3(0.115, 0.110, 0.048), r3.r);
      alb = mix(alb, gcol, grass * 0.85);
      // barnacle / algae band at the waterline
      float band = smoothstep(6.5, 0.8, p.y) * (0.45 + 0.55 * r2.a);
      alb = mix(alb, vec3(0.030, 0.040, 0.032), 0.6 * band);
      // wetness: the splash zone, highest on the windward side
      float reach = 17.0 + 10.0 * texture(uRockTex, xz * 0.011).a + 6.0 * r2.r;
      float windward = 0.5 + 0.5 * dot(uWind, normalize(vec2(n.x, n.z) + 1e-4));
      wet = smoothstep(reach * (0.5 + 0.8 * windward), 0.5, p.y);
      wet = max(wet, 0.55 * smoothstep(reach * 0.9, reach * 0.4, p.y) * smoothstep(0.35, 0.6, r1.a));
      rough = mix(0.93, 0.14 + 0.30 * lost, wet * wet);
    } else {
      // ---- lighthouse: limewashed masonry, weathering, a red daymark band
      vec3 q = p - vec3(uLHPos.x, uLHBaseY, uLHPos.z);
      vec2 e = vec2(0.02, 0.0);
      n = normalize(vec3(mapLH(q + e.xyy) - mapLH(q - e.xyy), mapLH(q + e.yxy) - mapLH(q - e.yxy), mapLH(q + e.yyx) - mapLH(q - e.yyx)));
      float rr = length(q.xz);
      float ang = atan(q.z, q.x);
      float circ = ang * 3.4;
      // ashlar courses, with staggered joints
      float cy = q.y / 0.62;
      float course = smoothstep(0.0, 0.07, abs(fract(cy) - 0.5) - 0.44);
      float bi = floor(cy);
      float cx = circ / 1.15 + 0.5 * mod(bi, 2.0);
      float joint = smoothstep(0.0, 0.045, abs(fract(cx) - 0.5) - 0.46);
      float mortar = max(course, joint) * step(q.y, 22.0);
      float blk = hash12(vec2(floor(cx), bi));
      vec4 w1 = texture(uRockTex, vec2(circ * 0.021, q.y * 0.045));
      vec4 w2 = texture(uRockTex, vec2(circ * 0.11, q.y * 0.21) + 0.4);
      float weather = w1.a * 0.65 + w2.r * 0.35;
      // streaking down from the gallery and the plinth
      float streak = texture(uRockTex, vec2(circ * 0.16, q.y * 0.012)).a;
      alb = mix(vec3(0.52, 0.51, 0.48), vec3(0.70, 0.69, 0.65), blk * 0.5 + w2.r * 0.5);
      alb = mix(alb, vec3(0.27, 0.28, 0.27), 0.55 * smoothstep(0.42, 0.80, weather));
      alb = mix(alb, vec3(0.20, 0.21, 0.20), 0.45 * smoothstep(0.50, 0.85, streak) * smoothstep(22.0, 6.0, q.y));
      alb *= 1.0 - 0.42 * mortar;
      // red daymark band, chipped
      float red = smoothstep(0.0, 0.12, q.y - 12.4) * smoothstep(0.0, 0.12, 16.6 - q.y);
      red *= 1.0 - 0.5 * smoothstep(0.62, 0.85, w1.a);
      alb = mix(alb, vec3(0.33, 0.060, 0.045) * (0.75 + 0.5 * blk), red);
      // dark ironwork: gallery, lantern wall, roof
      float iron = smoothstep(21.1, 21.3, q.y) * smoothstep(23.15, 22.95, q.y);
      alb = mix(alb, vec3(0.030, 0.032, 0.035), iron);
      float lantern = smoothstep(23.0, 23.15, q.y) * smoothstep(25.45, 25.3, q.y);
      float bars = smoothstep(0.30, 0.42, abs(fract(ang * 12.0 / (2.0 * PI)) - 0.5) * 2.0);
      alb = mix(alb, mix(vec3(0.015, 0.02, 0.025), vec3(0.045, 0.047, 0.05), bars), lantern);
      alb = mix(alb, vec3(0.055, 0.065, 0.07), smoothstep(25.3, 25.55, q.y));
      // gallery deck edge / plinth
      alb = mix(alb, vec3(0.16, 0.16, 0.155), smoothstep(1.7, 1.5, q.y));
      wet = 0.5 * smoothstep(0.45, 0.8, weather) * 0.7 + 0.35 * smoothstep(9.0, 1.0, q.y);
      rough = mix(0.88, 0.30, wet);
      // lamp in the lantern
      alb += vec3(1.0, 0.9, 0.7) * uLHInt * 2.2 * lantern * (1.0 - bars);
    }
    wet = saturate(wet);
    alb *= mix(1.0, 0.42, wet);                        // wet rock is darker
    float ndl = max(dot(n, sdn), 0.0);
    float sv = sunAt(p) * uSunVis;
    if (mat == 1) {
      float sh = 1.0;
      for (int i = 1; i <= 5; i++) {
        float s = float(i) * 4.5;
        vec3 ps = p + sdn * s + vec3(0, 0.5, 0);
        sh = min(sh, saturate((ps.y - terrH(ps.xz)) / (s * 0.30) + 0.30));
      }
      sv *= sh;
    }
    vec3 v = -rd;
    vec3 diff = alb * (sunE * ndl * sv + skyAmb * (0.62 + 0.50 * n.y));
    vec3 r = reflect(rd, n);
    r.y = abs(r.y) + 0.02; r = normalize(r);
    // A rough surface has a mean Fresnel that is much lower than the mirror value at grazing
    // angles (Bruneton): using the mirror formula on a rough, wet face produced single-pixel
    // fireflies along every silhouette. The exponent is damped by the roughness, exactly as the
    // water does.
    float nv = max(dot(n, v), 0.0);
    float s2 = rough * rough * 2.0;
    float fw = pow(1.0 - nv, 5.0 * exp(-2.69 * s2)) / (1.0 + 22.7 * pow(s2, 1.5));
    float fr = fw * 0.96 + 0.04;
    fr *= mix(0.12, 1.0, wet) * (1.0 - rough * 0.75);
    vec3 spec = envSample(r, 1.5 + rough * 6.5) * fr;
    vec3 hv = normalize(v + sdn);
    float nh = max(dot(n, hv), 0.0);
    float a2 = rough * rough * rough * rough + 1e-4;
    float D = a2 / (PI * pow(nh * nh * (a2 - 1.0) + 1.0, 2.0));
    spec += sunE * sv * ndl * fr * min(D, 80.0) * 0.22;
    col = diff + spec;
    // lamp spill on the tower top
    col += alb * vec3(1.0, 0.9, 0.7) * uLHInt * 0.6 * smoothstep(12.0, 26.0, p.y - uLHBaseY) * (mat == 2 ? 1.0 : 0.15);
  } else {
    // ================= water =================
    vec3 p = ro + rd * tW;
    float dist = tW;
    vec2 x0 = p.xz;
    // inverted displacement: the material point that ends up under this pixel
    vec2 x = oceanInv(x0);
    float cosv = max(-rd.y, 0.015);
    // pixel footprint along the view direction. The ray is nearly horizontal at the foot of a
    // distant cliff, so the un-clamped footprint is tens of metres and everything is filtered
    // away: the water there became a flat grey slab mirroring a blurred sky. A sea surface is
    // never resolved coarser than its own wave field, so the footprint is clamped to a few
    // metres, which keeps the swell visible at that distance.
    float fp = min(dist * uPixAngle / cosv, 4.0);
    float fpt = dist * uPixAngle;                          // footprint across the view
    // the footprint is very anisotropic at a grazing angle, so the detail textures use the
    // geometric mean of its two axes: the full length over-blurs them into a flat gradient, the
    // width alone lets them alias
    float fpm = sqrt(fp * fpt);
    // The ocean textures are sampled with an explicit mip level. The material coordinate comes
    // out of a fixed-point inversion, so its screen-space derivatives are not the derivative of
    // a smooth map and automatic mip selection picks a level from noise; that is what turned the
    // water at the foot of the distant cliff into vertical streaks. The level is the one that
    // matches the pixel footprint, which is also what the roughness model below assumes.
    float lod0 = log2(max(fp / (L0 / 128.0), 1.0));
    float lod1 = log2(max(fp / (L1 / 256.0), 1.0));
    vec3 A0 = textureLod(uOA, x / L0, lod0).rgb;
    vec3 A1 = textureLod(uO2A, x / L1, lod1).rgb;
    vec4 B0 = textureLod(uOB, x / L0, lod0);
    vec4 B1 = textureLod(uO2B, x / L1, lod1);
    float h = A0.r + A1.r;
    // ---- which wave scales can this pixel resolve? (prevents shimmering)
    // kk = the smallest wavenumber that is averaged out over this pixel's footprint; each band of
    // the spectrum contributes its slope variance once kk passes the band's wavenumber
    float kk = 2.0 * PI / max(fp * 2.2, 0.02);
    float var = 0.0;
    for (int b = 0; b < 9; b++) var += uBand[b].x * smoothstep(uBand[b].y * 0.6, uBand[b].y * 1.6, kk);
    var *= 0.55;
    // The band variance is the total slope variance of everything the pixel cannot resolve, and
    // it must not be counted twice with the ripple octaves below (which are faded by the same
    // footprint). It is also capped: beyond the footprint of a few metres the sea is a rough
    // surface, not a perfect diffuser, and an uncapped variance turned the water at the foot of
    // the cliff into a flat grey slab that mirrored a blurred sky.
    var = min(var, 0.030);
    // The swell itself is unresolved at this distance, and a surface whose waves the pixel
    // cannot see must still not behave like a mirror: its slope variance is the band variance
    // of the swell, which the reflection and the Fresnel both need.
    var += 0.012 * smoothstep(0.4, 3.0, fpt);
    // ---- slope: the resolved part, plus three octaves of wind ripples the tiles cannot hold
    vec2 sl = B0.rg + B1.rg;
    {
      vec2 w = uWind * uT;
      vec2 q1 = x * 0.37 - w * 0.55;
      vec2 q2 = vec2(x.x * 0.8 - x.y * 0.6, x.x * 0.6 + x.y * 0.8) * 1.15 - w * 0.95 + 3.1;
      vec2 q3 = vec2(x.x * 0.6 + x.y * 0.8, -x.x * 0.8 + x.y * 0.6) * 3.4 - w * 1.6 + 7.7;
      // The ripple octaves are point-sampled in the surface plane, but a pixel there is a long
      // thin sliver along the view direction. Anything the pixel cannot resolve is faded out
      // here (and added to the roughness below), or the water at the foot of a distant cliff
      // turns into vertical streaks.
      float f1 = saturate(1.0 - fp * 1.6), f2 = saturate(1.0 - fp * 5.0), f3 = saturate(1.0 - fp * 14.0);
      f1 *= saturate(1.0 - fpt * 0.9); f2 *= saturate(1.0 - fpt * 2.6); f3 *= saturate(1.0 - fpt * 7.0);
      // the slope stored in the texture is per texel; rescale it to a real slope
      float lr = log2(max(fpm * 512.0, 1.0));
      vec2 r1 = (textureLod(uRockTex, q1, lr - 1.4).gb - 0.5) * 0.42 * f1;
      vec2 r2 = (textureLod(uRockTex, q2, lr + 0.2).gb - 0.5) * 0.50 * f2;
      vec2 r3 = (textureLod(uRockTex, q3, lr + 1.8).gb - 0.5) * 0.55 * f3;
      sl += r1 + r2 + r3;
      var += (1.0 - f1 * f1) * 0.0030 + (1.0 - f2 * f2) * 0.0024 + (1.0 - f3 * f3) * 0.0020;
    }
    // beyond the tile the texture filter averages the slope away; the lost energy is added back as
    // roughness below, so distant water is bright and smooth instead of dark and noisy
    vec3 n = normalize(vec3(-sl.x, 1.0, -sl.y));
    float sig2 = var * 0.5 + 0.0004;
    vec3 v = -rd;
    // the view vector is clamped so that the grazing-angle Fresnel cannot blow up on a single
    // back-facing ripple: a real sea surface's mean Fresnel is bounded by its slope distribution
    float nv = max(dot(n, v), 0.10);
    // ---- Fresnel with unresolved roughness (Bruneton's mean Fresnel)
    float fa = 0.02;
    float s2 = sig2 * 2.0;
    float af = max(1.0 - nv, 0.0);
    float fw = pow(af, 5.0 * exp(-2.69 * s2)) / (1.0 + 22.7 * pow(s2, 1.5));
    float fres = fw * (1.0 - fa) + fa;
    float fv = sqrt(s2);
    // ---- reflection
    // The reflected direction is lifted by the unresolved slope: on a rough sea a grazing ray
    // does not mirror the horizon, it sees the average of a cone of directions around the
    // mirror direction, and that cone is centred above the horizon. Without this lift, water
    // whose waves the pixel cannot resolve mirrored the bright band of sky at the horizon, and
    // the sea at the foot of the cliff became a flat, blown-out slab.
    vec3 r = reflect(rd, n);
    r.y = abs(r.y) + 0.06 + 0.6 * fv + 0.22 * saturate(fpt * 0.5);
    r = normalize(r);
    float lod = 1.6 + saturate(sqrt(sig2) * 5.0) * 2.4;
    vec3 refl = envSample(r, lod);
    float sv = sunAt(p) * uSunVis;
    // sun glitter: a GGX lobe whose width comes from the unresolved slope variance
    vec3 hv = normalize(v + sdn);
    float nh = max(dot(n, hv), 0.0);
    float a2 = sig2 * 2.0 + 0.0012;
    float D = a2 / (PI * pow(nh * nh * (a2 - 1.0) + 1.0, 2.0));
    float ndl = max(dot(n, sdn), 0.0);
    vec3 glit = sunE * sv * min(D, 40.0) * ndl * fres * 0.050;
    // ---- body colour: deep water + subsurface scattering through the thin crests
    float crest = saturate((h - 0.3) / 2.8);
    float back = pow(saturate(dot(v, -sdn) * 0.5 + 0.5), 2.0);
    vec3 sunL = sunE * sv;
    vec3 deep = vec3(0.0040, 0.0150, 0.0200);

    // ---- foam: whitecaps where the surface folds, left behind as dissolving streaks
    // sampled at three rotated, incommensurate scales so no tile edge can ever show
    vec2 fuvA = x * 0.019 + uWind * uT * 0.012;
    vec2 fuvB = vec2(x.x * 0.80 - x.y * 0.60, x.x * 0.60 + x.y * 0.80) * 0.057 + uWind * uT * 0.02 + 0.3;
    vec2 fuvC = vec2(x.x * 0.55 + x.y * 0.83, -x.x * 0.83 + x.y * 0.55) * 0.243 + uWind * uT * 0.05 + 0.7;
    float lodF = log2(max(fpm * 0.019 * 512.0, 1.0));
    vec4 fg = textureLod(uFoamTex, fuvA, lodF);
    vec4 fg2 = textureLod(uFoamTex, fuvB, lodF + 1.5);
    vec4 fg3 = textureLod(uFoamTex, fuvC, lodF + 3.6);
    float texF = fg.r * 0.50 + fg2.r * 0.32 + fg3.r * 0.18;
    // folding measure: Jacobian of the horizontal displacement, plus the lagged steepness
    float J = textureLod(uOA, x / L0, lod0).a + textureLod(uO2A, x / L1, lod1).a;
    vec2 lagS = textureLod(uLag, x / L0, lod0).rg;
    // a crest is breaking where the surface folds over itself, and on the high, steep crests
    float topC = smoothstep(1.1, 2.5, h);
    float steepC = smoothstep(0.22, 0.50, length(sl));
    float brk = max(smoothstep(0.52, 0.18, J), topC * steepC);
    // and it leaves foam behind for a while, where the wave was steep a moment ago
    float trail = 0.52 * smoothstep(0.20, 0.46, lagS.x) + 0.32 * smoothstep(0.18, 0.44, lagS.y);
    float streak = fg.g * 0.6 + fg2.g * 0.4;
    float bub = smoothstep(0.34, 0.72, texF);
    foamDbg = brk * (0.30 + 0.70 * bub) + trail * bub * (0.30 + 1.0 * streak);
    foamDbg = saturate(foamDbg * (0.42 + 1.0 * fg2.b));
    // wind streaks on the wave faces
    float ws = smoothstep(0.60, 0.88, streak) * smoothstep(0.46, 0.74, fg3.b) * smoothstep(-1.2, 1.2, h) * 0.22;
    foamDbg = saturate(foamDbg + ws);
    // thin, glassy lace where the foam is dissolving
    float lace = smoothstep(0.55, 0.80, fg.r) * 0.35;
    float foam = saturate(foamDbg * (0.85 + 0.4 * lace));

    // only the thin, steep tops of the crests glow turquoise; the foam is subtracted so that a
    // breaking crest reads white instead of glowing
    float thin = crest * crest * crest * saturate(1.0 - 0.55 * n.y) * 1.6 * (1.0 - foam);
    vec3 scat = vec3(0.0100, 0.0900, 0.0750) * (0.10 + 1.5 * back * (0.3 + 0.7 * sv)) * (0.03 + thin);
    vec3 body = deep * (0.4 + 2.4 * skyAmb.g) + scat * (0.30 + 0.70 * (sunL.g + skyAmb.g * 2.2));
    col = mix(body, refl, fres) + glit;

    // foam is a rough, bright diffuse surface: it is lit by the whole sky, not just the deck
    // that happens to be overhead, so it stays the brightest thing on the water
    vec3 foamAlb = vec3(0.80, 0.84, 0.84) * (0.82 + 0.3 * fg3.r);
    vec3 foamCol = foamAlb * (sunL * (0.30 + 0.70 * ndl) * 0.30 + skyAmb * 1.25 + skyAmbRaw * 1.1);
    col = mix(col, foamCol, foam * 0.90);
    sigDbg = sqrt(sig2);
    if (uDebug == 14) col = refl * 4.0;
    if (uDebug == 15) col = glit * 4.0;
    if (uDebug == 16) col = body * 20.0;
    if (uDebug == 17) col = vec3(fres);
    if (uDebug == 20) col = vec3(texture(uOA, x / L0).a * 0.5 + 0.5);
    if (uDebug == 53) col = vec3(sqrt(sig2) * 4.0, foam, fp * 0.25);
    if (uDebug == 57) col = vec3(fract(tW * 0.002), fract(tW * 0.0002), tW > 300.0 ? 1.0 : 0.0);
    if (uDebug == 58) col = vec3(h * 0.2 + 0.5, dist * 0.001, 0.0);
    if (uDebug == 54) col = refl * 3.0;
    if (uDebug == 55) col = vec3(fres);
    if (uDebug == 56) col = vec3(fpt * 0.25, fp * 0.25, 0.0);
    if (uDebug == 24) col = foamCol * 20.0;
    if (uDebug == 25) col = skyAmb * 20.0;
    if (uDebug == 21) col = vec3(texture(uLag, x / L0).r * 2.0);
    if (uDebug == 22) col = vec3(texture(uOA, x / L0).r * 0.25 + 0.5);
    if (uDebug == 23) col = vec3(texture(uOA, x / L0).g * 2.0 + 0.5, texture(uOA, x / L0).b * 2.0 + 0.5, 0.5);
  }

  // ---------------- spray: torn from the crests, and bursting on the rocks
  {
    // The march used to stop at a fixed 420 m, which clipped the plume at the foot of the cliff
    // (the headland is 400-600 m away) into a hard-edged rectangle. It now runs to the surface
    // the ray actually hits, and the plume's own density is faded out with distance instead.
    float tEnd = min(tScene, 900.0);
    const int NS = 22;
    float dts = tEnd / float(NS);
    float acc = 0.0; vec3 accL = vec3(0.0);
    for (int i = 0; i < NS; i++) {
      float t = (float(i) + jit) * dts;
      vec3 p = ro + rd * t;
      float yfade = smoothstep(52.0, 34.0, p.y);
      if (yfade <= 0.0) continue;
      float dens = 0.0;
      // spindrift off the crests, drifting downwind and falling. It is a thin shell just above
      // the water, so with 22 samples over 900 m it is sampled coarsely; it is therefore faded
      // out with distance, where it can no longer be resolved and would only show as a slab.
      vec2 q = p.xz - uWind * (p.y * 0.55 + uT * 6.0);
      float hw = oceanH(q);
      float above = p.y - hw;
      {
        float J = texture(uOA, q / L0).a;
        float tex = texture(uFoamTex, q * 0.045 + vec2(0.0, p.y * 0.07)).a;
        float tex2 = texture(uFoamTex, q * 0.13 + vec2(p.y * 0.11, 0.0)).r;
        dens += smoothstep(0.50, 0.14, J) * tex * tex * (0.4 + 0.9 * tex2)
              * exp(-max(above, 0.0) / (0.9 + 2.6 * tex)) * smoothstep(-1.2, -0.2, above) * smoothstep(12.0, 7.0, above)
              * smoothstep(420.0, 150.0, t) * 0.030;
      }
      // Plumes where the swell hits the rock. The old plume was a density defined on the terrain
      // height (a thin sheet that follows the face), which projected to hard vertical stripes
      // along the silhouette of the cliff. This one is a genuine volume hanging off the
      // shoreline: its horizontal falloff comes from the (blurred) distance field and its
      // vertical falloff from the height of the sample itself, so it has no edges in any
      // direction and it never sits on the face of the rock.
      float dsh = terrDist8b(p.xz);
      {
        vec2 q2 = p.xz + uWind * (p.y * 0.45);
        float ph = swellPhase(q2) / (2.0 * PI) + 0.17 * texture(uFoamTex, q2 * 0.011).a;
        float fx = fract(ph);
        float pulse = smoothstep(0.0, 0.25, fx) * pow(1.0 - fx, 2.0) * 1.8;
        float tex = texture(uFoamTex, q2 * 0.031 + vec2(p.y * 0.027, -uT * 0.13)).a * 0.6 + texture(uFoamTex, q2 * 0.097 + vec2(p.y * 0.05, -uT * 0.27)).a * 0.4;
        // the burst is widest at the waterline and narrows as it rises
        float wid = 2.5 + 6.0 * pulse * tex;
        float hh = 3.0 + 10.0 * pulse * tex;
        float core = exp(-max(p.y, 0.0) / hh) * smoothstep(-3.0, 0.5, p.y);
        // the far side of the headland is in the lee of the swell: the burst is confined to the
        // windward shore, and it fades with distance so that it never forms a slab of fog
        float lee = 1.0 - smoothstep(0.2, -0.5, dot(normalize(p.xz - vec2(60.0, 20.0)), uWind));
        dens += pulse * tex * core * exp(-dsh / wid) * smoothstep(60.0, 26.0, p.y) * lee * smoothstep(900.0, 350.0, t) * 0.050;
      }
      dens *= yfade;
      if (dens > 0.0) {
        float sv = sunAt(p) * uSunVis;
        accL += (sunE * sv * 0.42 + skyAmb * 0.62) * dens * exp(-t * 0.0014) * dts;
        acc += dens * dts;
      }
    }
    float mu = dot(rd, sdn);
    float ph = 0.55 + 1.9 * pow(saturate(mu * 0.5 + 0.5), 6.0);
    // The in-scatter is bounded the way a real participating medium is: the path radiance of a
    // homogeneous slab saturates at the source function, so a thin, brightly lit column of spray
    // can never exceed the sunlit haze's own colour. Without this the plumes went to a flat,
    // clipped orange wherever the sun was behind them.
    float tau = acc * 0.9;
    vec3 src = (sunE * uSunVis * 0.42 + skyAmb * 0.62) * ph / 0.9;
    col = col * exp(-tau) + src * (1.0 - exp(-tau));
  }

  // ---------------- lighthouse beam through the haze
  col += lighthouseBeam(ro, rd, tScene) * 0.9;
  col += lighthouseGlow(ro, rd) * smoothstep(length(uLHPos - ro) - 70.0, length(uLHPos - ro) - 25.0, tScene);

  // ---------------- aerial perspective and crepuscular shafts
  if (mat != 0) {
    float tE = min(tScene, 14000.0);
    // The shaft integral is the main source of the striped haze in front of the cliff: ten
    // samples along a ray that crosses the whole shadow map leave visible steps where the
    // cloud-shadow edge falls between them. The samples are now distributed quadratically
    // (dense near the camera, where the haze is thickest) and the cloud shadow is read from a
    // blurred mip, so the integral is smooth.
    const int NH = 14;
    float ins = 0.0, tprev = 0.0;
    for (int i = 0; i < NH; i++) {
      float f1 = (float(i) + 1.0) / float(NH);
      float tnext = tE * f1 * f1;
      float tm = mix(tprev, tnext, jit);
      tprev = tnext;
      vec3 p = ro + rd * tm;
      ins += sunAt(p) * hazeDensity(p.y) * exp(-tm * 0.00030) * (tnext - tm);
    }
    float mu = max(dot(rd, sdn), 0.0);
    float ph = 0.20 + 0.85 * pow(mu, 5.0) + 2.4 * pow(mu, 34.0);
    vec3 d = rd * tScene; float L = length(d);
    float h0 = hazeDensity(ro.y), h1 = hazeDensity((ro + d).y);
    float sl = d.y / max(L, 1e-3);
    float tau = abs(sl) > 1e-4 ? 380.0 * (h0 - h1) / sl : h0 * L;
    tau = max(tau, 0.0);
    vec3 T = exp(-hazeExt() * 0.62 * tau);
    vec3 amb = skyScatter(normalize(vec3(rd.x, max(rd.y, 0.02) * 0.5 + 0.02, rd.z))) * deckT;
    vec3 shaft = sunTransmittance() * uSunVis * ph * ins * 0.000045;
    col = col * T + (amb * 0.42 + shaft) * (1.0 - T);
  }
  if (uDebug == 60) col = vec3(sigDbg * 4.0, foamDbg, tW > 0.0 ? 1.0 : 0.0);
  if (uDebug == 59) col = vec3(fract(tmaxW * 0.002), fract(tmaxW * 0.0002), tT > 0.0 ? 1.0 : 0.0);
  if (uDebug == 1) col = n * 0.5 + 0.5;

  if (uDebug == 31) col = vec3(fract(tScene * 0.02));
  if (uDebug == 2) col = vec3(foamDbg);
  if (uDebug == 3) col = vec3(sigDbg * 4.0);
  if (uDebug == 4) col = vec3(fract(tW * 0.05));
  if (uDebug == 5) col = vec3(sunAt(ro + rd * 300.0));
  if (uDebug == 6) col = skyS.rgb * 4.0;
  if (uDebug == 7) col = vec3(skyS.a);
  if (uDebug == 8) col = texture(uCloudMap, (ro.xz + rd.xz * (900.0 / max(rd.y, 0.02)) - uCloudOrigin) / uCloudSize).rrr;
  if (uDebug == 10) col = skyS.rgb * vec3(0.2, 1.0, 0.2);
  if (uDebug == 11) col = vec3(skyS.a) * vec3(0.2,0.2,1.0);
  if (uDebug == 9) col = vec3(texture(uCloudMap, (ro.xz + rd.xz * (900.0 / max(rd.y, 0.02)) - uCloudOrigin) / uCloudSize).b * 4.0);
  o = vec4(col, 1.0);
  // debug views bypass tone mapping so the raw values can be read
  if (uDebug != 0) o = vec4(sqrt(saturate(col)), 1.0);
}`;
