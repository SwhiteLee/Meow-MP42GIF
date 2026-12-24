"use strict";
const { app, BrowserWindow, ipcMain, dialog, clipboard, shell, nativeTheme } = require("electron");
const { spawn } = require("node:child_process");
const path = require("node:path");
const fs = require("node:fs");
const readline = require("node:readline");

const TITLE = "Meow MP42GIF";
const TITLEBAR_HEIGHT = 42;
function titleBarOverlay() {
  return nativeTheme.shouldUseDarkColors
    ? {height:TITLEBAR_HEIGHT,color:"#1d1d1d",symbolColor:"#d2d2d2"}
    : {height:TITLEBAR_HEIGHT,color:"#eaeaea",symbolColor:"#464646"};
}
const VIDEO = ["avi","flv","m4v","mkv","mov","mp4","mpeg","mpg","ts","webm","wmv"];
const DIRECT = new Set(["state","prefs","set-prefs","start","estimate","marks","preview","cancel","remove"]);
const notOk = (msg) => ({ok:false,msg});
let win, worker, base = "", confirmedClose = false, askingClose = false, cleanExit = false, picking = false;
app.setName(TITLE);
app.setAppUserModelId("com.bolegames.mp42gif.electron");

class Worker {
  constructor() {
    this.pending = new Map();
    this.id = 0;
    this.closed = false;
    this.stopping = false;
    const resources = app.isPackaged ? process.resourcesPath : __dirname;
    const ui = path.join(resources,"desktop_web");
    const profile = app.getPath("userData");
    fs.mkdirSync(profile,{recursive:true});
    this.logfile = path.join(profile,"engine.log");
    const settingsFile = path.join(profile,"settings.json");
    const formerSettings = path.join(app.getPath("appData"),"MP42GIF Electron","settings.json");
    try { fs.copyFileSync(formerSettings,settingsFile,fs.constants.COPYFILE_EXCL); } catch {}
    const common = ["--ui",ui,"--prefs",settingsFile];
    const cmd = app.isPackaged ? path.join(resources,"engine","mp42gif-engine.exe") : (process.env.MP42GIF_PYTHON || "python");
    const args = app.isPackaged ? common : ["-u",path.join(__dirname,"engine","worker.py"),...common];
    this.child = spawn(cmd,args,{windowsHide:true,stdio:["pipe","pipe","pipe"],cwd:resources});
    this.ready = new Promise((resolve,reject)=>{this.readyResolve=resolve;this.readyReject=reject;});
    this.ended = new Promise((resolve)=>{this.endResolve=resolve;});
    const timeout = setTimeout(()=>this.fail("转码引擎启动超时"),18000);
    timeout.unref();
    this.ready.then(()=>clearTimeout(timeout),()=>clearTimeout(timeout));
    readline.createInterface({input:this.child.stdout,crlfDelay:Infinity}).on("line",(line)=>{
      let message;
      try { message=JSON.parse(line); } catch { return; }
      if (message.event==="ready") {
        if (!/^http:\/\/127\.0\.0\.1:\d+\/[\w-]+\/$/.test(message.url)) {
          this.fail("转码引擎返回了无效地址"); return;
        }
        this.readyResolve(message);
        return;
      }
      if (message.event==="queue-change") {
        if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send("mp42gif:queue-change");
        return;
      }
      const request=this.pending.get(message.id);
      if (!request) return;
      this.pending.delete(message.id);clearTimeout(request.timer);
      request.resolve(message);
    });
    this.child.stdin.on("error",()=>this.fail("转码引擎已断开"));
    this.child.stderr.on("data",(data)=>{
      try { fs.appendFileSync(this.logfile,data); } catch {}
    });
    this.child.on("error",(error)=>this.fail("无法启动转码引擎：" + error.message));
    this.child.once("close",(code)=>{
      this.closed=true;
      this.fail("转码引擎已退出" + (code ? "（" + code + "）" : ""));
      this.endResolve();
    });
  }
  fail(message) {
    this.readyReject(new Error(message));
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);request.reject(new Error(message));
    }
    this.pending.clear();
  }
  request(op,data={},timeout=45000) {
    if (this.closed || (this.stopping && op!=="shutdown")) return Promise.reject(new Error("转码引擎正在退出"));
    const id=++this.id;
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{this.pending.delete(id);reject(new Error("操作超时"));},timeout);
      timer.unref();
      this.pending.set(id,{resolve,reject,timer});
      this.child.stdin.write(JSON.stringify({id,op,data})+"\n",(err)=>{
        if (err) { clearTimeout(timer);this.pending.delete(id);reject(err); }
      });
    });
  }
  async stop() {
    if (this.closed) return;
    if (!this.stopping) {
      this.stopping=true;
      this.request("shutdown",{},2000).catch(()=>{}).finally(()=>{
        try { this.child.stdin.end(); } catch {}
      });
      // 允许 FFmpeg 回收自身进程；只有自己的引擎无响应才结束它。
      const deadline=setTimeout(()=>{if(!this.closed)this.child.kill();},40000);
      deadline.unref();
      this.ended.then(()=>clearTimeout(deadline));
    }
    await this.ended;
  }
}

