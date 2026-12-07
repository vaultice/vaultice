// Vaultice desktop UI. Talks to the main process only through window.vx (preload.js).
"use strict";
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const short = (a) => a ? a.slice(0, 6) + "…" + a.slice(-4) : "";
const ago = (t) => { const s = Math.max(1, Math.round((Date.now() - t) / 1000)); return s < 60 ? s + "s ago" : s < 3600 ? Math.round(s / 60) + "m ago" : s < 86400 ? Math.round(s / 3600) + "h ago" : new Date(t).toLocaleDateString(); };

let cfg = null, st = { owner: null, wallets: [] }, sel = null, statusCache = {}, busy = false, timer = null;

function toast(msg, err) {
  const t = $("toast"); t.textContent = msg; t.className = "toast" + (err ? " err" : ""); t.hidden = false;
  clearTimeout(toast.h); toast.h = setTimeout(() => (t.hidden = true), err ? 7000 : 3500);
}
vx.onProgress((m) => { $("progress").hidden = !m; $("progressText").textContent = m || ""; });

async function act(fn, okMsg) {
  if (busy) return; busy = true;
  try { const r = await fn(); if (okMsg) toast(okMsg); return r; }
  catch (e) { toast(e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, ""), true); }
  finally { busy = false; $("progress").hidden = true; }
}

// ------------------------------------------------------------------ frame

async function refreshState() { st = await vx.state(); renderSide(); renderTop(); }

function renderTop() {
  const net = $("net");
  net.className = "net" + (cfg && cfg.factory ? "" : " warn");
  $("netText").textContent = !cfg ? "…" : cfg.factory ? `Robinhood Chain · factory ${short(cfg.factory)}` : "Robinhood Chain · factory not deployed yet";
  $("owner").innerHTML = st.owner
    ? `<span class="muted">Owner</span><span class="chip">${esc(short(st.owner))}</span><button class="btn" id="discBtn">Disconnect</button>`
    : `<button class="btn primary" id="connBtn">Connect owner wallet</button>`;
  if ($("connBtn")) $("connBtn").onclick = connectOwner;
  if ($("discBtn")) $("discBtn").onclick = () => act(async () => { await vx.disconnectOwner(); await refreshState(); route(); });
}

function renderSide() {
  const list = $("list");
  if (!st.wallets.length) { list.innerHTML = `<div class="empty-list">No agent wallets yet.</div>`; return; }
  list.innerHTML = st.wallets.map((w) => {
    const s = statusCache[w.address];
    const dot = w.pending ? "pend" : s && s.stopped ? "stop" : "";
    return `<button class="item ${sel === w.address ? "on" : ""}" data-a="${esc(w.address)}"><div><div class="nm">${esc(w.name)}</div><div class="ad">${esc(short(w.address))}</div></div><span class="st ${dot}"></span></button>`;
  }).join("");
  list.querySelectorAll(".item").forEach((b) => (b.onclick = () => { sel = b.dataset.a; renderSide(); route(); }));
}

function route() { clearInterval(timer); if (sel && st.wallets.some((w) => w.address === sel)) walletView(sel); else homeView(); }

// ------------------------------------------------------------------ home

function homeView() {
  const steps = [
    { done: !!st.owner, t: "Connect your owner wallet", d: "MetaMask, Rabby or any EVM wallet, in your browser. The app never sees your owner key." },
    { done: !!(cfg && cfg.factory), t: "Vaultice factory live on Robinhood Chain", d: cfg && cfg.factory ? short(cfg.factory) : "Not deployed yet: follow vaultice.cloud/proof." },
    { done: st.wallets.length > 0, t: "Create an agent wallet", d: "ML-DSA-65 key made on this computer, limits written into the contract." },
    { done: false, t: "Fund it and hand the agent key to your agent", d: "Send USDG, export the agent key to the machine that runs your agent." },
  ];
  $("view").innerHTML = `
    <div class="hero">
      <img src="logo.png" alt="">
      <h1>Let your agents pay.<br>Never let them drain you.</h1>
      <p class="sub">Post-quantum contract wallets for AI agents on Robinhood Chain: daily limits, per-payment caps, a whitelist, and STOP in one click.</p>
      <div class="steps">${steps.map((s, i) => `<div class="step ${s.done ? "done" : ""}"><span class="n">${s.done ? "✓" : i + 1}</span><div class="x"><b>${esc(s.t)}</b><span>${esc(s.d)}</span></div></div>`).join("")}</div>
      <p class="sub" style="margin-top:26px"><button class="link" id="proofLink">vaultice.cloud/proof</button></p>
    </div>`;
  $("proofLink").onclick = () => vx.open("https://vaultice.cloud/proof");
}

