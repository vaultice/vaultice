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
    badge.querySelector("[data-live-age]").textContent = age == null ? "connecting to Robinhood Chain…" : "live · read from the chain " + age + "s ago";
  }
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
