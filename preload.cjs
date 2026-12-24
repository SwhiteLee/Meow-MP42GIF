"use strict";
const { contextBridge, ipcRenderer, webUtils } = require("electron");
const listeners = new Set(), queueListeners = new Set();
ipcRenderer.on("mp42gif:queue-change",()=>{for (const cb of queueListeners) cb();});
contextBridge.exposeInMainWorld("converter",{
  request: (op,data) => ipcRenderer.invoke("mp42gif:request",op,data),
  onQueueChange: (cb) => { if (typeof cb === "function") queueListeners.add(cb); },
  onDropResult: (cb) => { if (typeof cb === "function") listeners.add(cb); }
});

// File 对象只能在隔离的 preload 中换成 Windows 真实路径，不走网络上传。
window.addEventListener("drop",(event)=>{
  if (!(event.target instanceof Element) || !event.target.closest("#dropArea")) return;
  const files=Array.from(event.dataTransfer?.files || []);
  if (!files.length) return;
  event.preventDefault();
  const filesOnDisk=files.map((f)=>{
    try { return webUtils.getPathForFile(f); } catch { return ""; }
  }).filter(Boolean);
  ipcRenderer.invoke("mp42gif:drop",filesOnDisk).then(
    (result)=>{for(const cb of listeners)cb(result);},
    (err)=>{for(const cb of listeners)cb({msg:err.message || "拖入失败"});}
  );
},true);