// ------------------------------------------------------------------ wallet

async function walletView(address) {
  const w = st.wallets.find((x) => x.address === address);
  $("view").innerHTML = `<div class="muted">Loading ${esc(short(address))}…</div>`;
  const draw = async () => {
    let s, acts = [];
    try { s = await vx.status(address); statusCache[address] = s; renderSide(); }
    catch (e) {
      $("view").innerHTML = `<div class="head"><div><h1>${esc(w.name)}</h1><div class="addr">${esc(address)}</div></div></div>
        <div class="notice">${w.pending ? "This wallet is being created. It appears here once the transaction is confirmed." : "Could not read this wallet from Robinhood Chain: " + esc(e.message)}</div>
        <button class="btn" id="untrack">Stop tracking</button>`;
      $("untrack").onclick = () => act(async () => { await vx.untrack(address); sel = null; await refreshState(); route(); });
      return;
    }
    try { acts = await vx.activity(address); } catch { acts = null; }
    const mine = st.owner && s.owner.toLowerCase() === st.owner.toLowerCase();
    const lim = Number(s.dailyLimitRaw), sp = Number(s.spentRaw), pct = lim ? Math.min(100, (sp / lim) * 100) : 0;
    const allowed = new Map();
    (acts || []).slice().reverse().forEach((a) => { if (a.kind === "allow") allowed.set(a.payee, a.allowed); });
    const wl = [...allowed].filter(([, ok]) => ok).map(([p]) => p);
    $("view").innerHTML = `
      <div class="head">
        <div><h1>${esc(w.name)}</h1>
          <div class="addr">${esc(address)}<button id="copy">Copy</button><button id="scan">Explorer</button><button id="ren">Rename</button></div></div>
        <div class="row" style="flex:none">${w.hasKey ? `<button class="btn" id="exp">Export agent key</button>` : `<span class="muted" style="font-size:12px">Agent key not on this computer</span>`}</div>
      </div>
      ${mine ? "" : `<div class="notice">${st.owner ? "Your connected wallet is not this wallet's owner (" + esc(short(s.owner)) + "). Owner actions will fail." : "Connect the owner wallet to change limits or press STOP."}</div>`}
      <div class="card stopcard ${s.stopped ? "on" : ""}">
        <div><div class="state ${s.stopped ? "stop" : ""}"><i></i>${s.stopped ? "Stopped · every payment refused" : "Active · paying within limits"}</div>
          <div class="sub">${s.stopped ? "Only the owner can resume." : "STOP freezes every payment from this wallet in one transaction."}</div></div>
        ${s.stopped ? `<button class="btn big primary" id="resume">Resume</button>` : `<button class="btn big danger" id="stop">STOP</button>`}
      </div>
      <div class="grid g4">
        <div class="card stat"><div class="k">Balance</div><div class="v">${esc(s.usdgBalance)} <small>USDG</small></div><div class="k" style="margin-top:8px">${esc(s.ethBalance)} ETH</div></div>
        <div class="card stat"><div class="k">Spent today</div><div class="v">${esc(s.spentToday)} <small>/ ${esc(s.dailyLimit)}</small></div><div class="bar ${pct > 85 ? "hot" : ""}"><i style="width:${pct}%"></i></div></div>
        <div class="card stat"><div class="k">Per-payment cap</div><div class="v">${esc(s.perPaymentCap)} <small>USDG</small></div></div>
        <div class="card stat"><div class="k">Payments signed</div><div class="v">${s.nonce}</div><div class="k" style="margin-top:8px">policy v${s.policyVersion} · ${s.allowAny ? "any payee" : "whitelist only"}</div></div>
      </div>
      <div class="grid g2" style="margin-top:14px">
        <div class="card"><h2>Limits</h2>
          <div class="row"><div><label class="f">Daily limit (USDG)</label><input id="dl" value="${esc(s.dailyLimit.replace(/,/g, ""))}"></div>
          <div><label class="f">Per payment (USDG)</label><input id="pc" value="${esc(s.perPaymentCap.replace(/,/g, ""))}"></div>
          <button class="btn primary" id="saveRule">Save</button></div>
          <h2 style="margin-top:22px">Fund</h2>
          <div class="row"><div><label class="f">Send USDG from the owner wallet</label><input id="fund" placeholder="10"></div><button class="btn" id="fundBtn">Send</button></div>
        </div>
        <div class="card"><h2>Whitelist</h2>
          <div class="row"><div><label class="f">Payee address</label><input id="payee" placeholder="0x…"></div><button class="btn" id="allowBtn">Allow</button></div>
          <div class="wl">${wl.length ? wl.map((p) => `<div><span>${esc(p)}</span><button data-p="${esc(p)}" title="Remove">✕</button></div>`).join("") : `<span class="muted" style="font-size:13px">${s.allowAny ? "Any payee allowed." : "No payees allowed yet."}</span>`}</div>
        </div>
      </div>
      <div class="card" style="margin-top:14px"><h2>Activity</h2>
        ${acts === null ? `<div class="muted">Explorer unreachable right now.</div>` : !acts.length ? `<div class="muted">No activity yet.</div>` : `<table><thead><tr><th>Event</th><th>Details</th><th>When</th><th>Tx</th></tr></thead><tbody>${acts.map(row).join("")}</tbody></table>`}
      </div>`;
    const tx = (kind, okMsg, ...a) => act(async () => { await vx.ownerTx(kind, address, ...a); await draw(); }, okMsg);
    $("copy").onclick = () => { navigator.clipboard.writeText(address); toast("Address copied"); };
    $("scan").onclick = () => vx.open(`https://robinhoodchain.blockscout.com/address/${address}`);
    $("ren").onclick = () => modal(`<h2>Rename</h2><input id="nm" value="${esc(w.name)}" maxlength="40"><div class="acts"><button class="btn" data-close>Cancel</button><button class="btn primary" id="ok">Save</button></div>`, () => {
      $("ok").onclick = () => act(async () => { await vx.rename(address, $("nm").value.trim() || w.name); closeModal(); await refreshState(); route(); });
    });
    if ($("exp")) $("exp").onclick = () => act(async () => { const p = await vx.exportAgentKey(address); if (p) toast("Saved to " + p); });
    if ($("stop")) $("stop").onclick = () => tx("stop", "STOP is on. Every payment is refused.");
    if ($("resume")) $("resume").onclick = () => tx("resume", "Payments resumed.");
    $("saveRule").onclick = () => tx("setRule", "Limits saved on chain.", $("dl").value.trim(), $("pc").value.trim());
    $("fundBtn").onclick = () => tx("fund", "USDG sent.", $("fund").value.trim());
    $("allowBtn").onclick = () => tx("allow", "Payee allowed.", $("payee").value.trim(), true);
    $("view").querySelectorAll(".wl button[data-p]").forEach((b) => (b.onclick = () => tx("allow", "Payee removed.", b.dataset.p, false)));
    $("view").querySelectorAll("a[data-tx]").forEach((a) => (a.onclick = () => vx.open(`https://robinhoodchain.blockscout.com/tx/${a.dataset.tx}`)));
  };
  await draw();
  timer = setInterval(() => { if (!busy && sel === address && $("modal").hidden) draw().catch(() => {}); }, 30_000);
}

