/*
 * Arcade touch layer: makes the keyboard/mouse games playable on phones and tablets.
 *
 * Load it as a classic (non-module) script in <head>, before the game bundle:
 *   <script src="../touch-controls.js" data-cfg='{"stick":true,"buttons":[...]}'></script>
 *
 * It does nothing on devices without a touch screen. On touch devices it:
 *   - caps devicePixelRatio (default 1.5) so the 3D scenes hold their frame rate,
 *   - stops page scroll / zoom / pull-to-refresh / long-press menus while playing,
 *   - draws an on-screen stick and buttons that press the same keys the game reads
 *     (synthetic KeyboardEvents with the matching `code` and `key`),
 *   - turns a drag on the right of the screen into mouse-look (mousemove with movementX/Y),
 *   - fills in movementX/Y on touch pointer events (iOS leaves them at 0) and turns a
 *     two-finger pinch into wheel zoom, for games that already handle pointer drags.
 *
 * Config keys (all optional):
 *   stick:   true                 left thumb stick -> Arrow keys (8 directions)
 *   look:    "window" | "canvas"  right-side drag -> mouse look. "canvas" also sends
 *                                 mousedown/mouseup to the canvas (drag-to-orbit games)
 *   lookSpeed: 1.6                multiplier on drag distance
 *   buttons: [{label, code, key?, hold?}]   big round buttons, bottom right
 *   top:     [{label, code, key?}]          small tap buttons along the top
 *   pointerFix: true              fix movementX/Y + pinch-to-wheel on the canvas
 *   dpr:     1.5                  devicePixelRatio cap (0 = leave alone)
 *   landscape: true               show a "rotate your phone" note in portrait; first tap goes
 *                                 fullscreen and locks landscape where the browser allows it
 *   analog:  true                 stick sends no arrow keys; the game reads the analog value from
 *                                 window.tcStick {x, y, active} or the "tc-stick" window event
 *   css:     "..."                extra CSS applied only on touch devices (e.g. to fill the screen)
 */
