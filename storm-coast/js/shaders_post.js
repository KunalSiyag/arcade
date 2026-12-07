// Post: bloom, tone map (AgX), FXAA + dither.
'use strict';

const FS_DOWN = `#version 300 es
precision highp float;
in vec2 vUv; out vec4 o;
uniform sampler2D uTex; uniform vec2 uTexel; uniform float uFirst;
vec3 samp(vec2 uv){ return texture(uTex, uv).rgb; }
void main(){
  vec2 t = uTexel;
  vec3 a = samp(vUv + t * vec2(-1,-1)), b = samp(vUv + t * vec2(1,-1)), c = samp(vUv + t * vec2(-1,1)), d = samp(vUv + t * vec2(1,1));
  vec3 e = samp(vUv), f = samp(vUv + t * vec2(-2,0)), g = samp(vUv + t * vec2(2,0)), h = samp(vUv + t * vec2(0,-2)), i = samp(vUv + t * vec2(0,2));
  vec3 col = e * 0.25 + (a + b + c + d) * 0.125 + (f + g + h + i) * 0.0625;
  if (uFirst > 0.5) {
    float l = max(col.r, max(col.g, col.b));
    col *= smoothstep(1.2, 4.0, l) * 0.8 + 0.015;
    col = min(col, vec3(60.0));
  }
  o = vec4(col, 1.0);
}`;

const FS_UP = `#version 300 es
precision highp float;
in vec2 vUv; out vec4 o;
uniform sampler2D uTex; uniform vec2 uTexel;
void main(){
  vec2 t = uTexel;
  vec3 s = texture(uTex, vUv).rgb * 4.0;
  s += (texture(uTex, vUv + vec2(t.x,0)).rgb + texture(uTex, vUv - vec2(t.x,0)).rgb + texture(uTex, vUv + vec2(0,t.y)).rgb + texture(uTex, vUv - vec2(0,t.y)).rgb) * 2.0;
  s += texture(uTex, vUv + t).rgb + texture(uTex, vUv - t).rgb + texture(uTex, vUv + vec2(t.x,-t.y)).rgb + texture(uTex, vUv + vec2(-t.x,t.y)).rgb;
  o = vec4(s / 16.0, 1.0);
}`;

// AgX (Troy Sobotka), base contrast, with a mild filmic look
const FS_TONE = `#version 300 es
precision highp float;
in vec2 vUv; out vec4 o;
uniform sampler2D uScene, uBloom;
uniform float uExposure, uFrame; uniform vec2 uRes; uniform float uRaw;
const mat3 AGX_IN = mat3(0.842479062253094, 0.0423282422610123, 0.0423756549057051,
                         0.0784335999999992, 0.878468636469772, 0.0784336,
                         0.0792237451477643, 0.0791661274605434, 0.879142973793104);
const mat3 AGX_OUT = mat3(1.19687900512017, -0.0528968517574562, -0.0529716355144438,
                          -0.0980208811401368, 1.15190312990417, -0.0980434501171241,
                          -0.0990297440797205, -0.0989611768448433, 1.15107367264116);
vec3 agxContrast(vec3 x){
  vec3 x2 = x * x, x4 = x2 * x2;
  return 15.5 * x4 * x2 - 40.14 * x4 * x + 31.96 * x4 - 6.868 * x2 * x + 0.4298 * x2 + 0.1191 * x - 0.00232;
}
vec3 agx(vec3 c){
  c = AGX_IN * c;
  c = clamp(log2(max(c, 1e-10)), -12.47393, 4.026069);
  c = (c + 12.47393) / (4.026069 + 12.47393);
  c = agxContrast(c);
  c = AGX_OUT * c;
  return pow(max(c, 0.0), vec3(2.2));                 // back to linear
}
float hash(vec2 p){ vec3 p3 = fract(vec3(p.xyx) * .1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
void main(){
  vec3 c = texture(uScene, vUv).rgb;
  vec3 b = texture(uBloom, vUv).rgb;
  c += b * 0.16;
  // debug views: the scene shader already encoded them, so pass them straight through
  if (uRaw > 0.5) { o = vec4(clamp(c, 0.0, 1.0), 1.0); return; }
  c *= uExposure;
  // lens vignette
  vec2 q = vUv - 0.5;
  c *= 1.0 - 0.42 * dot(q, q);
  c = agx(c);
  // look: a touch of contrast and warmth in the highlights
  float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
  c = mix(vec3(l), c, 1.10);
  c = pow(max(c, 0.0), vec3(1.06));
  c = mix(c, c * vec3(1.03, 1.0, 0.96), smoothstep(0.3, 1.0, l));
  c = clamp(c, 0.0, 1.0);
  c = pow(c, vec3(1.0 / 2.2));                        // display encode
  o = vec4(c, dot(c, vec3(0.299, 0.587, 0.114)));
}`;

