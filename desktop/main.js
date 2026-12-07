// Vaultice desktop: Electron main process.
// - Agent keys (ML-DSA-65) are generated here and kept encrypted with the OS keychain (safeStorage).
// - The recovery key (SLH-DSA) is written once to a file the user picks, never stored by the app.
// - The owner key never touches the app: owner transactions open in the user's browser wallet through a
//   local bridge page on 127.0.0.1 guarded by a random session token.
"use strict";
const { app, BrowserWindow, ipcMain, dialog, shell, safeStorage } = require("electron");
const path = require("path");
const fs = require("fs");
const http = require("http");
const crypto = require("crypto");
const core = require("./core");

let win, cfg;
const DATA = () => app.getPath("userData");
const STORE = () => path.join(DATA(), "vaultice.json");
const KEYS = () => path.join(DATA(), "keys");

// ------------------------------------------------------------------ store

function load() {
  try { return JSON.parse(fs.readFileSync(STORE(), "utf8")); } catch { return { owner: null, wallets: [], rpc: null }; }
}
function save(s) { fs.mkdirSync(DATA(), { recursive: true }); fs.writeFileSync(STORE(), JSON.stringify(s, null, 2)); }
function track(address, extra = {}) {
  const s = load();
  const i = s.wallets.findIndex((w) => w.address.toLowerCase() === address.toLowerCase());
  if (i >= 0) s.wallets[i] = { ...s.wallets[i], ...extra }; else s.wallets.push({ address, name: extra.name || "Agent " + (s.wallets.length + 1), added: new Date().toISOString(), ...extra });
  save(s); return s;
}

function keyFile(address) { return path.join(KEYS(), address.toLowerCase() + ".bin"); }
function storeAgentKey(address, agent) {
  if (!safeStorage.isEncryptionAvailable()) return false;
  fs.mkdirSync(KEYS(), { recursive: true });
  fs.writeFileSync(keyFile(address), safeStorage.encryptString(JSON.stringify(agent)), { mode: 0o600 });
  return true;
}
function readAgentKey(address) {
  const f = keyFile(address);
  if (!fs.existsSync(f)) return null;
  return JSON.parse(safeStorage.decryptString(fs.readFileSync(f)));
}

// ------------------------------------------------------------------ browser-wallet bridge

const bridge = { token: crypto.randomBytes(24).toString("hex"), port: 0, job: null, waiters: new Map(), lastPoll: 0, server: null };
const ETHERS_UMD = () => require.resolve("ethers").replace(/lib\.commonjs[\\/].*$/, "dist/ethers.umd.min.js");

function startBridge() {
  bridge.server = http.createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    const parts = u.pathname.split("/").filter(Boolean); // ["b", token, file?]
    const ok = parts[0] === "b" && typeof parts[1] === "string" && parts[1].length === 48 && crypto.timingSafeEqual(Buffer.from(parts[1]), Buffer.from(bridge.token));
    if (!ok) { res.writeHead(404).end(); return; }
    const file = parts[2] || "";
    const send = (code, type, body) => { res.writeHead(code, { "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff" }); res.end(body); };
    if (req.method === "GET" && file === "") return send(200, "text/html; charset=utf-8", fs.readFileSync(path.join(__dirname, "bridge", "sign.html")));
    if (req.method === "GET" && file === "ethers.js") return send(200, "text/javascript", fs.readFileSync(ETHERS_UMD()));
    if (req.method === "GET" && file === "logo.png") return send(200, "image/png", fs.readFileSync(path.join(__dirname, "renderer", "logo.png")));
    if (req.method === "GET" && file === "job") {
      bridge.lastPoll = Date.now();
      return send(200, "application/json", JSON.stringify({ job: bridge.job, chain: chainParams() }));
    }
    if (req.method === "POST" && file === "result") {
      let body = "";
      req.on("data", (c) => { body += c; if (body.length > 1e5) req.destroy(); });
      req.on("end", () => {
        try {
          const r = JSON.parse(body);
          const w = bridge.waiters.get(r.id);
          if (w && bridge.job && bridge.job.id === r.id) { bridge.job = null; bridge.waiters.delete(r.id); r.ok ? w.resolve(r) : w.reject(new Error(r.error || "rejected in wallet")); }
          send(200, "application/json", "{}");
        } catch { send(400, "application/json", "{}"); }
      });
      return;
    }
    send(404, "text/plain", "");
  });
  return new Promise((resolve) => bridge.server.listen(0, "127.0.0.1", () => { bridge.port = bridge.server.address().port; resolve(); }));
}
function chainParams() {
  return { chainId: "0x" + Number(cfg.chainId).toString(16), chainName: "Robinhood Chain", rpcUrls: [cfg.rpc], blockExplorerUrls: [cfg.explorer], nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 } };
}
function bridgeUrl() { return `http://127.0.0.1:${bridge.port}/b/${bridge.token}/`; }

