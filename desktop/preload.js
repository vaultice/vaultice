// Narrow bridge between the UI and the main process. No Node APIs reach the page.
"use strict";
const { contextBridge, ipcRenderer } = require("electron");
const call = (ch) => (...a) => ipcRenderer.invoke(ch, ...a).then((r) => { if (!r.ok) throw new Error(r.error); return r.value; });
contextBridge.exposeInMainWorld("vx", {
  config: call("config"), state: call("state"),
  connectOwner: call("connectOwner"), disconnectOwner: call("disconnectOwner"),
  discover: call("discover"), track: call("track"), rename: call("rename"), untrack: call("untrack"),
  status: call("status"), activity: call("activity"),
  newWallet: call("newWallet"), ownerTx: call("ownerTx"), exportAgentKey: call("exportAgentKey"),
  setRpc: call("setRpc"), open: call("open"), openBridge: call("openBridge"),
  onProgress: (fn) => ipcRenderer.on("progress", (_e, m) => fn(m)),
});
