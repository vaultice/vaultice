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
  "const vault = await Vaultice.connect({ signer, factory }); // owner wallet",
  "const agentKey = generateAgentKey();         // ML-DSA-65 hot key",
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
  'const res = await agent.fetch("https://vaultice.cloud/v1/demo/forecast");',
  "",
  "await agent.stop();       // freeze all spending",
  "await agent.rotateKey();  // new ML-DSA key, same address",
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

// ---------- live data script
rep("</body>", '<script src="/live.js" defer></script>\n</body>');

fs.mkdirSync(new URL("./public/", import.meta.url), { recursive: true });
fs.writeFileSync(OUT, h);
console.log("built public/index.html", (h.length / 1024).toFixed(0) + " KB");