async function choose(type) {
  if (picking) return notOk("已有文件选择窗口");
  picking=true;
  try {
    const output = type === "output";
    const response = await dialog.showOpenDialog(win,output?{
      title:"选择输出目录",properties:["openDirectory","createDirectory"]
    }:{
      title:"选择视频",properties:["openFile","multiSelections"],
      filters:[{name:"视频文件",extensions:VIDEO},{name:"所有文件",extensions:["*"]}]
    });
    if (output) return {ok:true,path:response.filePaths[0] || ""};
    if (response.canceled) return {ok:true,ids:[],skipped:0};
    return await worker.request("add",{paths:response.filePaths},180000);
  } finally { picking=false; }
}

async function outPath(id) {
  const answer=await worker.request("output",{id});
  if (!answer.ok) throw new Error(answer.msg);
  return answer.path;
}

function senderOK(e) {
  return win && !win.isDestroyed() && e.sender === win.webContents && e.senderFrame === win.webContents.mainFrame &&
    e.senderFrame.url.startsWith(base);
}

ipcMain.handle("mp42gif:request",async (e,op,input)=>{
  if (!senderOK(e)) return notOk("仅接受本窗口请求");
  const d=input && typeof input==="object" && !Array.isArray(input) ? input : {};
  try {
    if (DIRECT.has(op)) return await worker.request(op,d,op==="preview"?240000:45000);
    if (op==="pick") return await choose(d.kind);
    if (op==="copy") {
      if (typeof d.text!=="string" || d.text.length>1_000_000) return notOk("抽帧记录无效");
      await clipboard.writeText(d.text);return {ok:true};
    }
    if (op==="paste") {
      try {
        const text = await clipboard.readText();
        return {ok:true,text:typeof text === "string" ? text.slice(0,1_000_000) : ""};
      } catch (_) { return notOk("无法读取系统剪贴板"); }
    }
    if (op==="open") {
      const folder=path.dirname(await outPath(d.id));
      const err=await shell.openPath(folder);
      return err ? notOk(err) : {ok:true};
    }
    if (op==="save-gif") {
      const src=await outPath(d.id);
      const dest=await dialog.showSaveDialog(win,{title:"另存 GIF",defaultPath:path.basename(src),
        filters:[{name:"GIF",extensions:["gif"]}]});
      if (dest.canceled || !dest.filePath) return {ok:true,saved:false};
      const filename=path.extname(dest.filePath).toLowerCase()===".gif"?dest.filePath:dest.filePath+".gif";
      if (path.resolve(src).toLowerCase()!==path.resolve(filename).toLowerCase()) await fs.promises.copyFile(src,filename);
      return {ok:true,saved:true};
    }
    return notOk("不支持的桌面操作");
  } catch (err) {return notOk(err.message || "操作失败");}
});
ipcMain.handle("mp42gif:drop",async (e,paths)=>{
  if (!senderOK(e)) return notOk("仅接受本窗口请求");
  try {
    if (!Array.isArray(paths) || paths.length>1000 || !paths.every((p)=>typeof p==="string" && path.isAbsolute(p))) {
      return notOk("无法读取拖放路径，请改用「添加视频」");
    }
    return paths.length ? await worker.request("add",{paths},180000) : notOk("没有可读取的文件路径");
  } catch (err) { return notOk(err.message || "导入失败"); }
});

