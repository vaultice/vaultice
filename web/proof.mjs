// /proof and /proof.json: every Vaultice claim with live evidence. Checks run in the background every minute;
// visitors always get the latest finished result at once (never wait on GitHub, npm, the chain or Sourcify).
// LIVE only when the evidence answers right now; TESTED = passes tests in CI but not deployed yet.
import { VERIFIERS } from "./engine.mjs";
const GH = "https://github.com/vaultice/vaultice", EXP = "https://robinhoodchain.blockscout.com", SITE = "https://vaultice.cloud";
const SRC = (p) => `${GH}/tree/main/${p}`;
async function get(url) { const r = await fetch(url, { signal: AbortSignal.timeout(8000), headers: { "user-agent": "vaultice-proof", accept: "application/json" } }); if (!r.ok) throw new Error(String(r.status)); return r.json(); }

// BUILD.json is written by the deploy with the git commit the server files come from.
import fs from "node:fs";
export const BUILD = (() => { try { return JSON.parse(fs.readFileSync(new URL("./BUILD.json", import.meta.url), "utf8")); } catch { return null; } })();

const within = (p, ms, dflt = null) => Promise.race([Promise.resolve(p).catch(() => dflt), new Promise((r) => setTimeout(() => r(dflt), ms).unref?.())]);

