// Builds public/index.html from the user's Vaultice template (template-original.html):
//  - corrects claims to match what exists (mainnet chain, USDG, tested contracts, the real SDK package),
//  - replaces the SDK snippet with code that runs against the published `vaultice` package,
//  - marks the places live.js fills from the chain (CA, engine counters, proof statuses),
//  - adds GitHub / npm / X links and the live x402 demo.
// Every replacement must match exactly once (or the stated count), so a template change cannot slip through.
import fs from "node:fs";

const SRC = new URL("./template-original.html", import.meta.url);
const OUT = new URL("./public/index.html", import.meta.url);
let h = fs.readFileSync(SRC, "utf8");

const LINKS = { github: "https://github.com/vaultice/vaultice", npm: "https://www.npmjs.com/package/vaultice" };

function rep(a, b, count = 1) {
  const n = h.split(a).length - 1;
  if (n !== count) throw new Error(`expected ${count}x, found ${n}x: ${a.slice(0, 90)}`);
  h = h.split(a).join(b);
}
function repRe(re, b, count = 1) {
  const m = h.match(new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g")) || [];
  if (m.length !== count) throw new Error(`expected ${count}x, found ${m.length}x: ${re}`);
  h = h.replace(re, b);
}

// ---------- facts
rep("Public testnet, Arbitrum Orbit L2", "Mainnet, chain 4663 (Arbitrum Orbit L2)", 2);
rep("{ c: 'Robinhood Chain', e: 'Public testnet, Arbitrum Orbit L2'", "{ c: 'Robinhood Chain', e: 'Mainnet, chain 4663 (Arbitrum Orbit L2)'", 0);
h = h.replace(/USDC/g, "USDG"); // Robinhood Chain's dollar is USDG

// ---------- proof table (static rows + the JS copy)
const pill = (s, col) => `<span data-proof-status style="font-family: 'JetBrains Mono', monospace; font-size: 13px; color: ${col}; border: 1px solid ${col}; border-radius: 999px; padding: 3px 10px; white-space: nowrap">${s}</span>`;
const LIVE = "#7FD9A4", TESTED = "#E8C48A", LATER = "#8E8E94";
const T = (p) => `<a href="${LINKS.github}/tree/main/${p}" style="color: inherit; text-decoration: underline; text-underline-offset: 3px">`;
const rows = [
  ["x402 protocol", "Open standard with public spec and SDKs", "Live", LIVE, "x402"],
  ["Robinhood Chain", "Mainnet, chain 4663 (Arbitrum Orbit L2)", "Live", LIVE, "chain"],
  ["ML-DSA-65 · SLH-DSA", "NIST FIPS 204 and FIPS 205, published Aug 2024", "Live", LIVE, "fips"],
  ["On-chain ML-DSA-65 verifier", `Live on Robinhood Chain at <span style="font-family: 'JetBrains Mono', monospace">0xA6a6…DbE2</span> (unchanged MIT code). ~5.8M gas for one payment, ~323K per payment in a batch of 20`, "Live", LIVE, "verifier"],
  ["Agent wallet contract", `${T("contracts/test")}21 contract tests</a>, real ML-DSA-65 signatures. Address appears here once deployed`, "Tested", TESTED, "wallet"],
  ["Limits, whitelist, STOP", `${T("contracts/test")}Contract tests</a>: cap, daily limit, allowlist, STOP by owner or guardian`, "Tested", TESTED, "rules"],
  ["Key rotation · 2-of-3 guardians", `${T("contracts/test")}Recovery drill in tests</a>: rotation, guardian 2-of-3 with veto, cold SLH-DSA key`, "Tested", TESTED, "recovery"],
  ["Hourly receipts · fee engine", `${T("contracts/contracts/engine")}Fee split 50/30/20, burner, rewards, receipts</a>, 2-day timelock. Deploys after the token`, "Tested", TESTED, "engine"],
  ["SDK · CLI", `<a href="${LINKS.npm}" style="color: inherit; text-decoration: underline; text-underline-offset: 3px">npm i vaultice</a> · end-to-end x402 test on a local chain`, "Tested", TESTED, "sdk"],
  ["Token contract", `<span data-ca-text>CA: Not launched</span>`, "At launch", LATER, "token"],
];
repRe(/<tbody>\s*<tr><td style="font-weight: 600">x402 protocol<\/td>[\s\S]*?<\/tbody>/,"<tbody>\n" + rows.map(([c, e, s, col, k]) =>
  `<tr data-proof="${k}"><td style="font-weight: 600">${c}</td><td style="color: #A9A9AF">${e}</td><td>${pill(s, col)}</td></tr>`).join("\n") + "\n</tbody>");
repRe(/      proof: \[\n[\s\S]*?\n      \],\n/, "      proof: [],\n");

// ---------- SDK snippet: code that runs against the published package
const CODE = [
  'const { Vaultice, generateAgentKey } = require("vaultice");',
  "",
  "// signer: the owner wallet · factory: on /proof",
  "const vault = await Vaultice.connect({ signer, factory });",
  "const agentKey = generateAgentKey(); // ML-DSA-65",
  "",
  "const agent = await vault.createAgentWallet({",
  "  agentKey,",
  '  token: "USDG",',
  '  dailyLimit: "50",',
  '  perPaymentCap: "5",',
  "  allow: [apiPayTo],",
  "  guardians: { threshold: 2, of: [g1, g2, g3] },",
  "});",
  "",
  "// x402: pays on 402, retries, returns the data",
  'const url = "https://vaultice.cloud/v1/demo/forecast";',
  "const res = await agent.fetch(url);",
  "",
  "await agent.stop();      // freeze all spending",
  "await agent.rotateKey(); // new key, same address",
];
const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
function tok(line) {
  if (!line) return [{ t: " ", c: "#ECECEF" }];
  const out = []; const re = /(\/\/.*$)|("[^"]*")|\b(import|from|const|await|async|new|return|require)\b|\b(\d+)\b|([A-Za-z_]\w*)(?=\()|([{}()\[\],;:.])/g;
  let last = 0, m;
  while ((m = re.exec(line))) {
    if (m.index > last) out.push({ t: line.slice(last, m.index), c: "#D6D6DA" });
    const c = m[1] ? "#6E6E74" : m[2] ? "#B8C4A8" : m[3] ? "#A9A9AF" : m[4] ? "#E8C48A" : m[5] ? "#FFFFFF" : "#6E6E74";
    out.push({ t: m[0], c }); last = m.index + m[0].length;
  }
  if (last < line.length) out.push({ t: line.slice(last), c: "#D6D6DA" });
  return out;
}
const codeHtml = CODE.map((l, i) => `<div style="white-space: pre; min-height: 1.7em; display: flex"><span style="width: 28px; flex: none; color: #3B3B40; text-align: right; margin-right: 16px; user-select: none">${i + 1}</span><span>${tok(l).map((s) => `<span style="color: ${s.c}">${esc(s.t)}</span>`).join("")}</span></div>`).join("\n\n");
repRe(/(<div style="padding: 18px; overflow-x: auto; font-family: 'JetBrains Mono', monospace; font-size: 13px; line-height: 1\.7">\n)[\s\S]*?(\n<\/div>\n<\/div>\n<\/div>)/, `$1\n${codeHtml}$2`);
repRe(/    const code = \[\n[\s\S]*?\n    \];\n/, `    const code = ${JSON.stringify(CODE.map((l) => [l, 1]))};\n`);
rep(">agent.ts<", ">agent.js<");
rep("Preview API, subject to change before launch.", `On npm: <a href="${LINKS.npm}" style="color: #C9C9CE; font-family: 'JetBrains Mono', monospace">npm i vaultice</a> · CLI: <span style="font-family: 'JetBrains Mono', monospace; color: #C9C9CE">npx vaultice help</span> · <a href="${LINKS.github}" style="color: #C9C9CE">source on GitHub</a>`);

// ---------- live spots
rep("<span style=\"font-family: 'JetBrains Mono', monospace; font-size: 12px; color: #A9A9AF; border: 1px solid #222225; border-radius: 999px; padding: 6px 12px; white-space: nowrap\">CA: Not launched</span>",
    "<span data-ca-text style=\"font-family: 'JetBrains Mono', monospace; font-size: 12px; color: #A9A9AF; border: 1px solid #222225; border-radius: 999px; padding: 6px 12px; white-space: nowrap\">CA: Not launched</span>");
rep('transition-delay: 0.3s">CA: Not launched · verify only from official channels</p>', 'transition-delay: 0.3s"><span data-ca-text>CA: Not launched</span> · verify only from official channels</p>');
rep('<div style="font-size: 12px; color: #8E8E94; font-family: Inter, sans-serif">Burned</div><div style="font-size: 22px">—</div>', '<div style="font-size: 12px; color: #8E8E94; font-family: Inter, sans-serif">Burned</div><div data-stat="burned" style="font-size: 22px">—</div>');
rep('<div style="font-size: 12px; color: #8E8E94; font-family: Inter, sans-serif">Paid to holders</div><div style="font-size: 22px">—</div>', '<div style="font-size: 12px; color: #8E8E94; font-family: Inter, sans-serif">Paid to holders</div><div data-stat="rewards" style="font-size: 22px">—</div>');
rep('Not launched. Counters will read straight from the contract after launch; none are shown before then.', '<span data-stat="note">Not launched. Counters will read straight from the contract after launch; none are shown before then.</span>');

// ---------- links
rep('<a href="#sdk" style="color: #8E8E94">SDK preview</a>', `<a href="#sdk" style="color: #8E8E94">SDK</a><a href="${LINKS.npm}" style="color: #8E8E94">npm · vaultice</a><a href="${LINKS.github}" style="color: #8E8E94">GitHub</a><a href="/proof" style="color: #8E8E94">Proof (live checks)</a><a href="/v1/demo" style="color: #8E8E94">x402 demo API</a>`);
rep("no live numbers are shown before launch.", "no live numbers are shown before launch. Contracts are tested, not audited: keep amounts small.");

// ---------- share card, canonical
rep('<meta name="theme-color" content="#000000">', `<meta name="theme-color" content="#000000">
<link rel="canonical" href="https://vaultice.cloud/">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Vaultice">
<meta property="og:title" content="Vaultice: post-quantum wallets for AI agents">
<meta property="og:description" content="Let your agents pay. Never let them drain you. ML-DSA-65 contract wallets with hard limits and a STOP button, paying over x402 on Robinhood Chain.">
<meta property="og:url" content="https://vaultice.cloud/">
<meta property="og:image" content="https://vaultice.cloud/og.jpg">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="Vaultice: post-quantum wallets for AI agents">
<meta name="twitter:description" content="ML-DSA-65 contract wallets with hard limits and a STOP button, paying over x402 on Robinhood Chain.">
<meta name="twitter:image" content="https://vaultice.cloud/og.jpg">`);

// ---------- nav: GitHub and npm next to the CA (desktop; the mobile menu keeps them in the footer)
const icon = (href, label, path) => `<a class="navl" href="${href}" target="_blank" rel="noopener" aria-label="${label}" title="${label}" style="display: inline-flex; align-items: center; justify-content: center; width: 34px; height: 34px; border: 1px solid #222225; border-radius: 999px; color: #A9A9AF">${path}</a>`;
const GH_SVG = '<svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor" aria-hidden="true"><path d="M12 .5a11.5 11.5 0 0 0-3.64 22.41c.58.1.79-.25.79-.56v-2c-3.2.7-3.88-1.37-3.88-1.37-.53-1.33-1.29-1.69-1.29-1.69-1.05-.72.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.77 2.71 1.26 3.37.96.1-.75.4-1.26.73-1.55-2.55-.29-5.24-1.28-5.24-5.69 0-1.26.45-2.29 1.19-3.09-.12-.29-.52-1.46.11-3.05 0 0 .97-.31 3.17 1.18a11 11 0 0 1 5.78 0c2.2-1.49 3.17-1.18 3.17-1.18.63 1.59.23 2.76.11 3.05.74.8 1.19 1.83 1.19 3.09 0 4.42-2.7 5.39-5.26 5.68.41.36.78 1.06.78 2.14v3.17c0 .31.21.67.8.56A11.5 11.5 0 0 0 12 .5z"/></svg>';
const NPM_SVG = '<span style="font: 700 11px/1 JetBrains Mono, monospace; letter-spacing: 0.02em">npm</span>';
repRe(/(<span data-ca-text style="font-family: 'JetBrains Mono', monospace; font-size: 12px; color: #A9A9AF; border: 1px solid #222225; border-radius: 999px; padding: 6px 12px; white-space: nowrap">CA: Not launched<\/span>)/,
  `<span style="display: inline-flex; gap: 8px; align-items: center">${icon(LINKS.github, "Source on GitHub", GH_SVG)}${icon(LINKS.npm, "npm package vaultice", NPM_SVG)}$1</span>`);

// ---------- x402 terminal: the real demo instead of a made-up API
rep(`{ p: '$', t: 'agent.fetch("https://api.example.com/forecast")', c: '#ECECEF' },`, `{ p: '$', t: 'agent.fetch("https://vaultice.cloud/v1/demo/forecast")', c: '#ECECEF' },`);
rep(`{ p: ' ', t: 'price 0.02 USDG · network robinhood-chain', c: '#8E8E94' },`, `{ p: ' ', t: 'price 0.001 USDG · scheme vaultice-exact · robinhood', c: '#8E8E94' },`);
rep(`{ p: ' ', t: 'payTo 0x7a3…c91 · expires 60s', c: '#8E8E94' },`, `{ p: ' ', t: 'payTo + ref bound to this request · expires 600s', c: '#8E8E94' },`);
rep(`{ p: '→', t: 'GET /forecast', c: '#8E8E94' },`, `{ p: '→', t: 'GET /v1/demo/forecast', c: '#8E8E94' },`);
rep(`{ p: '→', t: 'GET /forecast   X-PAYMENT: eyJzY2hlbWUi…', c: '#8E8E94' },`, `{ p: '→', t: 'GET /v1/demo/forecast  X-PAYMENT: eyJ4NDAy…', c: '#8E8E94' },`);
rep(`{ p: '·', t: 'receipt queued → hourly batch 15:00 UTC', c: '#8E8E94' }`, `{ p: '·', t: 'Paid event on chain → hourly receipt root', c: '#8E8E94' }`);
rep(`d.style.cssText = 'display: flex; gap: 12px; white-space: pre';`, `d.style.cssText = 'display: flex; gap: 12px; white-space: pre-wrap; word-break: break-all';`);

// ---------- live section: real numbers from the contracts and a button that calls the demo API
const STAR = '<svg aria-hidden="true" class="eb" viewBox="0 0 24 24" style="width: 11px; height: 11px"><path d="M12 0C12.8 7 17 11.2 24 12C17 12.8 12.8 17 12 24C11.2 17 7 12.8 0 12C7 11.2 11.2 7 12 0Z" fill="currentColor"></path></svg>';
const stat = (k, label, d, hint) => `<div class="card rv" style="background: #0A0A0B; border: 1px solid #1B1B1E; border-radius: 18px; padding: 24px 26px; transition-delay: ${d}s"><div style="font-size: 13px; color: #8E8E94">${label}</div><div data-live="${k}" style="margin-top: 10px; font: 600 30px/1.1 Inter, sans-serif; letter-spacing: -0.02em; color: #ECECEF">—</div><div data-live-hint="${k}" style="margin-top: 8px; font: 500 12px 'JetBrains Mono', monospace; color: #5B5B61">${hint}</div></div>`;
const LIVE_SECTION = `<div class="dv" aria-hidden="true"><div class="bl"></div><div class="gl"></div><svg class="st" viewBox="0 0 48 24" aria-hidden="true"><path d="M24 0C24.6 9 28 11.4 48 12C28 12.6 24.6 15 24 24C23.4 15 20 12.6 0 12C20 11.4 23.4 9 24 0Z" fill="url(#dvg)"></path></svg></div>
<section id="live" class="sec" style="padding: 112px 0; position: relative; overflow: hidden">
<div class="wrap">
<div class="rv" style="display: flex; align-items: center; gap: 8px; margin: 0 0 12px; font-size: 14px; color: #DEDEE2; font-weight: 500">${STAR}Live on Robinhood Chain</div>
<h2 class="h2 rv" style="margin: 0 0 16px; font-size: 44px; line-height: 1.08; letter-spacing: -0.03em; font-weight: 600; max-width: 760px; transition-delay: 0.08s">Every number here is read from the contracts.</h2>
<p class="rv" style="margin: 0 0 40px; color: #A9A9AF; max-width: 640px; transition-delay: 0.14s">Refreshed every 15 seconds from Robinhood Chain. Nothing is typed in by hand; a dash means the contract behind it is not deployed yet.</p>
<div class="g3" style="display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 16px">
${stat("wallets", "Agent wallets", 0, "counts from the factory deploy")}${stat("payments", "Agent payments", 0.05, "every Paid event on chain")}${stat("volume", "Paid by agents (USDG)", 0.1, "sum of agent payments")}${stat("fees", "Fees to the engine (USDG)", 0.15, "fills in after the token launch")}${stat("burned", "Tokens burned", 0.2, "fills in after the token launch")}${stat("rewards", "Paid to holders (USDG)", 0.25, "fills in after the token launch")}
</div>
<div class="rv" style="margin-top: 16px; display: flex; align-items: center; gap: 8px; font: 500 12px 'JetBrains Mono', monospace; color: #8E8E94"><span data-live-dot style="width: 7px; height: 7px; border-radius: 50%; background: #5B5B61"></span><span data-live-when>connecting to Robinhood Chain…</span></div>
<div data-agent-last class="rv" style="margin-top: 10px; font: 500 12px/1.6 'JetBrains Mono', monospace; color: #8E8E94">Live demo agent: pays this site's x402 API on mainnet every 6 hours once the factory is deployed.</div>
<div class="card rv" style="margin-top: 40px; background: #060607; border: 1px solid #1B1B1E; border-radius: 18px; overflow: hidden">
<div style="display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 12px; padding: 18px 20px; border-bottom: 1px solid #141416">
<div><div style="font-weight: 600; font-size: 17px">Try the x402 demo API</div><div style="font-size: 13px; color: #8E8E94; margin-top: 4px">A real paid endpoint: 0.001 USDG per call, payable only by a Vaultice wallet.</div></div>
<button data-demo-run class="btn-g" style="min-height: 40px; padding: 0 16px; border-radius: 10px; border: 1px solid #29292D; background: transparent; color: #ECECEF; font-size: 14px; cursor: pointer">Send GET /v1/demo/forecast</button>
</div>
<pre data-demo-out style="margin: 0; padding: 18px 20px; min-height: 120px; font: 13px/1.7 'JetBrains Mono', monospace; color: #A9A9AF; white-space: pre-wrap; word-break: break-all">$ curl -i https://vaultice.cloud/v1/demo/forecast\n<span style="color: #5B5B61">press the button to send it from your browser</span></pre>
</div>
</div>
</section>
`;
repRe(/(<div class="dv" aria-hidden="true">[^\n]*\n<section id="proof")/, LIVE_SECTION + "$1");
rep("@media(max-width:900px){.g2,.g3,.g6{grid-template-columns:minmax(0,1fr)}", "@media(max-width:900px){#live .g3{grid-template-columns:repeat(2,minmax(0,1fr))!important}.g2,.g3,.g6{grid-template-columns:minmax(0,1fr)}");

// ---------- live data script
rep("</body>", '<script src="/live.js" defer></script>\n</body>');

fs.mkdirSync(new URL("./public/", import.meta.url), { recursive: true });
// X account: icon button next to GitHub in the nav, and a footer link.
const XURL = "https://x.com/vaulticecloud";
rep('<a class="navl" href="' + LINKS.github + '"', '<a class="navl" href="' + XURL + '" target="_blank" rel="noopener" aria-label="Vaultice on X" title="Vaultice on X" style="display: inline-flex; align-items: center; justify-content: center; width: 34px; height: 34px; border: 1px solid #222225; border-radius: 999px; color: #A9A9AF"><svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor" aria-hidden="true"><path d="M18.24 2.25h3.31l-7.23 8.26 8.5 11.24h-6.65l-5.21-6.82-5.97 6.82H1.68l7.73-8.84L1.25 2.25h6.83l4.71 6.23zm-1.16 17.52h1.83L7.08 4.13H5.12z"/></svg></a><a class="navl" href="' + LINKS.github + '"');
rep('<a href="/proof" style="color: #8E8E94">Proof (live checks)</a>', '<a href="/proof" style="color: #8E8E94">Proof (live checks)</a><a href="' + XURL + '" target="_blank" rel="noopener" style="color: #8E8E94">X · @vaulticecloud</a>');
// Desktop app download page (public/download/): desktop nav, mobile menu and footer.
rep('<a href="#proof" class="nav-a" style="position: relative; padding: 8px 11px; border-radius: 8px; color: #8E8E94; background: transparent; transition: color .4s, background .4s">Proof</a>', '<a href="#proof" class="nav-a" style="position: relative; padding: 8px 11px; border-radius: 8px; color: #8E8E94; background: transparent; transition: color .4s, background .4s">Proof</a><a href="/download/" class="nav-dl" style="position: relative; padding: 8px 11px; border-radius: 8px; color: #ECECEF; background: transparent; transition: color .4s, background .4s">Download</a>');
rep('<a href="#proof" data-on-click="closeMenu" style="padding: 12px 0; border-bottom: 1px solid #141416; font-size: 16px; color: #C9C9CE">Proof</a>', '<a href="#proof" data-on-click="closeMenu" style="padding: 12px 0; border-bottom: 1px solid #141416; font-size: 16px; color: #C9C9CE">Proof</a><a href="/download/" style="padding: 12px 0; border-bottom: 1px solid #141416; font-size: 16px; color: #C9C9CE">Download the desktop app</a>');
rep('<a href="#sdk" style="color: #8E8E94">SDK</a>', '<a href="#sdk" style="color: #8E8E94">SDK</a><a href="/download/" style="color: #8E8E94">Desktop app</a>');
h = h.replace("document.querySelectorAll('.nav-a').forEach((el, i) => { const n = V.navItems[i]; el.style", "document.querySelectorAll('.nav-a').forEach((el, i) => { const n = V.navItems[i]; if (!n) return; el.style");
// Desktop app section in the page body, between SDK and Live, so visitors who scroll see the download too.
const dlBtn = (os, label, primary) => `<a href="/download/#${os}" class="dl-os" style="display: inline-flex; align-items: center; justify-content: center; min-width: 168px; padding: 14px 22px; border-radius: 12px; font-weight: 600; font-size: 15px; text-decoration: none; ${primary ? "background: linear-gradient(180deg,#FFFFFF,#CFCFD4); color: #0A0A0B" : "background: #0B0B0C; color: #ECECEF; border: 1px solid #26262A"}">${label}</a>`;
const DESKTOP_SECTION = `<div class="dv" aria-hidden="true"><div class="bl"></div><div class="gl"></div><svg class="st" viewBox="0 0 48 24" aria-hidden="true"><path d="M24 0C24.6 9 28 11.4 48 12C28 12.6 24.6 15 24 24C23.4 15 20 12.6 0 12C20 11.4 23.4 9 24 0Z" fill="url(#dvg)"></path></svg></div>
<section id="desktop" class="sec" style="padding: 112px 0; position: relative; overflow: hidden">
<div class="wrap" style="text-align: center">
<div class="rv" style="display: inline-flex; align-items: center; gap: 8px; margin: 0 0 12px; font-size: 14px; color: #DEDEE2; font-weight: 500">${STAR}Vaultice Desktop</div>
<h2 class="h2 rv" style="margin: 0 auto 16px; font-size: 44px; line-height: 1.08; letter-spacing: -0.03em; font-weight: 600; max-width: 760px; transition-delay: 0.08s">Your agents' wallets, on your desktop.</h2>
<p class="rv" style="margin: 0 auto 36px; color: #A9A9AF; max-width: 640px; transition-delay: 0.14s">Create agent wallets, set daily limits and per-payment caps, keep a whitelist and press STOP in one click. Agent keys are made and encrypted on your computer; your owner key stays in your own browser wallet.</p>
<div class="rv" style="display: flex; flex-wrap: wrap; justify-content: center; gap: 12px; transition-delay: 0.2s">${dlBtn("win", "Windows", true)}${dlBtn("mac", "macOS", false)}${dlBtn("linux", "Linux", false)}</div>
<div class="rv" style="margin-top: 18px; font: 500 12px 'JetBrains Mono', monospace; color: #8E8E94; transition-delay: 0.24s">Free and open source · SHA-256 checksums on the <a href="/download/" style="color: #C9C9CE">download page</a></div>
</div>
</section>
`;
repRe(/(<div class="dv" aria-hidden="true">[^\n]*\n<section id="live")/, DESKTOP_SECTION + "$1");
fs.writeFileSync(OUT, h);
console.log("built public/index.html", (h.length / 1024).toFixed(0) + " KB");
