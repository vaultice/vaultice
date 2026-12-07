// Unit test for time-weighted rewards: no chain needed.
import fs from "node:fs";
import { ethers } from "ethers";
const { createEngine } = await import("./engine.mjs");
fs.mkdirSync(".data-twab", { recursive: true });
const provider = new ethers.JsonRpcProvider("http://127.0.0.1:1", undefined, { staticNetwork: true });
const e = createEngine({ dataDir: ".data-twab", provider, token: { config: () => ({}) }, art: {} });
const E = 1_000_000, S = E - 3600, T = 10n ** 18n;
const h = { bal: { "0xholder": (1000n * T).toString(), "0xsniper": (1000n * T).toString(), "0xseller": "0" },
  recent: [
    { t: E - 60, a: "0xpool", z: "0xsniper", v: (1000n * T).toString() },      // bought 1 minute before the round
    { t: E - 1800, a: "0xseller", z: "0xpool", v: (1000n * T).toString() },    // held half the hour, then sold
  ] };
const w = e.timeWeighted(h, S, E);
const f = (a) => Number((w.get(a) || 0n) / T);
console.log("holder", f("0xholder"), "sniper", f("0xsniper"), "seller", f("0xseller"));
if (f("0xholder") !== 1000 || f("0xsniper") !== 16 || f("0xseller") !== 500) { console.error("FAIL"); process.exit(1); }
console.log("PASS time-weighted rewards");
fs.rmSync(".data-twab", { recursive: true, force: true });