async function createWindow() {
  worker=new Worker();
  const config=await worker.ready;
  base=config.url;
  const icon=path.join(app.isPackaged ? process.resourcesPath : __dirname,"icon.ico");
  win=new BrowserWindow({
    title:TITLE,width:1130,height:720,minWidth:570,minHeight:475,show:false,icon,autoHideMenuBar:true,
    titleBarStyle:"hidden",titleBarOverlay:titleBarOverlay(),
    backgroundColor:nativeTheme.shouldUseDarkColors ? "#171717" : "#f4f4f4",
    webPreferences:{
      preload:path.join(__dirname,"preload.cjs"),contextIsolation:true,sandbox:true,
      nodeIntegration:false,webSecurity:true,devTools:false,spellcheck:false
    }
  });
  const chromeWindow=win;
  const syncCaptionColors=()=>chromeWindow.setTitleBarOverlay(titleBarOverlay());
  nativeTheme.on("updated",syncCaptionColors);
  chromeWindow.once("closed",()=>nativeTheme.off("updated",syncCaptionColors));
  win.removeMenu();
  win.webContents.session.setPermissionRequestHandler((_item,_permission,reply)=>reply(false));
  win.webContents.session.webRequest.onBeforeRequest((request,reply)=>{
    const allowed=request.url.startsWith(base) || request.url.startsWith("blob:"+base) || request.url.startsWith("data:image/");
    reply({cancel:!allowed});
  });
  win.webContents.setWindowOpenHandler(()=>({action:"deny"}));
  win.webContents.on("will-navigate",(event,url)=>{if(!url.startsWith(base))event.preventDefault();});
  win.webContents.on("will-attach-webview",(event)=>event.preventDefault());
  win.once("ready-to-show",()=>win?.show());
  win.on("close",(event)=>{
    if (confirmedClose) return;
    event.preventDefault();
    if (askingClose) return;
    askingClose=true;
    (async()=>{
      let active=false;
      try { active=!!(await worker.request("active",{},1000)).active; } catch {}
      if (active && win && !win.isDestroyed()) {
        const selected=await dialog.showMessageBox(win,{type:"question",title:TITLE,
          message:"还有任务正在处理。",detail:"关闭会取消尚未完成的任务，已生成的 GIF 会保留。",
          buttons:["继续转换","取消任务并退出"],defaultId:0,cancelId:0});
        if (selected.response!==1) { askingClose=false;return; }
      }
      confirmedClose=true;
      if (win && !win.isDestroyed()) win.close();
    })().catch(()=>{askingClose=false;});
  });
  await win.loadURL(base);
  if (win && !win.isDestroyed()) win.show();
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance",()=>{
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.focus();
  });
  app.whenReady().then(createWindow).catch(async (err)=>{
    dialog.showErrorBox(TITLE,err.message);
    if (win && !win.isDestroyed()) {confirmedClose=true;win.destroy();}
    else { await worker?.stop();cleanExit=true;app.quit(); }
  });
  app.on("window-all-closed",async()=>{
    await worker?.stop();
    cleanExit=true;
    app.quit();
  });
  app.on("before-quit",(event)=>{
    if (!cleanExit && win && !win.isDestroyed()) {event.preventDefault();win.close();}
  });
}