/** Hand a job to the browser page and wait for the wallet's answer. Opens the page if it is not open. */
function bridgeJob(job) {
  if (bridge.job) { const old = bridge.waiters.get(bridge.job.id); if (old) old.reject(new Error("replaced by a newer request")); bridge.waiters.delete(bridge.job.id); }
  const id = crypto.randomBytes(8).toString("hex");
  bridge.job = { id, ...job };
  if (Date.now() - bridge.lastPoll > 4000) shell.openExternal(bridgeUrl());
  return new Promise((resolve, reject) => {
    bridge.waiters.set(id, { resolve, reject });
    setTimeout(() => { if (bridge.waiters.has(id)) { bridge.waiters.delete(id); if (bridge.job && bridge.job.id === id) bridge.job = null; reject(new Error("no answer from the browser wallet within 10 minutes")); } }, 600_000);
  });
}

async function ownerTx(t, progress) {
  const s = load();
  if (!s.owner) throw new Error("Connect your owner wallet first");
  progress && progress("Estimating gas…");
  const gas = await core.gasFor(cfg, s.owner, t);
  progress && progress("Confirm in your browser wallet: " + t.label);
  const r = await bridgeJob({ kind: "tx", label: t.label, from: s.owner, tx: { to: t.to, data: t.data, value: "0x0", ...(gas ? { gas } : {}) } });
  progress && progress("Waiting for Robinhood Chain… " + r.hash.slice(0, 12) + "…");
  return core.waitTx(cfg, r.hash);
}

// ------------------------------------------------------------------ IPC

const wrap = (fn) => async (_e, ...a) => { try { return { ok: true, value: await fn(...a) }; } catch (e) { return { ok: false, error: (e && e.message) || String(e) }; } };
const progress = (msg) => win && win.webContents.send("progress", msg);

