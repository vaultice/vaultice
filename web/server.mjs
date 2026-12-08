// Vaultice site server.
//   /                      the site (public/index.html, built from the user's template by build.mjs)
//   GET  /api/stats        live numbers read from the contracts (wallets, payments, fees, burned, holder rewards)
//   GET  /api/token        the CA, burned supply and burn log (checked on chain)
//   GET  /v1/demo          the x402 demo: how to pay it
//   GET  /v1/demo/forecast 402 Payment Required (0.001 USDG) -> paid by a Vaultice wallet -> 200 with data
//   /proof, /proof.json, /llms.txt   every claim with live evidence
//   /owner-<key> + /api/panel/*      private owner panel: post the CA, deploy the contracts, buy back & burn, dev burn.
//                                    Every transaction is signed in the owner's own wallet; the server only builds and checks.
import http from "node:http";
import crypto from "node:crypto";
import zlib from "node:zlib";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";
import { createToken } from "./owner/token.mjs";
import { createEngine, USDG, VERIFIERS } from "./engine.mjs";
import { createProof, BUILD } from "./proof.mjs";
import { createAgent } from "./agent.mjs";

const DIR = path.dirname(fileURLToPath(import.meta.url));
const PUB = path.join(DIR, "public");
const PORT = +process.env.PORT || 5640;
const TYPES = { ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".json": "application/json", ".webp": "image/webp", ".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml", ".ico": "image/x-icon", ".txt": "text/plain; charset=utf-8", ".mp4": "video/mp4", ".webm": "video/webm" };
const HEADERS = {
  "x-content-type-options": "nosniff", "referrer-policy": "strict-origin-when-cross-origin", "x-frame-options": "DENY",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
  "content-security-policy": "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; script-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
};
const json = (res, code, body, extra = {}) => { res.writeHead(code, { ...HEADERS, "content-type": "application/json", "cache-control": "no-store", ...extra }); res.end(JSON.stringify(body, (k, v) => (typeof v === "bigint" ? v.toString() : v))); };
const fail = (msg, status = 400) => Object.assign(new Error(msg), { status });

// per-IP rate limit for the API (60 / minute)
const hits = new Map();
const limited = (ip) => { const now = Date.now(), h = (hits.get(ip) || []).filter((t) => now - t < 60_000); h.push(now); hits.set(ip, h); return h.length > 60; };
setInterval(() => { const now = Date.now(); for (const [k, v] of hits) if (!v.some((t) => now - t < 60_000)) hits.delete(k); }, 60_000).unref();

const DATA = process.env.DATA_DIR || path.join(DIR, ".data");
fs.mkdirSync(DATA, { recursive: true, mode: 0o700 });
const token = createToken({ dataDir: DATA });
const art = JSON.parse(fs.readFileSync(path.join(DIR, "owner", "artifacts.json"), "utf8"));
const engine = createEngine({ dataDir: DATA, provider: token.provider, token, art });
const rpc = (m, p) => token.provider.send(m, p);
const agent = createAgent({ dataDir: DATA, provider: token.provider, engine, art, usdg: USDG, keeperKey: engine.keeperKey() });
const proof = createProof({ token, engine, rpc, agent });

