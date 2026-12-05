// Fills the site with what is true right now: the CA, engine counters and proof statuses, from /api/stats and /proof.json.
(function () {
  "use strict";
  var fmt = function (n, d) { return Number(n || 0).toLocaleString("en-US", { maximumFractionDigits: d == null ? 2 : d }); };
  var short = function (a) { return a ? a.slice(0, 6) + "…" + a.slice(-4) : ""; };
  var LIVE = "#7FD9A4", TESTED = "#E8C48A", LATER = "#8E8E94";

  function setStatus(row, text, col) {
    var el = document.querySelector('[data-proof="' + row + '"] [data-proof-status]');
    if (!el) return;
    el.textContent = text; el.style.color = col; el.style.borderColor = col;
  }

  function apply(s) {
    var t = s.token || {};
    if (t.live && t.ca) {
      document.querySelectorAll("[data-ca-text]").forEach(function (el) {
        el.textContent = "CA: " + t.ca;
        el.title = "Click to copy"; el.style.cursor = "pointer";
        el.onclick = function () { try { navigator.clipboard.writeText(t.ca); el.textContent = "Copied"; setTimeout(function () { el.textContent = "CA: " + t.ca; }, 1200); } catch (e) {} };
      });
      setStatus("token", "Live", LIVE);
    }
    var d = s.deployed;
    if (d && d.factory) {
      setStatus("wallet", "Live", LIVE); setStatus("rules", "Live", LIVE); setStatus("recovery", "Live", LIVE);
      var row = document.querySelector('[data-proof="wallet"] td:nth-child(2)');
      if (row) row.innerHTML = 'Factory <a style="color:inherit;text-decoration:underline" href="https://robinhoodchain.blockscout.com/address/' + d.factory + '">' + short(d.factory) + "</a> · " + fmt(s.wallets, 0) + " wallets · " + fmt(s.payments, 0) + " payments";
    }
    if (d && d.fees) setStatus("engine", "Live", LIVE);
    // the "Live on Robinhood Chain" cards
    var put = function (k, v) { var el = document.querySelector('[data-live="' + k + '"]'); if (el) el.textContent = v; var h = document.querySelector('[data-live-hint="' + k + '"]'); if (h) h.textContent = "on chain · live"; };
    if (d && d.factory) { put("wallets", fmt(s.wallets, 0)); put("payments", fmt(s.payments, 0)); put("volume", fmt(s.volumeUsdg, 3)); }
    if (d && d.fees) put("fees", fmt(s.feesUsdg, 4));
    if (d && d.burner) put("burned", fmt(s.burnedTokens, 0));
    if (d && d.rewards) put("rewards", fmt(s.rewardsPaidUsdg, 2));
    // the live demo agent: its last real payment on mainnet
    var al = document.querySelector("[data-agent-last]"), run = s.demoAgent && s.demoAgent.runs && s.demoAgent.runs.filter(function (r) { return r.ok; })[0];
    if (al && run) {
      var mins = Math.max(0, Math.round((Date.now() - Date.parse(run.at)) / 60000));
      var ago = mins < 60 ? mins + " min ago" : Math.round(mins / 60) + " h ago";
      al.innerHTML = '<span style="color:#7FD9A4">●</span> Live demo agent paid the x402 API ' + ago + ': 402 → ML-DSA-65 signature (' + run.sigBytes + ' bytes) → 200 · <a style="color:#C9C9CE;text-decoration:underline" href="https://robinhoodchain.blockscout.com/tx/' + run.tx + '" target="_blank" rel="noopener">tx ' + run.tx.slice(0, 10) + '…</a>';
    }
    var burned = document.querySelector('[data-stat="burned"]'), rewards = document.querySelector('[data-stat="rewards"]'), note = document.querySelector('[data-stat="note"]');
    if (d && d.burner && burned) burned.textContent = fmt(s.burnedTokens, 0);
    if (d && d.rewards && rewards) rewards.textContent = fmt(s.rewardsPaidUsdg, 2) + " USDG";
    if (note && d && d.fees) note.textContent = "Read from the contracts: " + fmt(s.payments, 0) + " agent payments, " + fmt(s.feesUsdg, 4) + " USDG in fees, " + fmt(s.burns, 0) + " burns, " + fmt(s.rewardRounds, 0) + " holder rounds. Every number links to the chain on /proof.";
    else if (note && d && d.factory) note.textContent = "Agent wallets are live (" + fmt(s.wallets, 0) + " wallets, " + fmt(s.payments, 0) + " payments). The fee engine deploys after the token launch; counters fill in then.";
  }

  // a small "live" badge next to the engine counters: when the numbers were last read from the chain
  var badge = null, last = 0;
  function mark() {
    var note = document.querySelector('[data-stat="note"]');
    if (!note) return;
    if (!badge) {
      badge = document.createElement("div");
      badge.style.cssText = "margin-top:10px;font:500 12px 'JetBrains Mono',monospace;color:#8E8E94;display:flex;align-items:center;gap:8px";
      badge.innerHTML = '<span style="width:7px;height:7px;border-radius:50%;background:#7FD9A4;box-shadow:0 0 8px #7FD9A4"></span><span data-live-age></span>';
      note.parentNode.appendChild(badge);
    }
    var age = last ? Math.max(0, Math.round((Date.now() - last) / 1000)) : null;
    var txt = age == null ? "connecting to Robinhood Chain…" : "live · read from the chain " + age + "s ago";
    badge.querySelector("[data-live-age]").textContent = txt;
    var w = document.querySelector("[data-live-when]"), dot = document.querySelector("[data-live-dot]");
    if (w) w.textContent = txt;
    if (dot && age != null) { dot.style.background = "#7FD9A4"; dot.style.boxShadow = "0 0 8px #7FD9A4"; }
  }

  // "Try the x402 demo API": sends the real request and shows the real answer
  var run = document.querySelector("[data-demo-run]"), out = document.querySelector("[data-demo-out]");
  var esc = function (x) { return String(x).replace(/[&<>]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]; }); };
  if (run && out) run.addEventListener("click", function () {
    run.disabled = true; run.textContent = "Sending…";
    var t0 = performance.now();
    fetch("/api/demo-probe", { cache: "no-store" }).then(function (r) { return r.json(); }).then(function (p) {
      return { r: { status: p.status }, j: p.body || {} };
    }).then(function (x) {
      var ms = Math.round(performance.now() - t0), r = x.r, j = x.j, a = j.accepts && j.accepts[0];
      var head = "$ curl -i https://vaultice.cloud/v1/demo/forecast\n";
      if (r.status === 402 && a) {
        out.innerHTML = esc(head) + '<span style="color:#E8C48A">HTTP 402 Payment Required</span>  <span style="color:#5B5B61">(' + ms + " ms)</span>\n" +
          esc("scheme   " + a.scheme + " · network " + a.network + "\n") +
          esc("price    " + (Number(a.maxAmountRequired) / 1e6) + " USDG\n") +
          esc("payTo    " + a.payTo + "\n") +
          esc("ref      " + a.extra.ref.slice(0, 18) + "… (one use, 10 min)\n") +
          '<span style="color:#7FD9A4">→ a Vaultice wallet pays this on chain, then retries with X-PAYMENT and gets the data.</span>';
      } else if (r.status === 503) {
        out.innerHTML = esc(head) + '<span style="color:#A9A9AF">HTTP 503</span>  <span style="color:#5B5B61">(' + ms + " ms)</span>\n" + esc(j.error || "") + '\n<span style="color:#5B5B61">The endpoint answers 402 as soon as the agent-wallet factory is live on Robinhood Chain.</span>';
      } else {
        out.innerHTML = esc(head) + esc("HTTP " + r.status + "\n" + JSON.stringify(j, null, 2).slice(0, 600));
      }
    }).catch(function () {
      out.textContent = "$ curl -i https://vaultice.cloud/v1/demo/forecast\nNetwork error. Try again in a moment.";
    }).then(function () { run.disabled = false; run.textContent = "Send again"; });
  });
  function load() {
    if (document.hidden) return;
    fetch("/api/stats", { cache: "no-store" }).then(function (r) { return r.ok ? r.json() : null; }).then(function (s) { if (s) { apply(s); last = Date.now(); mark(); } }).catch(function () {});
  }
  // claims that depend on outside services (npm, CI) come from /proof.json
  function loadProof() {
    fetch("/proof.json", { cache: "no-store" }).then(function (r) { return r.ok ? r.json() : null; }).then(function (p) {
      if (!p || !p.claims) return;
      p.claims.forEach(function (c) { if (/npm/.test(c.claim) && c.status === "live") setStatus("sdk", "Live", LIVE); });
    }).catch(function () {});
  }
  loadProof();
  setInterval(loadProof, 120000);
  load();
  setInterval(load, 15000);
  setInterval(mark, 1000);
  document.addEventListener("visibilitychange", function () { if (!document.hidden) load(); });
})();