function ipc() {
  ipcMain.handle("config", wrap(async () => { cfg = await core.netConfig(load().rpc); return { ...cfg, keychain: safeStorage.isEncryptionAvailable(), version: app.getVersion(), bridge: bridgeUrl() }; }));
  ipcMain.handle("state", wrap(async () => { const s = load(); return { ...s, wallets: s.wallets.map((w) => ({ ...w, hasKey: fs.existsSync(keyFile(w.address)) })) }; }));

  ipcMain.handle("connectOwner", wrap(async () => {
    progress("Approve the connection in your browser wallet…");
    const r = await bridgeJob({ kind: "connect", label: "Connect the owner wallet to Vaultice desktop" });
    const s = load(); s.owner = r.address; save(s); return r.address;
  }));
  ipcMain.handle("disconnectOwner", wrap(async () => { const s = load(); s.owner = null; save(s); return true; }));

  ipcMain.handle("discover", wrap(async () => {
    const s = load(); if (!s.owner) return [];
    const found = await core.walletsOf(cfg, s.owner);
    for (const a of found) track(a);
    return found;
  }));
  ipcMain.handle("track", wrap(async (address, name) => {
    const { ethers } = require("ethers");
    if (!ethers.isAddress(address)) throw new Error("not an address");
    return track(ethers.getAddress(address), name ? { name } : {});
  }));
  ipcMain.handle("rename", wrap(async (address, name) => track(address, { name: String(name).slice(0, 40) })));
  ipcMain.handle("untrack", wrap(async (address) => { const s = load(); s.wallets = s.wallets.filter((w) => w.address.toLowerCase() !== address.toLowerCase()); save(s); return true; }));
  ipcMain.handle("status", wrap(async (address) => core.walletStatus(cfg, address)));
  ipcMain.handle("activity", wrap(async (address) => core.activity(cfg, address)));

  ipcMain.handle("newWallet", wrap(async ({ name, dailyLimit, perPaymentCap }) => {
    const s = load();
    if (!s.owner) throw new Error("Connect your owner wallet first");
    if (!cfg.factory) throw new Error("The Vaultice factory is not deployed on Robinhood Chain yet. Check vaultice.cloud/proof.");
    core.usdgUnits(dailyLimit); core.usdgUnits(perPaymentCap);
    progress("Generating ML-DSA-65 agent key and SLH-DSA recovery key…");
    const keys = core.newKeys();
    const pick = await dialog.showSaveDialog(win, { title: "Save the RECOVERY key (keep it offline)", defaultPath: `vaultice-recovery-${keys.pkHash.slice(2, 10)}.json`, filters: [{ name: "JSON", extensions: ["json"] }] });
    if (pick.canceled || !pick.filePath) throw new Error("Cancelled: the recovery key must be saved before the wallet is created");
    const address = await core.predict(cfg, s.owner, keys.agent.publicKey, keys.recovery.publicKey);
    fs.writeFileSync(pick.filePath, JSON.stringify({ kind: "vaultice-recovery-key", algorithm: "SLH-DSA-SHA2-128s", wallet: address, owner: s.owner, recovery: keys.recovery, created: keys.created, note: "Keep offline. Anyone with this file and your owner wallet can recover the agent wallet." }, null, 2), { mode: 0o600 });
    const kept = storeAgentKey(address, { ...keys.agent, wallet: address, created: keys.created });
    if (!kept) {
      const k = await dialog.showSaveDialog(win, { title: "No OS keychain: save the AGENT key file", defaultPath: `vaultice-agent-${address.slice(2, 10)}.json` });
      if (k.canceled || !k.filePath) throw new Error("Cancelled: the agent key must be kept somewhere");
      fs.writeFileSync(k.filePath, JSON.stringify({ kind: "vaultice-agent-key", wallet: address, agent: keys.agent }, null, 2), { mode: 0o600 });
    }
    track(address, { name: name || undefined, pending: true });
    await ownerTx(core.tx.create(cfg, s.owner, keys.agent.publicKey, keys.recovery.publicKey), progress);
    track(address, { pending: false });
    await ownerTx(core.tx.setRule(cfg, address, dailyLimit, perPaymentCap), progress);
    progress("");
    return address;
  }));

  ipcMain.handle("ownerTx", wrap(async (kind, wallet, ...args) => {
    if (!core.tx[kind] || kind === "create") throw new Error("unknown action");
    const r = await ownerTx(core.tx[kind](cfg, wallet, ...args), progress);
    progress(""); return r;
  }));

  ipcMain.handle("exportAgentKey", wrap(async (address) => {
    const k = readAgentKey(address);
    if (!k) throw new Error("This app does not hold the agent key for that wallet");
    const ok = await dialog.showMessageBox(win, { type: "warning", buttons: ["Export", "Cancel"], defaultId: 1, cancelId: 1, message: "Export the agent key?", detail: "The file lets a program sign payments from this wallet, within the limits you set. Put it only on the machine that runs your agent." });
    if (ok.response !== 0) return false;
    const pick = await dialog.showSaveDialog(win, { title: "Save the agent key", defaultPath: `vaultice-agent-${address.slice(2, 10)}.json` });
    if (pick.canceled || !pick.filePath) return false;
    fs.writeFileSync(pick.filePath, JSON.stringify({ kind: "vaultice-agent-key", wallet: address, chainId: cfg.chainId, agent: { publicKey: k.publicKey, secretKey: k.secretKey }, usage: "const w = (await Vaultice.connect({ signer })).wallet(wallet, agent.secretKey)" }, null, 2), { mode: 0o600 });
    return pick.filePath;
  }));

  ipcMain.handle("setRpc", wrap(async (rpc) => {
    if (rpc && !/^https:\/\//.test(rpc)) throw new Error("RPC must start with https://");
    const s = load(); s.rpc = rpc || null; save(s); cfg = await core.netConfig(s.rpc); return cfg.rpc;
  }));
  ipcMain.handle("open", wrap(async (url) => {
    const u = new URL(url);
    if (u.protocol !== "https:" || !/(^|\.)vaultice\.cloud$|^robinhoodchain\.blockscout\.com$|^github\.com$/.test(u.hostname)) throw new Error("blocked link");
    await shell.openExternal(u.toString()); return true;
  }));
  ipcMain.handle("openBridge", wrap(async () => { await shell.openExternal(bridgeUrl()); return true; }));
}

// ------------------------------------------------------------------ app

function createWindow() {
  win = new BrowserWindow({
    width: 1240, height: 820, minWidth: 980, minHeight: 640, backgroundColor: "#000000", title: "Vaultice",
    icon: path.join(__dirname, "renderer", "logo.png"), autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, "preload.js"), contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (e) => e.preventDefault());
  win.loadFile(path.join(__dirname, "renderer", "index.html"));
}

if (process.env.VAULTICE_DEV_USERDATA) app.setPath("userData", process.env.VAULTICE_DEV_USERDATA);
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
  app.whenReady().then(async () => {
    await startBridge();
    cfg = await core.netConfig(load().rpc);
    ipc();
    createWindow();
  });
  app.on("window-all-closed", () => app.quit());
}