// ---------- owner sign-in (as in the Crusader / Shikigami panels)
const COOKIE = "vx_s", nonces = new Map();
const SESS_FILE = path.join(DATA, "sessions.json");
const sessions = new Map(Object.entries((() => { try { return JSON.parse(fs.readFileSync(SESS_FILE, "utf8")); } catch { return {}; } })()));
const saveSessions = () => { const now = Date.now(), o = {}; for (const [k, v] of sessions) if (v.exp > now) o[k] = v; const t = SESS_FILE + ".tmp"; fs.writeFileSync(t, JSON.stringify(o), { mode: 0o600 }); fs.renameSync(t, SESS_FILE); };
const sha = (t) => crypto.createHash("sha256").update(t).digest("hex");
function nonce(wallet) {
  if (!/^0x[0-9a-fA-F]{40}$/.test(String(wallet || ""))) throw fail("Connect a wallet first.");
  const n = crypto.randomBytes(16).toString("hex"), w = wallet.toLowerCase();
  const message = `Vaultice owner panel\n\nSign to sign in. This is free and sends nothing.\n\nWallet: ${w}\nNonce: ${n}`;
  for (const [k, v] of nonces) if (v.exp < Date.now()) nonces.delete(k);
  nonces.set(n, { w, message, exp: Date.now() + 5 * 60_000 });
  return { nonce: n, message };
}
function verify(wallet, n, sig) {
  const r = nonces.get(String(n)); nonces.delete(String(n));
  if (!r || r.exp < Date.now() || r.w !== String(wallet).toLowerCase()) throw fail("Sign-in expired. Try again.", 401);
  let who; try { who = ethers.verifyMessage(r.message, String(sig)).toLowerCase(); } catch { who = ""; }
  if (who !== r.w) throw fail("That signature is not from this wallet.", 401);
  const t = crypto.randomBytes(32).toString("hex"); sessions.set(sha(t), { w: who, exp: Date.now() + 30 * 864e5 }); saveSessions();
  return t;
}
// VAULTICE_OWNER_WALLETS (comma-separated) is the allowlist; without it the first wallet that signs in on the private
// panel address becomes the owner (DATA/panel-owner.json) and every other wallet is refused.
const OWNER_FILE = path.join(DATA, "panel-owner.json");
const isW = (a) => /^0x[0-9a-f]{40}$/.test(a);
const envOwners = () => (process.env.VAULTICE_OWNER_WALLETS || "").split(",").map((x) => x.trim().toLowerCase()).filter(isW);
const savedOwner = () => { try { const o = JSON.parse(fs.readFileSync(OWNER_FILE, "utf8")).wallet; return isW(o) ? o : null; } catch { return null; } };
const ownerList = () => { const e = envOwners(); if (e.length) return e; const x = savedOwner(); return x ? [x] : []; };
function panelOwner(wallet, keyOk) {
  if (!keyOk || !wallet) return false;
  const list = ownerList(); if (list.length) return list.includes(wallet);
  const t = OWNER_FILE + ".tmp"; fs.writeFileSync(t, JSON.stringify({ wallet, at: new Date().toISOString() }), { mode: 0o600 }); fs.renameSync(t, OWNER_FILE);
  console.log(`panel owner set to ${wallet}`); return true;
}
const tokenOf = (req) => (new RegExp(`(?:^|;\\s*)${COOKIE}=([0-9a-f]{64})`).exec(req.headers.cookie || "") || [])[1];
const who = (req) => { const t = tokenOf(req), x = t && sessions.get(sha(t)); return x && x.exp > Date.now() ? x.w : null; };
const body = (req) => new Promise((ok, no) => { let d = ""; req.on("data", (c) => { d += c; if (d.length > 16384) { no(fail("Request too large.", 413)); req.destroy(); } }); req.on("end", () => { try { ok(d ? JSON.parse(d) : {}); } catch { no(fail("Bad JSON.")); } }); req.on("error", no); });
const PANEL_CSP = HEADERS["content-security-policy"].replace("connect-src 'self'", "connect-src 'self' https://rpc.mainnet.chain.robinhood.com");

// Latest desktop release (tags desktop-v*) from GitHub, cached 10 minutes. The download page reads this.
let deskCache = { at: 0, v: null };
async function desktopRelease() {
  if (deskCache.v && Date.now() - deskCache.at < 600_000) return deskCache.v;
  try {
    const r = await fetch("https://api.github.com/repos/vaultice/vaultice/releases?per_page=30", { headers: { accept: "application/vnd.github+json", "user-agent": "vaultice-site" }, signal: AbortSignal.timeout(10_000) });
    const list = await r.json();
    const rel = Array.isArray(list) ? list.find((x) => x.tag_name.startsWith("desktop-v") && !x.draft && !x.prerelease) : null;
    const v = rel ? { version: rel.tag_name.slice("desktop-v".length), page: rel.html_url, published: rel.published_at,
      assets: rel.assets.filter((a) => !/.(blockmap|yml|yaml)$/.test(a.name)).map((a) => ({ name: a.name, url: a.browser_download_url, size: a.size, sha256: a.digest ? a.digest.replace(/^sha256:/, "") : null })) } : { version: null };
    deskCache = { at: Date.now(), v };
  } catch (e) { if (!deskCache.v) return { version: null, error: "GitHub unreachable" }; }
  return deskCache.v;
}

