// Vaultice site: nav, reveal-on-scroll, the chrome logo light (WebGL), the limit & STOP simulator, copy buttons.
(function () {
  "use strict";
  document.documentElement.classList.remove("no-js");
  var $ = function (id) { return document.getElementById(id); };
  var reduce = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  // ---------- nav
  var nav = $("nav");
  var onScroll = function () { nav.classList.toggle("scrolled", window.scrollY > 24); };
  window.addEventListener("scroll", onScroll, { passive: true }); onScroll();
  var mm = $("mobileMenu");
  $("menuBtn").addEventListener("click", function () { mm.classList.toggle("open"); });
  mm.querySelectorAll("a").forEach(function (a) { a.addEventListener("click", function () { mm.classList.remove("open"); }); });
  var links = [].slice.call(document.querySelectorAll(".nav-links a"));
  var secs = links.map(function (a) { return document.querySelector(a.getAttribute("href")); });
  window.addEventListener("scroll", function () {
    var y = window.scrollY + 140, on = -1;
    secs.forEach(function (s, i) { if (s && s.offsetTop <= y) on = i; });
    links.forEach(function (a, i) { a.classList.toggle("on", i === on); });
  }, { passive: true });

  // ---------- reveal
  var io = "IntersectionObserver" in window ? new IntersectionObserver(function (es) {
    es.forEach(function (e) { if (e.isIntersecting) { e.target.classList.add("in"); io.unobserve(e.target); } });
  }, { rootMargin: "0px 0px -8% 0px" }) : null;
  document.querySelectorAll(".rv").forEach(function (el) { if (io && !reduce) io.observe(el); else el.classList.add("in"); });

  // ---------- chrome logo: the same logo image, lit by a moving light (WebGL), tilting with the pointer
  (function logo() {
    var stage = $("logoStage"), tilt = $("logoTilt"), img = $("logoImg");
    if (!stage || !img) return;
    var mx = 0, my = 0, tx = 0, ty = 0, active = false, t0 = performance.now();
    stage.parentNode.addEventListener("pointermove", function (e) {
      var r = stage.getBoundingClientRect();
      mx = Math.max(-1, Math.min(1, (e.clientX - (r.left + r.width / 2)) / (r.width * 0.9)));
      my = Math.max(-1, Math.min(1, (e.clientY - (r.top + r.height / 2)) / (r.height * 0.9)));
      active = true;
    });
    stage.parentNode.addEventListener("pointerleave", function () { active = false; });
    var canvas = document.createElement("canvas"), gl = null;
    try { gl = canvas.getContext("webgl", { premultipliedAlpha: true, alpha: true, antialias: true }); } catch (e) {}
    var draw = null;
    function setup() {
      var vs = "attribute vec2 p;varying vec2 uv;void main(){uv=vec2(p.x*.5+.5,.5-p.y*.5);gl_Position=vec4(p,0.,1.);}";
      var fs = [
        "precision highp float;varying vec2 uv;uniform sampler2D t;uniform vec2 L;uniform float T;uniform vec2 px;",
        "float h(vec2 q){vec4 c=texture2D(t,q);return dot(c.rgb,vec3(.299,.587,.114))*c.a;}",
        "void main(){vec4 c=texture2D(t,uv);if(c.a<.003){gl_FragColor=vec4(0.);return;}",
        " float dx=h(uv+vec2(px.x,0.))-h(uv-vec2(px.x,0.));float dy=h(uv+vec2(0.,px.y))-h(uv-vec2(0.,px.y));",
        " vec3 n=normalize(vec3(-dx*5.,dy*5.,1.));vec3 l=normalize(vec3(L.x*1.3,-L.y*1.3,.85));vec3 hv=normalize(l+vec3(0.,0.,1.));",
        " float diff=max(dot(n,l),0.);float spec=pow(max(dot(n,hv),0.),70.);",
        " float band=smoothstep(.10,0.,abs((uv.x+uv.y)*.5-(.5+L.x*.35+sin(T*.25)*.08)));",
        " vec3 col=c.rgb*(.80+.32*diff)+vec3(1.)*(spec*1.1+band*.22*dot(c.rgb,vec3(.33)));",
        " gl_FragColor=vec4(min(col,1.)*c.a,c.a);}"].join("\n");
      var sh = function (type, src) { var s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s)); return s; };
      var pr = gl.createProgram(); gl.attachShader(pr, sh(gl.VERTEX_SHADER, vs)); gl.attachShader(pr, sh(gl.FRAGMENT_SHADER, fs)); gl.linkProgram(pr);
      if (!gl.getProgramParameter(pr, gl.LINK_STATUS)) throw new Error("link");
      gl.useProgram(pr);
      var b = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, b);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
      var loc = gl.getAttribLocation(pr, "p"); gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
      var tex = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
      var pot = (img.naturalWidth & (img.naturalWidth - 1)) === 0 && (img.naturalHeight & (img.naturalHeight - 1)) === 0;
      if (pot) { gl.generateMipmap(gl.TEXTURE_2D); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR); }
      else gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      var uL = gl.getUniformLocation(pr, "L"), uT = gl.getUniformLocation(pr, "T"), uPx = gl.getUniformLocation(pr, "px");
      gl.uniform2f(uPx, 1.5 / img.naturalWidth, 1.5 / img.naturalHeight);
      gl.clearColor(0, 0, 0, 0);
      function size() {
        var r = stage.getBoundingClientRect(), d = Math.min(window.devicePixelRatio || 1, 2.5);
        var w = Math.min(2048, Math.round(r.width * d));
        if (canvas.width !== w) { canvas.width = w; canvas.height = w; gl.viewport(0, 0, w, w); }
      }
      window.addEventListener("resize", size); size();
      return function (lx, ly, t) { gl.clear(gl.COLOR_BUFFER_BIT); gl.uniform2f(uL, lx, ly); gl.uniform1f(uT, t); gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4); };
    }
    function start() {
      if (gl) { try { draw = setup(); tilt.appendChild(canvas); img.style.opacity = "0"; } catch (e) { draw = null; } }
      var visible = true;
      if ("IntersectionObserver" in window) new IntersectionObserver(function (es) { visible = es[0].isIntersecting; }).observe(stage);
      (function frame(now) {
        requestAnimationFrame(frame);
        if (!visible) return;
        var t = (now - t0) / 1000;
        var gx = active ? mx : Math.sin(t * 0.45) * 0.55, gy = active ? my : Math.cos(t * 0.31) * 0.35 - 0.2;
        tx += (gx - tx) * 0.06; ty += (gy - ty) * 0.06;
        if (!reduce) tilt.style.transform = "rotateY(" + (tx * 12).toFixed(2) + "deg) rotateX(" + (-ty * 10).toFixed(2) + "deg) translateZ(0)";
        if (draw) draw(tx, ty, t);
      })(t0);
    }
    if (img.complete && img.naturalWidth) start(); else img.addEventListener("load", start);
  })();

  // ---------- simulator (browser only, test USDG)
  (function sim() {
    var LIMIT = 50, CAP = 5, spent = 0, stopped = false, auto = true, autoT = null, log = $("simLog"), empty = true;
    var state = $("simState"), stopBtn = $("stopBtn"), bar = $("spentBar"), autoBtn = $("autoBtn");
    if (!log) return;
    function render() {
      $("spentText").textContent = spent.toFixed(2) + " / " + LIMIT;
      bar.querySelector("i").style.width = Math.min(100, (spent / LIMIT) * 100) + "%";
      bar.classList.toggle("hot", spent / LIMIT > 0.85);
      state.classList.toggle("stopped", stopped);
      $("simStateText").textContent = stopped ? "STOPPED" : "ACTIVE";
      $("simStateSub").textContent = stopped ? "Every payment refused" : "Paying within limits";
      stopBtn.textContent = stopped ? "Resume" : "STOP";
      stopBtn.classList.toggle("resume", stopped);
    }
    function add(ok, title, why, amt) {
      if (empty) { log.innerHTML = ""; empty = false; }
      var d = document.createElement("div"); d.className = "log-item";
      d.innerHTML = '<span class="v ' + (ok ? "ok" : "no") + '">' + (ok ? "PAID" : "BLOCKED") + '</span><div class="d">' + title + "<small>" + why + '</small></div><span class="a">' + amt + "</span>";
      log.insertBefore(d, log.firstChild);
      while (log.children.length > 30) log.removeChild(log.lastChild);
    }
    function pay(amt, to, white) {
      var a = Number(amt), s = a.toFixed(2) + " USDG";
      if (stopped) return add(false, "Payment to " + to, "STOP is on: the contract refuses every payment", s);
      if (!white) return add(false, "Payment to " + to, "Payee is not on the whitelist", s);
      if (a > CAP) return add(false, "Payment to " + to, "Over the per-payment cap of " + CAP + " USDG", s);
      if (spent + a > LIMIT) return add(false, "Payment to " + to, "Would pass the daily limit of " + LIMIT + " USDG", s);
      spent += a; render();
      add(true, "Payment to " + to, "Signed with ML-DSA-65 · " + spent.toFixed(2) + " of " + LIMIT + " spent today", s);
    }
    function userTook() { if (auto) setAuto(false); }
    function setAuto(on) {
      auto = on; autoBtn.classList.toggle("off", !on); autoBtn.querySelector("span").textContent = on ? "Autopilot on" : "Autopilot off";
      clearInterval(autoT); if (on) autoT = setInterval(step, 2300);
    }
    var script = 0;
    function step() {
      if (!visible) return;
      var seq = ["0", "1", "0", "2", "0", "3", "1", "stop", "0", "1", "stop", "day"], k = seq[script++ % seq.length];
      if (k === "stop") { stopped = !stopped; render(); add(true, stopped ? "Owner pressed STOP" : "Owner resumed payments", stopped ? "One transaction; every payment after this is refused" : "Payments allowed again within the limits", "—"); return; }
      if (k === "day") { spent = 0; render(); return; }
      var b = document.querySelectorAll(".pay")[+k]; pay(b.dataset.amt, b.dataset.to, b.dataset.ok === "1");
    }
    var visible = false;
    if ("IntersectionObserver" in window) new IntersectionObserver(function (es) { visible = es[0].isIntersecting; if (visible && empty && auto) step(); }).observe(log); else visible = true;
    document.querySelectorAll(".pay").forEach(function (b) { b.addEventListener("click", function () { userTook(); pay(b.dataset.amt, b.dataset.to, b.dataset.ok === "1"); }); });
    stopBtn.addEventListener("click", function () { userTook(); stopped = !stopped; render(); add(true, stopped ? "You pressed STOP" : "You resumed payments", stopped ? "One transaction; every payment after this is refused" : "Payments allowed again within the limits", "—"); });
    $("newDay").addEventListener("click", function () { userTook(); spent = 0; render(); add(true, "A new day started", "The daily limit resets to " + LIMIT + " USDG", "—"); });
    autoBtn.addEventListener("click", function () { setAuto(!auto); });
    render(); setAuto(!reduce);
  })();

  // ---------- copy buttons
  function copy(btn, text, label) { try { navigator.clipboard.writeText(text); var o = btn.innerHTML; btn.textContent = label || "Copied"; setTimeout(function () { btn.innerHTML = o; }, 1200); } catch (e) {} }
  var npm = $("npmCopy"); if (npm) npm.addEventListener("click", function () { copy(npm, "npm i vaultice"); });
  var cc = $("codeCopy"); if (cc) cc.addEventListener("click", function () { copy(cc, $("codeBlock").innerText); });
})();

/* token showcase: play the coin only while it is on screen */
(function () {
  var v = document.getElementById("coinVid"); if (!v) return;
  if (window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  if (!("IntersectionObserver" in window)) { v.preload = "auto"; v.play().catch(function () {}); return; }
  new IntersectionObserver(function (es) {
    es.forEach(function (e) {
      if (e.isIntersecting) { if (v.preload !== "auto") { v.preload = "auto"; v.load(); } v.play().catch(function () {}); }
      else v.pause();
    });
  }, { rootMargin: "200px 0px" }).observe(v);
})();