function row(a) {
  const d = a.kind === "paid" ? `${esc(a.amount)} → ${esc(short(a.to))}${a.fee ? ` <span class="muted">fee ${esc(a.fee)}</span>` : ""}`
    : a.kind === "rule" ? `${esc(a.dailyLimit)} / day · ${esc(a.perPaymentCap)} per payment`
    : a.kind === "allow" ? `${a.allowed ? "allowed" : "removed"} ${esc(short(a.payee))}`
    : a.kind === "stopped" ? `by ${esc(short(a.by))}` : "";
  return `<tr><td><span class="tag ${a.kind}">${a.kind === "rule" ? "limits" : a.kind}</span></td><td>${d}</td><td class="muted">${a.time ? ago(a.time) : "#" + a.block}</td><td><a data-tx="${esc(a.tx)}">${esc(short(a.tx))}</a></td></tr>`;
}

// ------------------------------------------------------------------ modals and actions

function modal(html, bind) {
  $("sheet").innerHTML = html; $("modal").hidden = false;
  $("sheet").querySelectorAll("[data-close]").forEach((b) => (b.onclick = closeModal));
  bind && bind();
}
function closeModal() { $("modal").hidden = true; }
$("modal").onclick = (e) => { if (e.target === $("modal") && !busy) closeModal(); };