async function api(req, res, url) {
  const k = `${req.method} ${url.pathname}`;
  if (k === "GET /api/desktop") return json(res, 200, await desktopRelease());
  if (k === "GET /api/token" || k === "GET /api/burns") return json(res, 200, await token.publicView().catch(() => ({ live: false })));
  if (k === "GET /api/stats") return json(res, 200, { ...(await engine.stats().catch(() => ({ deployed: null }))), token: await token.publicView().catch(() => ({ live: false })), rewards: engine.rewardLog().slice(0, 10), demoAgent: agent.status() });
  if (k === "GET /api/health") return json(res, 200, { ok: true, commit: BUILD?.commit || null, builtAt: BUILD?.at || null, source: "https://github.com/vaultice/vaultice" });
  // the site's "Try the x402 demo" button: sends the real request to /v1/demo/forecast and returns what it answered
  if (k === "GET /api/demo-probe") {
    const r = await fetch(`http://127.0.0.1:${PORT}/v1/demo/forecast`, { signal: AbortSignal.timeout(10000), headers: { "x-forwarded-for": "probe" } });
    return json(res, 200, { status: r.status, statusText: r.statusText, body: await r.json().catch(() => null) });
  }
  if (k === "POST /api/auth/nonce") { const b = await body(req); return json(res, 200, nonce(b.wallet)); }
  if (k === "POST /api/auth/verify") { const b = await body(req), t = verify(b.wallet, b.nonce, b.signature); res.setHeader("set-cookie", `${COOKIE}=${t}; Path=/; Max-Age=${30 * 86400}; HttpOnly; SameSite=Strict${req.headers["x-forwarded-proto"] === "https" ? "; Secure" : ""}`); return json(res, 200, { ok: true }); }
  if (k === "POST /api/auth/logout") { const t = tokenOf(req); if (t) { sessions.delete(sha(t)); saveSessions(); } res.setHeader("set-cookie", `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict`); return json(res, 200, { ok: true }); }
  if (!url.pathname.startsWith("/api/panel/")) return false;
  const w = who(req);
  if (!w && k === "GET /api/panel/me") return json(res, 200, { wallet: null });
  if (!w) return json(res, 401, { error: "Sign in with your wallet first." });
  const b = req.method === "POST" ? await body(req) : {};
  const owner = panelOwner(w, String(req.headers["x-panel-key"] || "") === token.panelKey());
  if (k === "GET /api/panel/me") { const c = token.config(); return json(res, 200, { wallet: w, owner, ownersSet: ownerList().length > 0, chainId: token.chainId, ca: c.ca || null, symbol: c.symbol, route: c.route || null, keeper: engine.keeperAddress }); }
  if (!owner) return json(res, 403, { error: "This wallet is not an owner of the panel." });
  if (k === "POST /api/panel/ca") return json(res, 200, await token.setCa(b.ca, w));
  if (k === "POST /api/panel/quote") return json(res, 200, await token.quote(b.usd, w));
  if (k === "POST /api/panel/devburn") return json(res, 200, await token.devBurnTx(w));
  if (k === "POST /api/panel/record") return json(res, 200, await token.recordBurn(b.hash));
  if (k === "GET /api/panel/deploy") return json(res, 200, { deployed: engine.deployed(), next: await engine.nextStep(w), keeper: engine.keeperAddress, stats: await engine.stats().catch(() => null) });
  if (k === "POST /api/panel/deploy") return json(res, 200, await engine.recordStep(b.hash, w));
  return json(res, 404, { error: "Not found." });
}