(function () {
  "use strict";
  var me = document.currentScript;
  var cfg = {};
  try { cfg = JSON.parse((me && me.getAttribute("data-cfg")) || "{}"); } catch (e) { cfg = {}; }

  var touch = ("ontouchstart" in window) || navigator.maxTouchPoints > 0;
  var coarse = window.matchMedia && matchMedia("(pointer: coarse)").matches;
  if (!touch || !(coarse || /[?&]touch\b/.test(location.search))) return;

  /* ---- performance: cap the render resolution ---- */
  var cap = cfg.dpr === undefined ? 1.5 : cfg.dpr;
  var realDpr = window.devicePixelRatio || 1;
  if (cap && realDpr > cap) {
    try { Object.defineProperty(window, "devicePixelRatio", { get: function () { return cap; }, configurable: true }); } catch (e) {}
  }

  /* ---- viewport: no pinch-zoom of the page, use the notch area ---- */
  var vp = document.querySelector('meta[name="viewport"]');
  if (!vp) { vp = document.createElement("meta"); vp.name = "viewport"; document.head.appendChild(vp); }
  vp.content = "width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover";

  var css = [
    "html,body{overscroll-behavior:none;-webkit-user-select:none;user-select:none;-webkit-touch-callout:none;-webkit-tap-highlight-color:transparent}",
    "canvas{touch-action:none}",
    "body.tc-on{touch-action:none}",
    "#tc{position:fixed;inset:0;z-index:2147483000;pointer-events:none;font:600 13px/1 system-ui,-apple-system,sans-serif;color:#fff}",
    "#tc *{box-sizing:border-box}",
    "#tc .tc-look{position:absolute;top:56px;bottom:0;left:42%;right:0;pointer-events:auto;touch-action:none}",
    "#tc{--sz:clamp(116px,34vmin,150px);--bs:clamp(58px,18vmin,78px)}",
    "#tc .tc-stick{position:absolute;left:calc(22px + env(safe-area-inset-left));bottom:calc(20px + env(safe-area-inset-bottom));width:var(--sz);height:var(--sz);border-radius:50%;background:radial-gradient(circle,rgba(255,255,255,.04) 0,rgba(255,255,255,.12) 70%);border:2px solid rgba(255,255,255,.3);pointer-events:auto;touch-action:none;transition:opacity .2s;opacity:.75}",
    "#tc .tc-stick.act{opacity:1;border-color:rgba(255,255,255,.55)}",
    "#tc .tc-zone{position:absolute;left:0;bottom:0;width:45%;height:78%;pointer-events:auto;touch-action:none}",
    "#tc .tc-knob{position:absolute;left:50%;top:50%;width:42%;height:42%;margin:-21% 0 0 -21%;will-change:transform;border-radius:50%;background:rgba(255,255,255,.42);box-shadow:0 2px 10px rgba(0,0,0,.35)}",
    "#tc .tc-btns{position:absolute;right:calc(16px + env(safe-area-inset-right));bottom:calc(18px + env(safe-area-inset-bottom));display:flex;flex-wrap:wrap-reverse;flex-direction:row-reverse;gap:14px;max-width:calc(var(--bs)*2.6 + 14px);justify-content:flex-start}",
    "#tc .tc-b{width:var(--bs);height:var(--bs);border-radius:50%;background:rgba(255,255,255,.16);-webkit-backdrop-filter:blur(3px);backdrop-filter:blur(3px);transition:transform .06s,background .06s;border:2px solid rgba(255,255,255,.34);display:flex;align-items:center;justify-content:center;text-align:center;pointer-events:auto;touch-action:none;text-shadow:0 1px 2px rgba(0,0,0,.6);padding:4px}",
    "#tc .tc-b.on{background:rgba(255,255,255,.45);transform:scale(.92)}",
    "#tc .tc-b:first-child{width:calc(var(--bs)*1.2);height:calc(var(--bs)*1.2);font-size:14px}",
    "#tc .tc-top{position:absolute;top:calc(8px + env(safe-area-inset-top));right:calc(8px + env(safe-area-inset-right));display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end;max-width:70%}",
    "#tc .tc-t{min-width:44px;height:36px;padding:0 10px;border-radius:18px;background:rgba(0,0,0,.42);border:1px solid rgba(255,255,255,.3);display:flex;align-items:center;justify-content:center;pointer-events:auto;touch-action:none}",
    "#tc .tc-t.on{background:rgba(255,255,255,.35)}",
    "#tc .tc-rot{position:absolute;inset:0;display:none;align-items:center;justify-content:center;flex-direction:column;gap:10px;background:rgba(0,0,0,.78);pointer-events:auto;font-size:16px;text-align:center;padding:24px}",
    "#tc .tc-rot small{opacity:.7;font-weight:500}",
    "#tc .tc-go{margin-top:6px;padding:12px 22px;border-radius:24px;background:#fff;color:#111;font-weight:700}",
    "@media (orientation:portrait){#tc.land .tc-rot{display:flex}}"
  ].join("\n");

  /* ---- synthetic input helpers ---- */
  function keyFor(code) {
    if (/^Key[A-Z]$/.test(code)) return code.slice(3).toLowerCase();
    if (/^Digit\d$/.test(code)) return code.slice(5);
    if (code === "Space") return " ";
    if (/^Shift/.test(code)) return "Shift";
    return code; // Arrow*, Enter, Escape
  }
  var KC = { Space: 32, Enter: 13, Escape: 27, ShiftLeft: 16, ShiftRight: 16, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40 };
  var held = {};
  function sendKey(type, code, key) {
    var kc = KC[code] || (/^Key/.test(code) ? code.charCodeAt(3) : /^Digit/.test(code) ? code.charCodeAt(5) : 0);
    var ev = new KeyboardEvent(type, { code: code, key: key || keyFor(code), keyCode: kc, which: kc, bubbles: true, cancelable: true, repeat: false });
    // older bundles read keyCode/which, which the constructor ignores
    try { Object.defineProperty(ev, "keyCode", { get: function () { return kc; } }); Object.defineProperty(ev, "which", { get: function () { return kc; } }); } catch (e) {}
    (document.activeElement && document.activeElement !== document.body ? document.activeElement : document).dispatchEvent(ev);
  }
  function down(code, key) { if (held[code]) return; held[code] = 1; sendKey("keydown", code, key); }
  function up(code, key) { if (!held[code]) return; held[code] = 0; sendKey("keyup", code, key); }
  function tap(code, key) { down(code, key); setTimeout(function () { up(code, key); }, 90); }

  function el(tag, cls, parent, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text) e.textContent = text;
    if (parent) parent.appendChild(e);
    return e;
  }
  function canvas() {
    var all = document.querySelectorAll("canvas"), best = null, area = 0;
    for (var i = 0; i < all.length; i++) {
      var r = all[i].getBoundingClientRect();
      if (r.width * r.height > area) { area = r.width * r.height; best = all[i]; }
    }
    return best;
  }

  /* ---- pointer fix for games that orbit with pointer drags (movementX is 0 on iOS) ---- */
  if (cfg.pointerFix) {
    var last = {}, pts = {}, pinch = 0;
    var setMove = function (e, x, y) {
      try {
        Object.defineProperty(e, "movementX", { value: x });
        Object.defineProperty(e, "movementY", { value: y });
      } catch (err) {}
    };
    var fix = function (e) {
      if (e.pointerType !== "touch") return;
      if (e.type === "pointerup" || e.type === "pointercancel") { delete last[e.pointerId]; delete pts[e.pointerId]; pinch = 0; return; }
      var p = last[e.pointerId];
      last[e.pointerId] = { x: e.clientX, y: e.clientY };
      pts[e.pointerId] = { x: e.clientX, y: e.clientY };
      var ids = Object.keys(pts);
      if (ids.length >= 2) {
        // two fingers: pinch zooms (as a wheel event) and does not also orbit
        var a = pts[ids[0]], b = pts[ids[1]];
        var d = Math.hypot(a.x - b.x, a.y - b.y);
        if (pinch && e.type === "pointermove") {
          var c = canvas();
          if (c) c.dispatchEvent(new WheelEvent("wheel", { deltaY: (pinch - d) * 4, clientX: (a.x + b.x) / 2, clientY: (a.y + b.y) / 2, bubbles: true, cancelable: true }));
        }
        pinch = d;
        if (e.type === "pointermove") setMove(e, 0, 0);
        return;
      }
      if (e.type === "pointermove" && p) setMove(e, (e.clientX - p.x) * 1.4, (e.clientY - p.y) * 1.4);
    };
    ["pointerdown", "pointermove", "pointerup", "pointercancel"].forEach(function (t) { window.addEventListener(t, fix, true); });
  }

  function build() {
    var st = el("style", null, document.head);
    st.textContent = css + (cfg.css ? "\n" + cfg.css : "");
    document.body.classList.add("tc-on");
    var root = el("div", null, document.body);
    root.id = "tc";
    if (cfg.landscape) root.className = "land";
    // keep the page from scrolling/zooming under the game
    document.addEventListener("touchmove", function (e) { if (e.touches.length > 1 || e.target.closest("#tc") || e.target.tagName === "CANVAS") e.preventDefault(); }, { passive: false });
    document.addEventListener("gesturestart", function (e) { e.preventDefault(); });
    document.addEventListener("contextmenu", function (e) { if (e.target.closest("#tc") || e.target.tagName === "CANVAS") e.preventDefault(); });

    /* look area (under the buttons) */
    if (cfg.look) {
      var look = el("div", "tc-look", root), lid = null, lx = 0, ly = 0, sp = cfg.lookSpeed || 1.6;
      var mouse = function (type, x, y, mx, my, buttons) {
        var ev = new MouseEvent(type, { clientX: x, clientY: y, movementX: mx, movementY: my, buttons: buttons, button: 0, bubbles: true, cancelable: true });
        try { Object.defineProperty(ev, "movementX", { value: mx }); Object.defineProperty(ev, "movementY", { value: my }); } catch (e) {}
        return ev;
      };
      look.addEventListener("pointerdown", function (e) {
        if (lid !== null) return;
        lid = e.pointerId; lx = e.clientX; ly = e.clientY;
        try { look.setPointerCapture(e.pointerId); } catch (err) {}
        if (cfg.look === "canvas") { var c = canvas(); if (c) c.dispatchEvent(mouse("mousedown", lx, ly, 0, 0, 1)); }
      });
      look.addEventListener("pointermove", function (e) {
        if (e.pointerId !== lid) return;
        var dx = (e.clientX - lx) * sp, dy = (e.clientY - ly) * sp;
        lx = e.clientX; ly = e.clientY;
        window.dispatchEvent(mouse("mousemove", lx, ly, dx, dy, 1));
      });
      var lend = function (e) {
        if (e.pointerId !== lid) return;
        lid = null;
        if (cfg.look === "canvas") window.dispatchEvent(mouse("mouseup", e.clientX, e.clientY, 0, 0, 0));
      };
      look.addEventListener("pointerup", lend);
      look.addEventListener("pointercancel", lend);
    }

    /* thumb stick -> arrow keys. It floats: it re-centres wherever the thumb lands on the left side */
    if (cfg.stick) {
      var zone = el("div", "tc-zone", root);
      var stick = el("div", "tc-stick", root);
      var knob = el("div", "tc-knob", stick);
      var sid = null, cx = 0, cy = 0, R = 60;
      window.tcStick = { x: 0, y: 0, active: false };
      var home = function () { stick.style.left = ""; stick.style.top = ""; stick.style.bottom = ""; };
      var setDir = function (dx, dy) {
        R = stick.offsetWidth * 0.4 || 60;
        var m = Math.hypot(dx, dy), dead = Math.max(8, R * 0.16);
        // analog value: dead zone removed, then a gentle curve for fine control near the centre
        var mag = m > dead ? Math.min(1, (m - dead) / (R - dead)) : 0;
        mag = mag * (0.35 + 0.65 * mag);
        var ax = m ? dx / m * mag : 0, ay = m ? dy / m * mag : 0;
        window.tcStick = { x: ax, y: ay, active: sid !== null };
        window.dispatchEvent(new CustomEvent("tc-stick", { detail: window.tcStick }));
        stick.classList.toggle("act", sid !== null);
        var k = Math.min(m, R) / (m || 1);
        knob.style.transform = "translate(" + dx * k + "px," + dy * k + "px)";
        if (cfg.analog) return;
        var ang = Math.atan2(dy, dx);
        var on = m > dead;
        // 8-way with generous diagonals
        var right = on && Math.cos(ang) > 0.38, left = on && Math.cos(ang) < -0.38;
        var dn = on && Math.sin(ang) > 0.38, upk = on && Math.sin(ang) < -0.38;
        (upk ? down : up)("ArrowUp"); (dn ? down : up)("ArrowDown");
        (left ? down : up)("ArrowLeft"); (right ? down : up)("ArrowRight");
      };
      var start = function (e) {
        if (sid !== null) return;
        sid = e.pointerId;
        try { e.currentTarget.setPointerCapture(e.pointerId); } catch (err) {}
        // the stick re-centres under the thumb, so a press never starts already tilted
        var h = stick.offsetWidth / 2;
        stick.style.left = Math.max(4, e.clientX - h) + "px"; stick.style.top = Math.min(innerHeight - 2 * h - 4, e.clientY - h) + "px"; stick.style.bottom = "auto";
        cx = e.clientX; cy = e.clientY;
        setDir(e.clientX - cx, e.clientY - cy);
        e.preventDefault();
      };
      var move = function (e) { if (e.pointerId === sid) setDir(e.clientX - cx, e.clientY - cy); };
      var end = function (e) { if (e.pointerId !== sid) return; sid = null; setDir(0, 0); home(); };
      [zone, stick].forEach(function (t) {
        t.addEventListener("pointerdown", start);
        t.addEventListener("pointermove", move);
        t.addEventListener("pointerup", end);
        t.addEventListener("pointercancel", end);
      });
    }

    /* action buttons */
    var mk = function (b, cls, parent) {
      var n = el("div", cls, parent, b.label);
      var isDown = false;
      n.addEventListener("pointerdown", function (e) {
        e.preventDefault();
        try { n.setPointerCapture(e.pointerId); } catch (err) {}
        n.classList.add("on");
        if (navigator.vibrate) try { navigator.vibrate(8); } catch (err) {}
        if (b.hold) { isDown = true; down(b.code, b.key); } else tap(b.code, b.key);
      });
      var rel = function () { n.classList.remove("on"); if (isDown) { isDown = false; up(b.code, b.key); } };
      n.addEventListener("pointerup", rel);
      n.addEventListener("pointercancel", rel);
      return n;
    };
    if (cfg.buttons && cfg.buttons.length) {
      var bw = el("div", "tc-btns", root);
      cfg.buttons.forEach(function (b) { mk(b, "tc-b", bw); });
    }
    if (cfg.top && cfg.top.length) {
      var tw = el("div", "tc-top", root);
      cfg.top.forEach(function (b) { mk(b, "tc-t", tw); });
    }

    if (cfg.landscape) {
      var goLand = function () {
        var d = document.documentElement, rq = d.requestFullscreen || d.webkitRequestFullscreen;
        var lock = function () { try { var o = screen.orientation; if (o && o.lock) o.lock("landscape").catch(function () {}); } catch (e) {} };
        if (rq && !(document.fullscreenElement || document.webkitFullscreenElement)) {
          try { var p = rq.call(d, { navigationUI: "hide" }); if (p && p.then) p.then(lock, function () {}); else lock(); } catch (e) {}
        } else lock();
      };
      var rot = el("div", "tc-rot", root);
      el("div", null, rot, "↻  Turn your phone sideways");
      var go = el("div", "tc-go", rot, "Play fullscreen");
      el("small", null, rot, "or tap anywhere else to play upright");
      go.addEventListener("click", function (e) { e.stopPropagation(); goLand(); });
      rot.addEventListener("click", function () { root.classList.remove("land"); });
      // first touch anywhere also goes fullscreen landscape (Android); iOS just ignores it
      var first = function (e) { if (e.target && e.target.closest && e.target.closest(".tc-rot")) return; window.removeEventListener("pointerup", first, true); goLand(); };
      window.addEventListener("pointerup", first, true);
    }

    // release everything if the page is hidden mid-press
    var releaseAll = function () { Object.keys(held).forEach(function (c) { up(c); }); };
    window.addEventListener("blur", releaseAll);
    document.addEventListener("visibilitychange", function () { if (document.hidden) releaseAll(); });
  }

  if (document.body) build(); else document.addEventListener("DOMContentLoaded", build);
})();
