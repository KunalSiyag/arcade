// Minimal WebGL2 helpers shared by all modules.
'use strict';

const GLX = (function () {
  let gl = null;
  let hdr = null, hdrType = null;
  const vao = { v: null };

  function init(canvas) {
    gl = canvas.getContext('webgl2', {
      antialias: false, alpha: false, depth: false, stencil: false,
      powerPreference: 'high-performance', preserveDrawingBuffer: true,
    });
    if (!gl) return null;
    const cbf = gl.getExtension('EXT_color_buffer_float');
    gl.getExtension('OES_texture_float_linear');
    hdr = cbf ? gl.RGBA16F : gl.RGBA8;
    hdrType = cbf ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE;
    vao.v = gl.createVertexArray();
    gl.bindVertexArray(vao.v);
    const vbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    return gl;
  }

  function compile(type, src) {
    const s = gl.createShader(type);
    gl.shaderSource(s, src); gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(s);
      const lines = src.split('\n').map((l, i) => (i + 1) + ': ' + l).join('\n');
      console.error(log + '\n' + lines);
      throw new Error('shader compile failed: ' + log);
    }
    return s;
  }
  function program(vs, fs) {
    const p = gl.createProgram();
    gl.attachShader(p, compile(gl.VERTEX_SHADER, vs));
    gl.attachShader(p, compile(gl.FRAGMENT_SHADER, fs));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error('link failed: ' + gl.getProgramInfoLog(p));
    const u = {};
    const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < n; i++) {
      const info = gl.getActiveUniform(p, i);
      const name = info.name.replace(/\[0\]$/, '');
      u[name] = { loc: gl.getUniformLocation(p, info.name), type: info.type, size: info.size };
    }
    return { p, u };
  }
  function setUniforms(prog, vals) {
    for (const k in vals) {
      const u = prog.u[k]; if (!u) continue;
      const v = vals[k];
      if (u.size > 1) {
        switch (u.type) {
          case gl.FLOAT: gl.uniform1fv(u.loc, v); break;
          case gl.FLOAT_VEC2: gl.uniform2fv(u.loc, v); break;
          case gl.FLOAT_VEC3: gl.uniform3fv(u.loc, v); break;
          case gl.FLOAT_VEC4: gl.uniform4fv(u.loc, v); break;
        }
        continue;
      }
      switch (u.type) {
        case gl.FLOAT: gl.uniform1f(u.loc, v); break;
        case gl.FLOAT_VEC2: gl.uniform2fv(u.loc, v); break;
        case gl.FLOAT_VEC3: gl.uniform3fv(u.loc, v); break;
        case gl.FLOAT_VEC4: gl.uniform4fv(u.loc, v); break;
        case gl.FLOAT_MAT3: gl.uniformMatrix3fv(u.loc, false, v); break;
        case gl.INT: case gl.SAMPLER_2D: case gl.SAMPLER_3D: gl.uniform1i(u.loc, v); break;
      }
    }
  }
  function tex2D(w, h, ifmt, fmt, type, data, opts) {
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texImage2D(gl.TEXTURE_2D, 0, ifmt, w, h, 0, fmt, type, data || null);
    const o = opts || {};
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, o.min || gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, o.mag || gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, o.wrapS || o.wrap || gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, o.wrapT || o.wrap || gl.CLAMP_TO_EDGE);
    if (o.mips) gl.generateMipmap(gl.TEXTURE_2D);
    return t;
  }
  function target(w, h, ifmt, fmt, type, mips) {
    const tex = tex2D(w, h, ifmt, fmt, type, null, { min: mips ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR });
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return { tex, fb, w, h, n: 1 };
  }
  // multiple render targets: texs = array of textures (same size)
  function targetMRT(w, h, texs) {
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    const bufs = [];
    texs.forEach((t, i) => {
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + i, gl.TEXTURE_2D, t, 0);
      bufs.push(gl.COLOR_ATTACHMENT0 + i);
    });
    gl.drawBuffers(bufs);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return { fb, w, h, n: texs.length, tex: texs[0], texs };
  }
  function draw(tgt, prog, uniforms) {
    if (tgt) { gl.bindFramebuffer(gl.FRAMEBUFFER, tgt.fb); gl.viewport(0, 0, tgt.w, tgt.h); }
    else { gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight); }
    gl.useProgram(prog.p);
    setUniforms(prog, uniforms || {});
    gl.bindVertexArray(vao.v);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
  function bind(unit, tex, is3d) {
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(is3d ? gl.TEXTURE_3D : gl.TEXTURE_2D, tex);
  }
  return {
    init, program, tex2D, target, targetMRT, draw, bind,
    get gl() { return gl; }, get hdr() { return hdr; }, get hdrType() { return hdrType; },
  };
})();