async function demo(req, res, url) {
  if (url.pathname === "/v1/demo") return json(res, 200, {
    what: "A paid API for testing Vaultice agent wallets over x402.", price: "0.001 USDG per call", resource: "/v1/demo/forecast",
    how: ["GET /v1/demo/forecast -> 402 with a vaultice-exact requirement (payTo, amount, ref)", "Your Vaultice wallet pays it on Robinhood Chain (rules enforced by the contract)", "Retry with X-PAYMENT: base64 {scheme, payload:{wallet, txHash, ref}} -> 200"],
    sdk: "npm i vaultice  ->  const res = await agent.fetch('https://vaultice.cloud/v1/demo/forecast')",
    factory: engine.deployed().factory || null,
  });
  if (url.pathname === "/v1/demo/forecast") {
    const h = req.headers["x-payment"];
    if (!h) return json(res, 402, engine.demoChallenge("/v1/demo/forecast"));
    const paid = await engine.demoVerify(h);
    const days = ["clear", "windy", "rain", "storms", "clear"];
    return json(res, 200, { forecast: { city: "Robinhood Chain", next5d: days.map((d, i) => ({ day: i + 1, sky: d, tempC: 18 + ((i * 7) % 9) })) }, paid }, { "x-payment-response": Buffer.from(JSON.stringify({ success: true, txHash: paid.tx })).toString("base64") });
  }
  return json(res, 404, { error: "Not found" });
}

const sendFile = (res, f, extra = {}) => fs.readFile(f, (e, d) => { if (e) { res.writeHead(404, HEADERS); return res.end("Not found"); } res.writeHead(200, { ...HEADERS, "content-type": TYPES[path.extname(f)] || "text/plain", "cache-control": "no-cache", ...extra }); res.end(d); });

