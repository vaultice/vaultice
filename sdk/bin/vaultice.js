#!/usr/bin/env node
"use strict";
const fs = require("fs");
const path = require("path");
const { generateAgentKey, generateRecoveryKey, keyData, Vaultice, ROBINHOOD } = require("../src/index.js");
const pkg = require("../package.json");

const [cmd, ...args] = process.argv.slice(2);
const flag = (name) => { const i = args.indexOf("--" + name); return i >= 0 ? args[i + 1] : undefined; };

const HELP = `vaultice ${pkg.version}: post-quantum wallets for AI agents (ML-DSA-65, x402, Robinhood Chain)

  vaultice keygen [--out agent.json]        new ML-DSA-65 agent key + SLH-DSA recovery key (written 0600)
  vaultice keydata <agent.json|pubkeyHex>   verifier data (A, B, pkHash) for the on-chain ML-DSA-65 check
  vaultice status <wallet> [--rpc URL]      owner, STOP state, nonce, USDG rules and spent today
  vaultice help

Docs and contract addresses: https://vaultice.cloud  ·  SDK: require("vaultice")
Keys never leave this machine. Keep the recovery secret key offline.`;

async function main() {
  switch (cmd) {
    case "keygen": {
      const out = flag("out") || "vaultice-agent.json";
      if (fs.existsSync(out)) throw new Error(out + " exists; refusing to overwrite a key file");
      const agent = generateAgentKey(), recovery = generateRecoveryKey();
      fs.writeFileSync(out, JSON.stringify({ agent, recovery, created: new Date().toISOString() }, null, 2), { mode: 0o600 });
      const kd = keyData(agent.publicKey);
      console.log("agent key (ML-DSA-65) pkHash:", kd.pkHash);
      console.log("recovery key (SLH-DSA-SHA2-128s) public:", recovery.publicKey);
      console.log("written to", path.resolve(out), "(secret keys inside: never commit or share this file)");
      break;
    }
    case "keydata": {
      const src = args[0];
      if (!src) throw new Error("usage: vaultice keydata <agent.json|pubkeyHex>");
      const pub = fs.existsSync(src) ? JSON.parse(fs.readFileSync(src, "utf8")).agent.publicKey : src;
      const kd = keyData(pub);
      console.log(JSON.stringify({ pkHash: kd.pkHash, A_bytes: (kd.A.length - 2) / 2, B_bytes: (kd.B.length - 2) / 2 }, null, 2));
      if (args.includes("--full")) console.log(JSON.stringify(kd));
      break;
    }
    case "status": {
      const w = args[0];
      if (!w) throw new Error("usage: vaultice status <wallet>");
      const v = await Vaultice.connect({ rpc: flag("rpc") || ROBINHOOD.rpc });
      const s = await v.wallet(w).status();
      const fmt = (x) => (Number(x) / 1e6).toFixed(2) + " USDG";
      console.log(`wallet   ${s.address}\nowner    ${s.owner}\nSTOP     ${s.stopped ? "ON (payments refused)" : "off"}\nnonce    ${s.nonce}\npolicy   v${s.policyVersion}\nallowAny ${s.allowAny}\nlimit    ${fmt(s.usdg.dailyLimit)} / day, ${fmt(s.usdg.perPaymentCap)} per payment\nspent    ${fmt(s.usdg.spentToday)} today`);
      break;
    }
    case undefined: case "help": case "--help": case "-h":
      console.log(HELP); break;
    case "--version": case "-v":
      console.log(pkg.version); break;
    default:
      console.error("unknown command: " + cmd + "\n\n" + HELP); process.exitCode = 1;
  }
}
main().catch((e) => { console.error("error:", e.message); process.exitCode = 1; });