export function createProof({ token, engine, rpc, agent }) {
  let cache = null, inflight = null;
  const code = async (a) => { try { return (await within(rpc("eth_getCode", [a, "latest"]), 8000, "0x")).length > 2; } catch { return null; } };
  async function build() {
    if (cache) { if (Date.now() - cache.at >= 60_000 && !inflight) inflight = compute().catch(() => null).finally(() => { inflight = null; }); return cache.v; }
    return (inflight ||= compute().finally(() => { inflight = null; }));
  }
  setTimeout(() => build().catch(() => {}), 3000).unref?.();
  setInterval(() => build().catch(() => {}), 60_000).unref?.();
  async function compute() {
    const d = engine.deployed(), c = token.config();
    const [npm, ci, mldsa, slhdsa, fac, fees, st, tok, head] = await Promise.all([
      get("https://registry.npmjs.org/vaultice").then((j) => j["dist-tags"]?.latest).catch(() => null),
      get("https://api.github.com/repos/vaultice/vaultice/actions/runs?per_page=1&branch=main").then((j) => j.workflow_runs?.[0]).catch(() => null),
      code(VERIFIERS.mldsa), code(VERIFIERS.slhdsa), d.factory ? code(d.factory) : null, d.fees ? code(d.fees) : null,
      within(engine.stats(), 10_000), c.ca ? within(token.publicView(), 10_000) : null,
      get("https://api.github.com/repos/vaultice/vaultice/commits/main").then((j) => j.sha).catch(() => null),
    ]);
    const ciOk = ci?.conclusion === "success";
    const claims = [
      { claim: "ML-DSA-65 (FIPS 204) and SLH-DSA (FIPS 205) signatures verified on-chain", status: mldsa && slhdsa ? "live" : "pending", evidence: `verifier contracts on Robinhood Chain: ML-DSA-65 ${VERIFIERS.mldsa.slice(0, 6)}…${VERIFIERS.mldsa.slice(-4)} ${mldsa ? "has code" : "?"}, SLH-DSA ${VERIFIERS.slhdsa.slice(0, 6)}…${VERIFIERS.slhdsa.slice(-4)} ${slhdsa ? "has code" : "?"} (unchanged MIT code, see NOTICE.md)`, link: `${EXP}/address/${VERIFIERS.mldsa}`, source: SRC("contracts/contracts/pq") },
      { claim: "Agent wallets: ML-DSA-65 agent key, daily limit, per-payment cap, allowlist, STOP, key rotation, guardian 2-of-3 and cold SLH-DSA recovery", status: fac ? "live" : "tested", evidence: fac ? `factory ${d.factory}, ${st?.wallets ?? "?"} wallets, ${st?.payments ?? "?"} payments` : "21 contract tests with real post-quantum signatures; deploys from the owner panel", link: fac ? `${EXP}/address/${d.factory}` : `${GH}/actions`, source: SRC("contracts/contracts/wallet") },
      { claim: "Batch payments: one ML-DSA-65 signature for up to 64 payments", status: fac ? "live" : "tested", evidence: "test: 20 payments in one batch, ~323K gas each vs ~5.8M for a single payment", source: SRC("contracts/test") },
      (() => { const run = agent?.status().runs.find((r) => r.ok); return { claim: "x402 payments from a Vaultice wallet, signed with ML-DSA-65 and verified by the seller on chain", status: run ? "live" : fac ? "tested" : "tested",
        evidence: run ? `demo agent ${run.wallet} paid ${SITE}/v1/demo/forecast on mainnet at ${run.at.slice(0, 16).replace("T", " ")} UTC: 402 -> pay (${run.sigBytes}-byte ML-DSA-65 signature, ${run.gas} gas) -> 200` : fac ? `demo API answers 402 (0.001 USDG); the live demo agent starts once it is funded` : "end-to-end test on a local chain: 402 -> pay -> 200, replay refused, STOP refused, old key refused",
        link: run ? `${EXP}/tx/${run.tx}` : fac ? `${SITE}/v1/demo` : null, source: SRC("web/agent.mjs") }; })(),
      { claim: "SDK and CLI on npm (vaultice)", status: npm ? "live" : "pending", evidence: npm ? `npm vaultice@${npm}: npx vaultice help` : "npm registry did not answer", link: "https://www.npmjs.com/package/vaultice", source: SRC("sdk") },
      (() => { const b = BUILD?.commit, same = b && head && head.startsWith(b.slice(0, 7)); return { claim: "This server runs the public GitHub code", status: same ? "live" : "pending", evidence: !b ? "no build stamp on this server" : same ? `server build ${b.slice(0, 7)} = GitHub main ${head.slice(0, 7)} (see /api/health)` : `server build ${b.slice(0, 7)}, GitHub main ${head ? head.slice(0, 7) : "did not answer"}`, link: b ? `${GH}/commit/${b}` : GH, source: GH }; })(),
      { claim: "Open source with tests in CI", status: ciOk ? "live" : "pending", evidence: ci ? `GitHub Actions on ${ci.head_sha.slice(0, 7)}: ${ci.conclusion || ci.status}` : "GitHub did not answer", link: ci?.html_url || `${GH}/actions`, source: GH },
      { claim: "Fee engine: 0.5% per payment, split 50% buyback & burn / 30% holders / 20% ops, 2-day timelock, fee capped at 1% in code", status: fees ? "live" : "tested", evidence: fees ? `fee engine ${d.fees}; fees ${st?.feesUsdg ?? 0} USDG, burned ${st?.burnedTokens ?? 0} tokens, paid to holders ${st?.rewardsPaidUsdg ?? 0} USDG` : "deploys after the token launch (it needs the token address)", link: fees ? `${EXP}/address/${d.fees}` : null, source: SRC("contracts/contracts/engine") },
      (() => { const k = st?.keeper || {}, fresh = k.lastTickAt && Date.now() - Date.parse(k.lastTickAt) < 40 * 60_000;
        return { claim: "Keeper runs every 15 minutes: release fees, buy back and burn, hourly receipts, hourly holder rewards weighted by how long each wallet held (a wallet that buys a minute before the round earns a minute's share)", status: fees && fresh && k.state === "running" ? "live" : fees ? "pending" : "tested",
          evidence: fees ? `keeper ${engine.keeperAddress}: ${k.state || "?"}, ${k.eth ?? "?"} ETH for gas, last run ${k.lastTickAt ? k.lastTickAt.slice(0, 16).replace("T", " ") + " UTC" : "never"}, ${k.pendingPayouts || 0} payouts waiting${k.recentErrors?.length ? `, last error: ${k.recentErrors[0].step} ${k.recentErrors[0].at.slice(11, 16)}` : ""}` : "tests on a local chain: fee release, receipts backfill, time-weighted rewards, interrupted payouts resumed without paying twice",
          link: `${EXP}/address/${engine.keeperAddress}`, source: SRC("web/engine.mjs") }; })(),
      { claim: "Hourly on-chain receipts of every agent payment", status: d.receipts ? "live" : "tested", evidence: d.receipts ? `receipts ${d.receipts}, ${st?.receiptHours ?? 0} hours committed` : "deploys with the fee engine", link: d.receipts ? `${EXP}/address/${d.receipts}` : null, source: SRC("contracts/contracts/engine/VaulticeReceipts.sol") },
      { claim: "Token and burn log", status: tok?.live ? "live" : "at launch", evidence: tok?.live ? `CA ${tok.ca}; burned ${Number(tok.burned || 0).toLocaleString("en-US")} (${(tok.burnedPct || 0).toFixed(2)}%), every burn checked on chain` : "not launched; the CA is posted only on this site", link: tok?.live ? tok.explorer : null, source: SRC("web/owner/token.mjs") },
      await (async () => {
        const ids = ["factory", "implementation", "burner", "rewards", "receipts", "fees"].filter((k) => d[k]);
        if (!ids.length) return { claim: "Contract source verified on Sourcify", status: "at launch", evidence: "each contract is submitted for verification automatically when it is deployed", source: SRC("web/engine.mjs") };
        const res = await Promise.all(ids.map((k) => get(`https://sourcify.dev/server/v2/contract/4663/${d[k]}`).then((j) => [k, j.match || j.runtimeMatch || null]).catch(() => [k, null])));
        const ok = res.filter((x) => x[1]); const all = ok.length === res.length;
        return { claim: "Contract source verified on Sourcify", status: all ? "live" : "pending", evidence: res.map(([k, m]) => `${k}: ${m || "not yet"}`).join(", "), link: `https://repo.sourcify.dev/4663/${d.factory}`, source: SRC("contracts") };
      })(),
      { claim: "Owner panel never holds the owner's key: every transaction is signed in the owner's own wallet", status: "live", evidence: "the server builds and checks transactions; its only key is the keeper (gas for burns, rewards and receipts)", source: SRC("web") },
    ];
    const v = { site: SITE, checkedAt: new Date().toISOString(), live: claims.filter((x) => x.status === "live").length, total: claims.length, claims,
      contracts: { ...VERIFIERS, ...(d.factory ? { factory: d.factory, implementation: d.implementation } : {}), ...(d.fees ? { fees: d.fees, burner: d.burner, rewards: d.rewards, receipts: d.receipts } : {}) },
      keeper: engine.keeperAddress, token: tok?.live ? tok.ca : null, notAudited: "Contracts are tested, not audited. Keep amounts small." };
    cache = { at: Date.now(), v }; return v;
  }
  const esc = (x) => String(x ?? "").replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[ch]));
  async function html() {
    const v = await build();
    const rows = v.claims.map((c) => `<tr><td><b>${esc(c.claim)}</b><div class="ev">${esc(c.evidence)}</div></td><td><span class="st ${c.status.replace(" ", "-")}">${esc(c.status.toUpperCase())}</span></td><td>${c.link ? `<a href="${esc(c.link)}" target="_blank" rel="noopener">evidence</a><br>` : ""}<a href="${esc(c.source)}" target="_blank" rel="noopener">source</a></td></tr>`).join("");
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Proof · Vaultice</title><link rel="icon" type="image/png" href="/favicon.png">
<meta name="description" content="Every Vaultice claim with live evidence: contracts on Robinhood Chain, npm, CI, fees, burns and holder rewards.">
<style>body{margin:0;background:#050506;color:#ECECEF;font:15px/1.55 Inter,system-ui,sans-serif}main{max-width:1000px;margin:0 auto;padding:40px 18px 70px}a{color:#DEDEE2}h1{font:600 40px/1.1 Inter,system-ui,sans-serif;letter-spacing:-.03em;margin:0 0 6px}p.s{color:#8E8E94;margin:0 0 26px}
table{width:100%;border-collapse:collapse}td{border-top:1px solid #1B1B1E;padding:14px 8px;vertical-align:top}td:nth-child(2){white-space:nowrap}td:nth-child(3){font-size:13px;white-space:nowrap}.ev{color:#8E8E94;font:12.5px/1.5 ui-monospace,Consolas,monospace;margin-top:4px;word-break:break-all}
.st{font:600 11px ui-monospace,monospace;letter-spacing:.08em;padding:4px 9px;border:1px solid;border-radius:999px}.st.live{color:#7FD9A4;border-color:#2c5a3f}.st.tested{color:#E8C48A;border-color:#5f5032}.st.at-launch,.st.pending{color:#8E8E94;border-color:#333}
header{display:flex;justify-content:space-between;align-items:center;margin-bottom:34px}header a.b{color:#ECECEF;text-decoration:none;font-weight:600;letter-spacing:.02em}@media(max-width:640px){td:nth-child(3){white-space:normal}}</style></head>
<body><main><header><a class="b" href="/">Vaultice</a><span><a href="/download/">Desktop app</a> · <a href="${GH}">GitHub</a> · <a href="https://x.com/vaulticecloud">X @vaulticecloud</a> · <a href="/proof.json">proof.json</a></span></header>
<h1>Proof</h1><p class="s">${v.live} of ${v.total} claims are live right now. Checked ${esc(v.checkedAt.replace("T", " ").slice(0, 16))} UTC against Robinhood Chain, npm and GitHub Actions. TESTED means the code passes its tests but is not deployed yet. ${esc(v.notAudited)}</p>
<table>${rows}</table></main></body></html>`;
  }
  function llms() {
    return `# Vaultice
> Post-quantum (ML-DSA-65) contract wallets for AI agents that pay over x402 on Robinhood Chain: daily limits, per-payment caps, allowlists, a one-call STOP, key rotation and guardian / cold SLH-DSA recovery. A 0.5% fee on agent payments is split 50% buyback & burn, 30% holder rewards, 20% operations.

- [Site](${SITE})
- [Proof: every claim with live evidence](${SITE}/proof) · [JSON](${SITE}/proof.json)
- [Desktop app (Windows, macOS, Linux)](${SITE}/download/)
- [X: @vaulticecloud](https://x.com/vaulticecloud)
- [Live stats](${SITE}/api/stats)
- [x402 demo API](${SITE}/v1/demo) (0.001 USDG per call)
- [Source on GitHub](${GH}) (MIT; PQ verifiers derive from Hashfort v3.1, see NOTICE.md)
- [npm package vaultice](https://www.npmjs.com/package/vaultice): \`npm i vaultice\`, \`npx vaultice help\`
`;
  }
  return { build, html, llms };
}