const FS_FXAA = `#version 300 es
precision highp float;
in vec2 vUv; out vec4 o;
uniform sampler2D uTex; uniform vec2 uTexel; uniform float uFrame;
float hash(vec2 p){ vec3 p3 = fract(vec3(p.xyx) * .1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
float ign(vec2 p){ return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715)))); }
void main(){
  vec4 cM = texture(uTex, vUv);
  float lM = cM.a;
  float lN = texture(uTex, vUv + vec2(0, uTexel.y)).a, lS = texture(uTex, vUv - vec2(0, uTexel.y)).a;
  float lE = texture(uTex, vUv + vec2(uTexel.x, 0)).a, lW = texture(uTex, vUv - vec2(uTexel.x, 0)).a;
  float lMin = min(lM, min(min(lN, lS), min(lE, lW)));
  float lMax = max(lM, max(max(lN, lS), max(lE, lW)));
  float range = lMax - lMin;
  vec3 col = cM.rgb;
  if (range > max(0.0312, lMax * 0.125)) {
    float lNW = texture(uTex, vUv + vec2(-uTexel.x, uTexel.y)).a, lNE = texture(uTex, vUv + uTexel).a;
    float lSW = texture(uTex, vUv - uTexel).a, lSE = texture(uTex, vUv + vec2(uTexel.x, -uTexel.y)).a;
    float eH = abs(lNW + lSW - 2.0 * lW) + 2.0 * abs(lN + lS - 2.0 * lM) + abs(lNE + lSE - 2.0 * lE);
    float eV = abs(lNW + lNE - 2.0 * lN) + 2.0 * abs(lW + lE - 2.0 * lM) + abs(lSW + lSE - 2.0 * lS);
    bool horz = eH >= eV;
    float l1 = horz ? lS : lW, l2 = horz ? lN : lE;
    float g1 = l1 - lM, g2 = l2 - lM;
    bool steep1 = abs(g1) >= abs(g2);
    float gScaled = 0.25 * max(abs(g1), abs(g2));
    float stepLen = horz ? uTexel.y : uTexel.x;
    float lAvg;
    if (steep1) { stepLen = -stepLen; lAvg = 0.5 * (l1 + lM); } else { lAvg = 0.5 * (l2 + lM); }
    vec2 uv = vUv;
    if (horz) uv.y += stepLen * 0.5; else uv.x += stepLen * 0.5;
    vec2 off = horz ? vec2(uTexel.x, 0.0) : vec2(0.0, uTexel.y);
    vec2 uv1 = uv - off, uv2 = uv + off;
    float e1 = texture(uTex, uv1).a - lAvg, e2 = texture(uTex, uv2).a - lAvg;
    bool r1 = abs(e1) >= gScaled, r2 = abs(e2) >= gScaled;
    float q[8];
    q[0] = texture(uTex, uv1 - off * 1.5).a; q[1] = texture(uTex, uv1 - off * 0.5).a;
    q[2] = texture(uTex, uv1 + off * 0.5).a; q[3] = texture(uTex, uv1 + off * 1.5).a;
    q[4] = texture(uTex, uv2 - off * 1.5).a; q[5] = texture(uTex, uv2 - off * 0.5).a;
    q[6] = texture(uTex, uv2 + off * 0.5).a; q[7] = texture(uTex, uv2 + off * 1.5).a;
    for (int i = 0; i < 8; i++) {
      float lq = q[i];
      if (r1 && r2) { if (abs(lq - lAvg) < gScaled * 0.25) { if (horz) uv1.y -= stepLen * 0.5; else uv1.x -= stepLen * 0.5; break; } }
      else if (r1) { if (horz) uv1.y -= stepLen * 0.5; else uv1.x -= stepLen * 0.5; }
      else if (r2) { if (horz) uv2.y += stepLen * 0.5; else uv2.x += stepLen * 0.5; break; }
    }
    float lA = 0.5 * (texture(uTex, uv1).a + texture(uTex, uv2).a);
    float sub = clamp(abs(lA - lM) / range, 0.0, 1.0);
    sub = smoothstep(0.0, 1.0, sub); sub = sub * sub * 0.75;
    vec2 uvF = mix(vUv, 0.5 * (uv1 + uv2), sub);
    col = texture(uTex, uvF).rgb;
  }
  // grain doubles as the dither that removes banding; a pure function of pixel and frame
  vec2 px = gl_FragCoord.xy;
  float n = hash(px + vec2(uFrame * 17.0, uFrame * 31.0)) + hash(px * 1.37 + vec2(uFrame * 7.0, 3.0)) - 1.0;
  float n2 = ign(px + uFrame * 5.588238) - 0.5;
  col += (n * 0.012 + n2 * 0.007) * (0.55 + 0.9 * (1.0 - cM.a));
  o = vec4(clamp(col, 0.0, 1.0), 1.0);
}`;