async function connectOwner() {
  await act(async () => {
    await vx.connectOwner();
    await refreshState();
    await vx.discover().catch(() => []);
    await refreshState(); route();
  }, "Owner wallet connected.");
}

$("newBtn").onclick = () => {
  if (!st.owner) return toast("Connect your owner wallet first.", true);
  if (!cfg || !cfg.factory) return toast("The Vaultice factory is not deployed on Robinhood Chain yet.", true);
  modal(`<h2>New agent wallet</h2>
    <p class="sub" style="margin:0">A new ML-DSA-65 key is made on this computer. You will save the recovery key to a file, then confirm two transactions in your browser wallet: create the wallet, then set its limits.</p>
    <div><label class="f">Name</label><input id="nm" placeholder="Research agent" maxlength="40"></div>
    <div class="row"><div><label class="f">Daily limit (USDG)</label><input id="dl" value="50"></div><div><label class="f">Per payment (USDG)</label><input id="pc" value="5"></div></div>
    <div class="acts"><button class="btn" data-close>Cancel</button><button class="btn primary" id="ok">Create</button></div>`, () => {
    $("ok").onclick = () => act(async () => {
      const addr = await vx.newWallet({ name: $("nm").value.trim(), dailyLimit: $("dl").value.trim(), perPaymentCap: $("pc").value.trim() });
      closeModal(); sel = addr; await refreshState(); route();
    }, "Agent wallet created.");
  });
};

$("addBtn").onclick = () => modal(`<h2>Track an existing wallet</h2>
  <div><label class="f">Agent wallet address</label><input id="ad" placeholder="0x…"></div>
  <div><label class="f">Name (optional)</label><input id="nm" maxlength="40"></div>
  ${st.owner ? `<button class="link" id="disc">Or find every wallet owned by ${esc(short(st.owner))}</button>` : ""}
  <div class="acts"><button class="btn" data-close>Cancel</button><button class="btn primary" id="ok">Track</button></div>`, () => {
  $("ok").onclick = () => act(async () => { const a = $("ad").value.trim(); await vx.track(a, $("nm").value.trim()); closeModal(); await refreshState(); sel = st.wallets.find((w) => w.address.toLowerCase() === a.toLowerCase())?.address; route(); });
  if ($("disc")) $("disc").onclick = () => act(async () => { const f = await vx.discover(); closeModal(); await refreshState(); route(); toast(f.length ? `Found ${f.length} wallet(s).` : "No wallets found for this owner."); });
});

$("settingsBtn").onclick = () => modal(`<h2>Settings</h2>
  <div><label class="f">Robinhood Chain RPC</label><input id="rpc" value="${esc(cfg ? cfg.rpc : "")}"></div>
  <div class="mono muted">Factory ${esc(cfg && cfg.factory ? cfg.factory : "not deployed yet")}<br>USDG ${esc(cfg ? cfg.usdg : "")}<br>Keys ${cfg && cfg.keychain ? "encrypted with the OS keychain" : "no OS keychain: keys are exported to files"}<br>Version ${esc(cfg ? cfg.version : "")}</div>
  <div class="acts"><button class="btn" id="reset">Default RPC</button><button class="btn" data-close>Close</button><button class="btn primary" id="ok">Save</button></div>`, () => {
  $("ok").onclick = () => act(async () => { await vx.setRpc($("rpc").value.trim()); cfg = await vx.config(); closeModal(); renderTop(); route(); }, "Saved.");
  $("reset").onclick = () => act(async () => { await vx.setRpc(""); cfg = await vx.config(); closeModal(); renderTop(); route(); }, "Default RPC restored.");
});

// ------------------------------------------------------------------ boot

(async () => {
  try { cfg = await vx.config(); } catch (e) { toast(e.message, true); }
  await refreshState();
  if (st.owner) { vx.discover().then(refreshState).catch(() => {}); }
  sel = st.wallets[0] ? st.wallets[0].address : null;
  route();
  setInterval(async () => { try { cfg = await vx.config(); renderTop(); } catch {} }, 300_000);
})();