// gzip text responses (html, js, css, json, txt, svg) over 1 KB when the client accepts it; one compressed copy per body is cached.
const GZ = /^(text\/|application\/json|image\/svg)/, gzCache = new Map();
function gzipAware(req, res) {
  if (!/\bgzip\b/.test(String(req.headers["accept-encoding"] || ""))) return;
  const wh = res.writeHead.bind(res), end = res.end.bind(res); let code = null, hdr = {};
  res.writeHead = (c, h = {}) => { code = c; hdr = h; return res; };
  res.end = (body, ...rest) => {
    if (code === null) return end(body, ...rest);
    let b = body == null ? null : Buffer.isBuffer(body) ? body : Buffer.from(String(body));
    if (b && b.length > 1024 && GZ.test(String(hdr["content-type"] || "")) && !hdr["content-encoding"] && req.method !== "HEAD") {
      const key = crypto.createHash("sha1").update(b).digest("base64");
      let z = gzCache.get(key); if (!z) { z = zlib.gzipSync(b, { level: 7 }); if (gzCache.size > 64) gzCache.clear(); gzCache.set(key, z); }
      b = z; hdr = { ...hdr, "content-encoding": "gzip", vary: "Accept-Encoding" };
    }
    wh(code, hdr); return end(b);
  };
}
const SITEMAP = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${["/", "/proof", "/download/", "/v1/demo", "/llms.txt"].map((p) => `<url><loc>https://vaultice.cloud${p}</loc></url>`).join("")}</urlset>
`;


// Home page rendered on the server with the same live numbers live.js fills in, so readers without JavaScript
// (crawlers, audit bots) see real on-chain values instead of dashes. Cached 30s; falls back to the static file.
const HOME = path.join(PUB, "index.html");
let homeCache = { at: 0, html: null }, homeBusy = null;
const escH = (x) => String(x).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const nf = (n, d = 2) => Number(n || 0).toLocaleString("en-US", { maximumFractionDigits: d });
const reEsc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, (c) => "\\" + c);
async function renderHome() {
  let h = fs.readFileSync(HOME, "utf8");
  const to = (p) => Promise.race([p, new Promise((r) => setTimeout(() => r(null), 8000))]);
  const [st, tok] = await Promise.all([to(engine.stats().catch(() => null)), to(token.publicView().catch(() => null))]);
  const setText = (attr, val) => { h = h.replace(new RegExp("(<[^>]*" + reEsc(attr) + "(?=[\\s>])[^>]*>)[^<]*", "g"), (_, open) => open + escH(val)); };
  if (tok?.live && tok.ca) setText("data-ca-text", "CA: " + tok.ca);
  const d = st?.deployed;
  const live = (row) => { h = h.replace(new RegExp('(<tr data-proof="' + row + '">(?:(?!<\\/tr>)[\\s\\S])*?<span class="badge" data-proof-status) style="[^"]*">[^<]*'), (_, a) => a + ' style="color:#7FD9A4;border-color:#7FD9A4">Live'); };
  if (tok?.live) live("token");
  if (d?.factory) ["wallet", "rules", "recovery"].forEach(live);
  if (d?.fees) live("engine");
  const put = (k, v) => { setText('data-live="' + k + '"', v); setText('data-live-hint="' + k + '"', "on chain · live"); };
  if (d?.factory) {
    put("wallets", nf(st.wallets, 0)); put("payments", nf(st.payments, 0)); put("volume", nf(st.volumeUsdg, 3));
    h = h.replace(/(<tr data-proof="wallet"><td>[^<]*<\/td><td>)[^<]*/, (_, a) => a + "Factory <a style=\"color:inherit;text-decoration:underline\" href=\"https://robinhoodchain.blockscout.com/address/" + d.factory + "\">" + d.factory.slice(0, 6) + "…" + d.factory.slice(-4) + "</a> · " + nf(st.wallets, 0) + " wallets · " + nf(st.payments, 0) + " payments");
    setText('data-stat="note"', "Agent wallets are live (" + nf(st.wallets, 0) + " wallets, " + nf(st.payments, 0) + " payments). The fee engine deploys after the token launch; counters fill in then.");
  }
  if (d?.fees) { put("fees", nf(st.feesUsdg, 4)); setText('data-stat="note"', "Read from the contracts: " + nf(st.payments, 0) + " agent payments, " + nf(st.feesUsdg, 4) + " USDG in fees, " + nf(st.burns, 0) + " burns, " + nf(st.rewardRounds, 0) + " holder rounds. Every number links to the chain on /proof."); }
  if (d?.burner) { put("burned", nf(st.burnedTokens, 0)); setText('data-stat="burned"', nf(st.burnedTokens, 0)); }
  if (d?.rewards) { put("rewards", nf(st.rewardsPaidUsdg, 2)); setText('data-stat="rewards"', nf(st.rewardsPaidUsdg, 2) + " USDG"); }
  if (st) setText("data-live-when", "read from Robinhood Chain at " + new Date().toISOString().slice(0, 16).replace("T", " ") + " UTC" + (d?.factory ? "" : " · contracts not deployed yet"));
  return { h, ok: !!st };
}
async function homeHtml() {
  if (homeCache.html && Date.now() - homeCache.at < 30_000) return homeCache.html;
  if (!homeBusy) homeBusy = renderHome().then(({ h, ok }) => { homeCache = { at: ok ? Date.now() : Date.now() - 25_000, html: h }; return h; }).catch((e) => { console.error("home render", e.message); return null; }).finally(() => { homeBusy = null; });
  return (await homeBusy) || homeCache.html || fs.readFileSync(HOME, "utf8");
}

http.createServer(async (req, res) => {
  gzipAware(req, res);
  const url = new URL(req.url, "http://x");
  const ip = (req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").toString().split(",")[0].trim();
  try {
    if (req.method === "GET" && url.pathname === "/owner-" + token.panelKey()) return sendFile(res, path.join(DIR, "owner", "panel.html"), { "x-robots-tag": "noindex, nofollow", "content-security-policy": PANEL_CSP });
    if (req.method === "GET" && url.pathname === "/owner-wallet.js") return sendFile(res, path.join(DIR, "owner", "wallet.js"));
    if (req.method === "GET" && (url.pathname === "/proof" || url.pathname === "/proof/")) { const h = await proof.html().catch(() => null); res.writeHead(h ? 200 : 503, { ...HEADERS, "content-type": TYPES[".html"], "cache-control": "no-cache" }); return res.end(h || "The proof checks did not answer. Try again in a minute."); }
    if (req.method === "GET" && url.pathname === "/proof.json") return json(res, 200, await proof.build().catch(() => ({ error: "checks did not answer" })));
    if (req.method === "GET" && url.pathname === "/llms.txt") { res.writeHead(200, { ...HEADERS, "content-type": TYPES[".txt"] }); return res.end(proof.llms()); }
    if (url.pathname === "/download") { res.writeHead(301, { ...HEADERS, location: "/download/" }); return res.end(); }
    if (url.pathname === "/favicon.ico") return sendFile(res, path.join(PUB, "favicon.png"), { "content-type": "image/png", "cache-control": "public, max-age=86400" });
    if (url.pathname === "/robots.txt") { res.writeHead(200, { ...HEADERS, "content-type": "text/plain" }); return res.end("User-agent: *\nDisallow: /owner-\nDisallow: /api/\nSitemap: https://vaultice.cloud/sitemap.xml\n"); }
    if (url.pathname === "/sitemap.xml") { res.writeHead(200, { ...HEADERS, "content-type": "application/xml" }); return res.end(SITEMAP); }
    if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/v1/")) {
      if (limited(ip)) return json(res, 429, { error: "Too many requests. Try again in a minute." });
      if (url.pathname.startsWith("/v1/")) return await demo(req, res, url);
      if ((await api(req, res, url)) !== false) return;
      return json(res, 404, { error: "Not found" });
    }
  } catch (e) { if (!e.status) console.error(e); return json(res, e.status || 500, { error: e.status ? e.message : "Server error." }); }
  let p = decodeURIComponent(url.pathname);
  if (p.endsWith("/")) p += "index.html";
  const file = path.join(PUB, path.normalize(p).replace(/^(\.\.[/\\])+/, ""));
  if (!file.startsWith(PUB)) { res.writeHead(403, HEADERS); return res.end("Forbidden"); }
  if (file === HOME && req.method === "GET") { const html = await homeHtml(); res.writeHead(200, { ...HEADERS, "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" }); return res.end(html); }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404, { ...HEADERS, "content-type": "text/plain" }); return res.end("Not found"); }
    const ext = path.extname(file).toLowerCase();
    if (ext === ".mp4" || ext === ".webm") {             // video: byte ranges (Safari/iOS need them), streamed
      const base = { ...HEADERS, "content-type": TYPES[ext], "accept-ranges": "bytes", "cache-control": "public, max-age=86400" };
      const m = /^bytes=([0-9]*)-([0-9]*)$/.exec(String(req.headers.range || ""));
      if (m) {
        let a = m[1] === "" ? Math.max(0, st.size - Number(m[2])) : Number(m[1]);
        let b = m[1] !== "" && m[2] !== "" ? Math.min(Number(m[2]), st.size - 1) : st.size - 1;
        if (a > b || a >= st.size) { res.writeHead(416, { ...base, "content-range": `bytes */${st.size}` }); return res.end(); }
        res.writeHead(206, { ...base, "content-range": `bytes ${a}-${b}/${st.size}`, "content-length": b - a + 1 });
        return req.method === "HEAD" ? res.end() : fs.createReadStream(file, { start: a, end: b }).pipe(res);
      }
      res.writeHead(200, { ...base, "content-length": st.size });
      return req.method === "HEAD" ? res.end() : fs.createReadStream(file).pipe(res);
    }
    res.writeHead(200, { ...HEADERS, "content-type": TYPES[ext] || "application/octet-stream", "cache-control": [".html", ".css", ".js"].includes(ext) ? "no-cache" : "public, max-age=86400" });
    fs.readFile(file, (e2, d) => { if (e2) { res.writeHead(500, HEADERS); return res.end(); } res.end(d); });
  });
}).listen(PORT, process.env.HOST || "0.0.0.0", () => console.log(`Vaultice on http://${process.env.HOST || "localhost"}:${PORT} · keeper ${engine.keeperAddress}`));

if (process.env.KEEPER !== "off") { engine.startKeeper(); agent.start(); }
