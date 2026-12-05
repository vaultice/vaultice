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

  function load() {
    fetch("/api/stats", { cache: "no-store" }).then(function (r) { return r.ok ? r.json() : null; }).then(function (s) { if (s) apply(s); }).catch(function () {});
  }
  load();
  setInterval(load, 60000);
})();
