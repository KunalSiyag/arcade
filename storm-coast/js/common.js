// Shared GLSL noise chunk + small CPU helpers. Everything is seeded.
'use strict';

function mulberry32(a) {
  return function () {
    a |= 0; a = a + 0x6D2B79F5 | 0;
    let t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}
function gaussRng(seed) {
  const r = mulberry32(seed);
  return function () {
    let u = 0, v = 0;
    while (u < 1e-9) u = r();
    v = r();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  };
}

const GLSL_NOISE = `
#define PI 3.14159265359
#define saturate(x) clamp(x,0.0,1.0)
float hash12(vec2 p){ vec3 p3=fract(vec3(p.xyx)*.1031); p3+=dot(p3,p3.yzx+33.33); return fract((p3.x+p3.y)*p3.z); }
float hash13(vec3 p3){ p3=fract(p3*.1031); p3+=dot(p3,p3.zyx+31.32); return fract((p3.x+p3.y)*p3.z); }
vec2 hash22(vec2 p){ vec3 p3=fract(vec3(p.xyx)*vec3(.1031,.1030,.0973)); p3+=dot(p3,p3.yzx+33.33); return fract((p3.xx+p3.yz)*p3.zy); }
vec3 hash33(vec3 p3){ p3=fract(p3*vec3(.1031,.1030,.0973)); p3+=dot(p3,p3.yxz+33.33); return fract((p3.xxy+p3.yxx)*p3.zyx); }
float ign(vec2 p){ return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715)))); }

// ---- tileable 2D value noise (period in lattice units)
float pnoise2(vec2 p, float per){
  vec2 i=floor(p), f=fract(p); f=f*f*f*(f*(f*6.0-15.0)+10.0);
  vec2 i0=mod(i,per), i1=mod(i+1.0,per);
  float a=hash12(i0), b=hash12(vec2(i1.x,i0.y)), c=hash12(vec2(i0.x,i1.y)), d=hash12(i1);
  return mix(mix(a,b,f.x),mix(c,d,f.x),f.y);
}
float pfbm2(vec2 p, float per, int oct){
  float s=0.0, a=0.5, n=0.0;
  for(int i=0;i<10;i++){ if(i>=oct) break; s+=a*pnoise2(p,per); n+=a; a*=0.5; p*=2.0; per*=2.0; }
  return s/n;
}
// ---- tileable 2D worley (returns 1 - F1, and F2-F1 in y)
vec2 pworley2(vec2 p, float per){
  vec2 i=floor(p), f=fract(p);
  float f1=9.0, f2=9.0;
  for(int y=-1;y<=1;y++) for(int x=-1;x<=1;x++){
    vec2 g=vec2(float(x),float(y));
    vec2 o=hash22(mod(i+g,per));
    vec2 r=g+o-f; float d=dot(r,r);
    if(d<f1){ f2=f1; f1=d; } else if(d<f2){ f2=d; }
  }
  f1=sqrt(f1); f2=sqrt(f2);
  return vec2(1.0-min(f1,1.0), min(f2-f1,1.0));
}
// ---- tileable 3D value noise
float pnoise3(vec3 p, float per){
  vec3 i=floor(p), f=fract(p); f=f*f*f*(f*(f*6.0-15.0)+10.0);
  vec3 i0=mod(i,per), i1=mod(i+1.0,per);
  float a=hash13(i0), b=hash13(vec3(i1.x,i0.y,i0.z)), c=hash13(vec3(i0.x,i1.y,i0.z)), d=hash13(vec3(i1.x,i1.y,i0.z));
  float e=hash13(vec3(i0.x,i0.y,i1.z)), g=hash13(vec3(i1.x,i0.y,i1.z)), h=hash13(vec3(i0.x,i1.y,i1.z)), k=hash13(i1);
  return mix(mix(mix(a,b,f.x),mix(c,d,f.x),f.y), mix(mix(e,g,f.x),mix(h,k,f.x),f.y), f.z);
}
// ---- tileable 3D gradient noise, ~[-1,1]
float pgrad3(vec3 p, float per){
  vec3 i=floor(p), f=fract(p); vec3 u=f*f*f*(f*(f*6.0-15.0)+10.0);
  vec3 i0=mod(i,per), i1=mod(i+1.0,per);
  #define GP(x,y,z) dot(hash33(vec3(x,y,z))*2.0-1.0, f-vec3(x,y,z)-i)
  float a=GP(i0.x,i0.y,i0.z), b=GP(i1.x,i0.y,i0.z), c=GP(i0.x,i1.y,i0.z), d=GP(i1.x,i1.y,i0.z);
  float e=GP(i0.x,i0.y,i1.z), g=GP(i1.x,i0.y,i1.z), h=GP(i0.x,i1.y,i1.z), k=GP(i1.x,i1.y,i1.z);
  return mix(mix(mix(a,b,u.x),mix(c,d,u.x),u.y), mix(mix(e,g,u.x),mix(h,k,u.x),u.y), u.z);
}
// ---- tileable 3D worley, returns 1 - F1
float pworley3(vec3 p, float per){
  vec3 i=floor(p), f=fract(p);
  float best=9.0;
  for(int z=-1;z<=1;z++) for(int y=-1;y<=1;y++) for(int x=-1;x<=1;x++){
    vec3 g=vec3(float(x),float(y),float(z));
    vec3 o=hash33(mod(i+g,per));
    vec3 r=g+o-f; float d=dot(r,r);
    if(d<best) best=d;
  }
  return 1.0-min(sqrt(best),1.0);
}
// plain (non tileable) 2D value noise + fbm for world-space use
float vnoise(vec2 p){ vec2 i=floor(p), f=fract(p); f=f*f*(3.0-2.0*f);
  return mix(mix(hash12(i),hash12(i+vec2(1,0)),f.x), mix(hash12(i+vec2(0,1)),hash12(i+vec2(1,1)),f.x), f.y); }
float fbm(vec2 p){ float s=0.0,a=0.5; for(int i=0;i<4;i++){ s+=a*vnoise(p); p=p*2.03+vec2(17.3,9.1); a*=0.5; } return s; }
float fbm5(vec2 p){ float s=0.0,a=0.5; for(int i=0;i<5;i++){ s+=a*vnoise(p); p=p*2.03+vec2(17.3,9.1); a*=0.5; } return s; }
`;
