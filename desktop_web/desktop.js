"use strict";
const $ = (s) => document.querySelector(s);
const root = $("#meow"), originalSize = $("#originalSize");
let customPercent = 50;
const list = $("#taskList"), template = $("#rowTemplate");
const inspector = $("#inspector"), player = $("#sourceVideo"), image = $("#gifImage");
const seek = $("#seek"), frameTime = $("#frameTime"), framePlay = $("#framePlay"), gapInput = $("#gap"), marksList = $("#markList");
const frameNav = [...inspector.querySelectorAll("[data-frame]")];
const shortcutGuide = $("#shortcutGuide"), shortcutStatus = $("#shortcutStatus");
const shortcutButtons = [...shortcutGuide.querySelectorAll("[data-shortcut]")];
const DEFAULT_EDITOR_KEYS = Object.freeze({first:"q",prev:"a",play:" ",next:"d",last:"e",mark:"w"});
const DEFAULT_MARK_INTERVAL = "0.5";
let editorKeys = {...DEFAULT_EDITOR_KEYS}, capturingShortcut = null;
const taskMenu = $("#taskMenu"), mediaPreview = $("#mediaPreview");
const previewVideo = $("#mediaPreviewVideo"), previewImage = $("#mediaPreviewImage"), previewMessage = $("#mediaPreviewMessage");
const controls = Object.fromEntries(["percent", "fps", "colors", "dither", "loop"].map((id) => [id, $("#" + id)]));
const colors = [32, 64, 128, 256];
const rows = new Map();
let jobs = [], connected = false, ffmpeg = false, preferredFps = 12, outputDir = "";
let pollId = 0, polling = false, pollAgain = false, optionsTimer = 0, toastTimer = 0;
let dragReady = false, importing = false, busyCommand = false, pendingSave = false, dropTimer = 0;
let editor = null, mediaSerial = 0, jobSet = "", cueCursor=0;
let copiedRecord = "", clipboardFallback = false;
let menu = null, media = null;


async function call(action, data = {}) {
  if (!window.converter?.request) throw new Error("桌面引擎尚未连接");
  const reply = await window.converter.request(action, data);
  if (!reply?.ok) throw new Error(reply?.msg || "无法完成操作");
  return reply;
}
const mediaUrl = (kind, id) => new URL(kind + "/" + encodeURIComponent(id), document.baseURI).href;

function notify(msg, error = false) {
  const el = inspector.open ? $("#editorNotice") : $("#toast");
  $("#toast").hidden = el.id !== "toast";
  el.textContent = msg;
  el.dataset.error = String(error);
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, error ? 5200 : 2900);
}

const readableFps = (n) => String(Number(Number(n).toFixed(3)));
function size(n) {
  if (!n) return "—";
  if (n < 1024) return n + " B";
  if (n < 1048576) return (n / 1024).toFixed(n < 10240 ? 1 : 0) + " KB";
  return (n / 1048576).toFixed(1) + " MB";
}

function params() {
  return { percent: +controls.percent.value, fps: +controls.fps.value,
    colors: colors[+controls.colors.value], dither: controls.dither.value, loop: controls.loop.checked, out_dir: outputDir };
}
function paramKey(o = params()) { return JSON.stringify([o.percent, o.fps, o.colors, o.dither, o.loop]); }

function paintRange(range) {
  const low=Number(range.min), high=Number(range.max);
  const ratio=high>low ? Math.max(0,Math.min(1,(Number(range.value)-low)/(high-low))) : 0;
  range.style.setProperty("--range-fill",(ratio*100)+"%");
}
function renderSettings() {
  const sourceMax = jobs.length && jobs.every((j) => j.source_fps)
    ? Math.max(...jobs.map((j) => j.source_fps)) : 30;
  controls.fps.max = Math.max(2, Math.min(30, Math.floor(sourceMax)));
  controls.fps.disabled = sourceMax < 3;
  controls.fps.value = Math.min(preferredFps, +controls.fps.max);
  [controls.percent,controls.fps,controls.colors].forEach(paintRange);
  const o = params();
  const pct = o.percent === 100 ? "原尺寸" : o.percent + "%";
  controls.percent.disabled = originalSize.checked;
  const fps = readableFps(sourceMax < 2 ? sourceMax : o.fps) + " fps";
  $("#sizeValue").textContent = pct;
  $("#fpsValue").textContent = fps;
  $("#fpsHint").textContent = sourceMax < 2 ? "按原片帧率输出" : "每项不超过原片帧率";
  $("#colorsValue").textContent = o.colors + " 色";
  controls.colors.setAttribute("aria-valuetext", o.colors + " 色");
  $("#outputPath").textContent = outputDir || "跟随原视频目录";
  $("#outputPath").title = outputDir || "未设置统一目录；GIF 保存在各自的原视频旁";
  $("#resetOutput").hidden = !outputDir;
}

function requestEstimates(save = false, delay = 220) {
  pendingSave ||= save;
  clearTimeout(optionsTimer);
  optionsTimer = setTimeout(async () => {
    const write = pendingSave;
    pendingSave = false;
    try {
      const opts = params();
      if (write) await call("set-prefs", { ...opts, fps: preferredFps, editor_keys:editorKeys });
      if (ffmpeg && jobs.length) await call("estimate", { opts });
      refresh();
    } catch (e) { if (write) notify(e.message, true); }
  }, delay);
}

for (const [id, control] of Object.entries(controls)) {
  control.addEventListener("input", () => {
    if (id === "fps") preferredFps = +control.value;
    if (id === "percent" && +control.value < 100) customPercent = +control.value;
    renderSettings();
    renderRows();
    if (editor?.mode === "gif" && editor.marks.length) invalidateDraft(editor);
  });
  control.addEventListener("change", () => requestEstimates(true));
}

originalSize.addEventListener("change", () => {
  if (originalSize.checked && +controls.percent.value < 100) customPercent = +controls.percent.value;
  controls.percent.value = originalSize.checked ? 100 : customPercent;
  renderSettings(); renderRows(); requestEstimates(true);
});

$("#pickOutput").addEventListener("click", async () => {
  try {
    const r = await call("pick", {kind:"output"});
    if (r.path) { outputDir = r.path; renderSettings(); requestEstimates(true); }
  } catch (e) { notify(e.message, true); }
});
$("#resetOutput").addEventListener("click", () => {
  outputDir = ""; renderSettings(); requestEstimates(true);
});

function statusText(j) {
  return ({queued:"排队中", running:Math.round(100 * (j.progress || 0)) + "%", done:"已完成",
    ready:"待转换", canceled:"已取消", error:"失败"})[j.status] || "待转换";
}
const getRow = (id) => rows.get(id);
const findJob = (id) => jobs.find((j) => j.id === id);
function commandState(j, op) {
  switch (op) {
    case "cancel": return j.active ? "enabled" : "hidden";
    case "start": return j.active ? "hidden" : j.w && ffmpeg && !busyCommand ? "enabled" : "disabled";
    case "copy": return j.marks?.length ? "enabled" : "disabled";
    case "clear-marks": return !j.active && (j.marks?.length || j.gap_ms != null) ? "enabled" : "disabled";
    case "edit": case "paste": case "remove": return j.active ? "disabled" : "enabled";
    case "folder": case "save-as": return j.out ? "enabled" : "disabled";
    default: return "enabled";
  }
}
function makeRow(j) {
  const el = template.content.firstElementChild.cloneNode(true);
  el.dataset.id = j.id;
  // 不为每次轮询重建节点，保留直接操作按钮的键盘位置。
  list.append(el);
  rows.set(j.id, el);
  el.querySelector(".thumb img").addEventListener("error", (ev) => { ev.target.hidden = true; });
  return el;
}

function renderRows() {
  const key = paramKey();
  let total = 0, estimated = 0, pending = false, finished = 0, runnable = 0;
  for (const j of jobs) {
    const el = getRow(j.id) || makeRow(j);
    el.dataset.phase = j.status;
    el.style.setProperty("--task-progress", Math.max(0, Math.min(100, Math.round(100 * (j.progress || 0)))) + "%");
    const thumb = el.querySelector(".thumb img");
    if (j.thumb && !thumb.getAttribute("src")) {
      thumb.src = mediaUrl("thumb", j.id); thumb.hidden = false;
    }
    const name = el.querySelector(".task-info b");
    name.textContent = j.name; name.title = j.path || j.name;
    const bits = [
      j.dur ? j.dur.toFixed(1) + " 秒" : "",
      j.w && j.h ? j.w + "×" + j.h : "",
      j.source_fps ? readableFps(j.source_fps) + " fps" : "",
      j.marks?.length ? j.marks.length + " 帧标记" : "",
    ].filter(Boolean);
    el.querySelector(".task-info small").textContent = bits.join(" · ");
    const label = el.querySelector("[data-state]");
    label.textContent = statusText(j);
    label.title = j.msg || label.textContent;
    const waiting = ffmpeg && !!j.w && (j.est_pending || JSON.stringify(j.est_for) !== key);
    const estimate = !waiting && j.est ? j.est : 0;
    const a = el.querySelector(".actual"), p = el.querySelector(".estimate");
    a.hidden = !j.out_size; a.textContent = j.out_size ? "实际 " + size(j.out_size) : "";
    p.hidden = !waiting && !estimate; p.textContent = waiting ? "预估中…" : "预估 " + size(estimate);
    total += j.out_size || 0; estimated += estimate; pending ||= waiting;
    if (j.status === "done") finished++;
    if (j.w && !j.active) runnable++;
    for (const b of el.querySelectorAll(".task-commands button")) {
      const state = commandState(j, b.dataset.op);
      b.hidden = state === "hidden";
      b.disabled = state === "disabled";
    }
  }
  for (const [id, el] of rows) {
    if (!findJob(id)) {
      if (editor?.id === id) destroyEditor();
      el.remove(); rows.delete(id);
    }
  }
  const active = jobs.filter((j) => j.active).length;
  $("#summary").textContent = jobs.length ? jobs.length + " 个视频" +
    (finished ? " · " + finished + " 已完成" : "") + (active ? " · " + active + " 处理中" : "")
    : connected ? "添加本地视频，开始转换" : "正在连接桌面引擎…";
  const start = $("#startBatch"), startLabel = active ? "取消转换" : "开始转换";
  start.disabled = busyCommand || !ffmpeg || (!active && !runnable);
  start.title = startLabel;
  start.setAttribute("aria-label", startLabel);
  start.dataset.active = String(!!active);
  start.querySelector("use").setAttribute("href",active ? "#i-stop" : "#i-play");
  $("#addVideo").disabled = !ffmpeg || importing;
  $("#addVideo b").textContent = importing ? "正在导入…" : jobs.length ? "继续添加视频" : "添加视频";
  $("#clearDone").hidden = !finished;
  $("#sizeSummary").textContent = [total ? "实际 " + size(total) : "",
    pending ? "预估中…" : estimated ? "预估 " + size(estimated) : ""].filter(Boolean).join(" · ");
  $("#openOutput").hidden = !jobs.some((j) => j.out);
  $("#openOutput").title = "打开最近完成的输出文件夹；也可从任务右键菜单打开";
  if (editor) updatePlayer();
  if (menu) syncTaskMenu();
  if (media) updateMediaPreview();
}

function refresh() {
  clearTimeout(pollId);
  if (!connected) return;
  if (polling) { pollAgain = true; return; }
  polling = true;
  (async () => {
    try {
      const response = await call("state",{after_cue:cueCursor});
      ffmpeg = response.ffmpeg;
      dragReady = response.drag_ready;
      jobs = response.jobs;
      const now = jobs.map((j) => j.id).join(",");
      if (now !== jobSet) {
        jobSet = now;
        renderSettings();
        requestEstimates(false, 80);
      }
      // 每条已打开的编辑器总是通过 id 取当前任务，不覆盖未保存的草稿。
      renderRows();
      cueCursor=response.cue_cursor??cueCursor;
      updateCat(response);
      $("#environment").hidden = ffmpeg;
      if (!ffmpeg) $("#environment").textContent = "未找到 ffmpeg.exe。请完整解压，保留 resources 内的转码组件。";
    } catch (e) {
      $("#environment").hidden = false;
      $("#environment").textContent = "暂时无法读取转换任务：" + e.message;
    } finally {
      polling = false;
      pollId = setTimeout(refresh, pollAgain ? 0 : jobs.some((j) => j.active) ? 160 : 900);
      pollAgain = false;
    }
  })();
}

async function batchStart(ids) {
  if (busyCommand || !ids.length) return;
  if (editor && ids.includes(editor.id) && !await commitMarks()) return;
  busyCommand = true;
  renderRows();
  try {
    const r = await call("start", {ids, opts:params()});
    if (!r.count) notify("没有可转换的任务");
    else notify(r.count === 1 ? "这条任务已加入转换" : "已加入 " + r.count + " 条转换");
  } catch (e) { notify(e.message, true); }
  finally { busyCommand = false; refresh(); }
}

$("#startBatch").addEventListener("click", async () => {
  if (jobs.some((j) => j.active)) {
    try { await call("cancel", {id:"*"}); notify("已取消未完成的转换"); refresh(); }
    catch (e) { notify(e.message,true); }
  } else {
    const ready = jobs.filter((j) => j.w && !j.active);
    const key = paramKey();
    const targets = ready.filter((j) => j.status !== "done" || j.est || j.est_pending || JSON.stringify(j.est_for) !== key);
    batchStart((targets.length ? targets : ready).map((j) => j.id));
  }
});

function importNotice(r) {
  if (r.msg) notify(r.msg, true);
  else if (r.ids?.length) notify("已添加 " + r.ids.length + " 个视频" + (r.skipped ? " · 跳过重复 " + r.skipped + " 个" : ""));
  else if (r.skipped) notify("这些视频已在任务列表中");
  refresh();
}
$("#addVideo").addEventListener("click", async () => {
  if (importing) return;
  importing = true; renderRows();
  try { importNotice(await call("pick", {kind:"files"})); }
  catch (e) { notify(e.message, true); }
  finally { importing = false; renderRows(); }
});
window.converter?.onDropResult((r) => {
  clearTimeout(dropTimer);
  importing = false; importNotice(r); renderRows();
});
const area = $("#dropArea");
window.addEventListener("dragover", (e) => {
  if (!Array.from(e.dataTransfer?.types || []).includes("Files")) return;
  e.preventDefault();
  area.classList.toggle("ps-drag", area.contains(e.target));
  e.dataTransfer.dropEffect = area.contains(e.target) ? "copy" : "none";
});
area.addEventListener("dragleave", (e) => { if (!area.contains(e.relatedTarget)) area.classList.remove("ps-drag"); });
window.addEventListener("drop", (e) => {
  e.preventDefault();
  area.classList.remove("ps-drag");
  if (area.contains(e.target) && e.dataTransfer?.files?.length) {
    if (!dragReady) { notify("拖放正在初始化，请用「添加视频」或稍后重试", true); return; }
    importing = true; renderRows();
    clearTimeout(dropTimer);
    dropTimer = setTimeout(() => { importing = false; renderRows(); }, 16000);
  }
});

document.addEventListener("pointerdown", () => root.classList.remove("keyboard"), true);
document.addEventListener("keydown", (e) => {
  if (e.key === "Tab") root.classList.add("keyboard");
  if (!inspector.open && !mediaPreview.open && e.ctrlKey && e.key.toLowerCase() === "o") { e.preventDefault(); $("#addVideo").click(); }
});
inspector.addEventListener("cancel", (e) => { e.preventDefault(); void closeEditor(); });

function clipboardRecord(j) {
  if (editor?.id === j.id && editor.dirty) return {marks:editor.marks, gap_ms:readGap()};
  return {marks:j.marks || [], gap_ms:j.gap_ms};
}
function readRecord(text) {
  if (typeof text !== "string") return null;
  const lines = text.trim().split(/\r?\n/);
  if (lines.length < 3 || !/^帧间隔[：:]/.test(lines[1])) return null;
  const tag = lines[1].replace(/^帧间隔[：:]\s*/, "");
  const gap = tag.match(/^(\d*\.?\d+)\s*(秒|s|ms|毫秒)$/i);
  if (!gap && tag !== "跟随转换帧率") return null;
  const gap_ms = gap ? Math.round(Number(gap[1]) * (/^(ms|毫秒)$/i.test(gap[2]) ? 1 : 1000)) : null;
  const marks = [];
  for (const line of lines.slice(2)) {
    const item = line.match(/^\s*\d+\.\s*(\d*\.?\d+)\s*(s|秒)\s*$/i);
    if (!item) return null;
    marks.push(Number(item[1]));
  }
  return marks.length ? {marks,gap_ms} : null;
}

list.addEventListener("click", (e) => {
  const b = e.target.closest("button[data-op]");
  if (!b?.closest(".task-line")) return;
  void runTaskCommand(b.closest(".task").dataset.id, b.dataset.op);
});

async function runTaskCommand(id, op) {
  const j = findJob(id);
  if (!j || commandState(j, op) !== "enabled") return;
  if (op === "preview") { openMediaPreview(j); return; }
  if (op === "edit") { await openEditor(j); return; }
  try {
    if (op === "start") await batchStart([j.id]);
    if (op === "cancel") await call("cancel",{id:j.id});
    if (op === "remove") {
      if (editor?.id === j.id && !await closeEditor()) return;
      await call("remove",{id:j.id});
    }
    if (op === "folder") await call("open",{id:j.id});
    if (op === "save-as" && (await call("save-gif",{id:j.id})).saved) notify("已另存 GIF");
    if (op === "copy") {
      const record = clipboardRecord(j);
      if (!record.marks.length) throw new Error("这条任务还没有抽帧记录");
      const gap = record.gap_ms == null ? "跟随转换帧率" : record.gap_ms/1000 + " 秒";
      copiedRecord = [j.name, "帧间隔：" + gap, ...record.marks.map((p,i) => (i+1)+". "+p.toFixed(3)+" s")].join("\r\n");
      clipboardFallback = false;
      try { await call("copy",{text:copiedRecord}); }
      catch (_) { clipboardFallback = true; notify("已复制到本次会话，可在本窗口内粘贴"); return; }
      notify("已复制 " + record.marks.length + " 帧记录");
    }
    if (op === "clear-marks") {
      const r = await call("marks",{id:j.id, marks:[], gap_ms:null});
      if (editor?.id === j.id) loadEditorMarks(r);
      requestEstimates(false, 80);
      notify("已清空抽帧记录");
    }
    if (op === "paste") {
      let text = copiedRecord;
      if (!clipboardFallback) {
        try { text = (await call("paste")).text; }
        catch (_) { if (!copiedRecord) throw new Error("无法读取剪贴板，请先在任务上复制抽帧记录"); }
      }
      const record = readRecord(text);
      if (!record) throw new Error("剪贴板中没有抽帧记录，请先复制");
      const kept = record.marks.filter((t) => !j.dur || t <= j.dur + .001);
      if (!kept.length) throw new Error("这些时间点都超出了目标视频时长");
      if (editor?.id === j.id && editor.dirty && !await commitMarks()) return;
      const r = await call("marks",{ id:j.id, marks:kept, gap_ms:record.gap_ms });
      if (editor?.id === j.id) loadEditorMarks(r);
      const skipped = record.marks.length - kept.length;
      notify("已粘贴 " + kept.length + " 帧" + (skipped ? " · 跳过超时长 " + skipped + " 帧" : ""));
      requestEstimates(false, 80);
    }
    refresh();
  } catch (err) { notify(err.message,true); }
}

function closeTaskMenu(restore = false) {
  const current = menu;
  if (!current) return;
  menu = null;
  taskMenu.hidden = true;
  if (restore && current.anchor.isConnected) current.anchor.focus({preventScroll:true});
}
function syncTaskMenu() {
  const j = findJob(menu.id);
  if (!j) { closeTaskMenu(); return; }
  const focused = taskMenu.contains(document.activeElement) ? document.activeElement : null;
  for (const b of taskMenu.querySelectorAll("button")) {
    const state = commandState(j, b.dataset.op);
    b.hidden = state === "hidden";
    b.disabled = state === "disabled";
  }
  if (focused && (focused.hidden || focused.disabled)) taskMenu.querySelector("button:not([hidden]):not(:disabled)").focus({preventScroll:true});
}
function openTaskMenu(row, x, y, anchor) {
  menu = {id:row.dataset.id, anchor};
  syncTaskMenu();
  if (!menu) return;
  taskMenu.hidden = false;
  const pad = 8;
  taskMenu.style.left = Math.max(pad, Math.min(x, innerWidth - taskMenu.offsetWidth - pad)) + "px";
  taskMenu.style.top = Math.max(pad, Math.min(y, innerHeight - taskMenu.offsetHeight - pad)) + "px";
  taskMenu.querySelector("button:not([hidden]):not(:disabled)").focus({preventScroll:true});
}
list.addEventListener("contextmenu", (e) => {
  const row = e.target.closest(".task");
  if (!row) return;
  e.preventDefault();
  const anchor = e.target.closest("button:not(:disabled)") || row.querySelector(".thumb");
  const box = anchor.getBoundingClientRect();
  const keyboard = e.clientX === 0 && e.clientY === 0;
  openTaskMenu(row, keyboard ? box.left : e.clientX, keyboard ? box.bottom : e.clientY, anchor);
});
list.addEventListener("keydown", (e) => {
  if (e.key !== "ContextMenu" && !(e.shiftKey && e.key === "F10")) return;
  const row = e.target.closest(".task");
  if (!row) return;
  e.preventDefault();
  const anchor = e.target.closest("button") || row.querySelector(".thumb"), box = anchor.getBoundingClientRect();
  openTaskMenu(row, box.left, box.bottom, anchor);
});
taskMenu.addEventListener("click", (e) => {
  const button = e.target.closest("button[data-op]");
  if (!menu || !button || button.disabled) return;
  const id = menu.id;
  closeTaskMenu(true);
  void runTaskCommand(id, button.dataset.op);
});
taskMenu.addEventListener("keydown", (e) => {
  if (e.key === "Escape" || e.key === "Tab") {
    e.preventDefault();
    closeTaskMenu(true);
    return;
  }
  if (!["ArrowUp","ArrowDown","Home","End"].includes(e.key)) return;
  e.preventDefault();
  const items = [...taskMenu.querySelectorAll("button:not([hidden]):not(:disabled)")];
  const index = items.indexOf(document.activeElement), n = items.length;
  items[e.key === "Home" ? 0 : e.key === "End" ? n - 1 :
    (index + (e.key === "ArrowUp" ? n - 1 : 1)) % n]?.focus();
});
document.addEventListener("pointerdown", (e) => { if (!taskMenu.contains(e.target)) closeTaskMenu(); });
list.addEventListener("scroll", () => closeTaskMenu());
window.addEventListener("resize", () => closeTaskMenu(true));
window.addEventListener("blur", () => closeTaskMenu());

$("#clearDone").addEventListener("click", async () => {
  if (editor && !await closeEditor()) return;
  try { await call("remove",{id:"done"}); refresh(); }
  catch (e) { notify(e.message,true); }
});
$("#openOutput").addEventListener("click", async () => {
  try { await call("open"); } catch (e) { notify(e.message,true); }
});

/* 任务缩略图只读取既有媒体；不进入抽帧编辑，也不会发起 GIF 转换。 */
function openMediaPreview(j) {
  if (mediaPreview.open || inspector.open) return;
  media = {id:j.id, mode:j.out ? "gif" : "mp4", gifUrl:null};
  $("#mediaPreviewName").textContent = j.name;
  $("#toast").hidden = true;
  mediaPreview.showModal();
  updateMediaPreview();
  if (media.mode === "mp4") playMediaPreview();
}
function playMediaPreview() {
  previewVideo.play().catch(() => {}); // Native controls remain available if autoplay is blocked.
}
function setPreviewMessage(text) {
  previewMessage.textContent = text;
  previewMessage.hidden = !text;
}
function updateMediaPreview() {
  const j = media && findJob(media.id);
  if (!j) { if (mediaPreview.open) mediaPreview.close(); return; }
  const gif = media.mode === "gif";
  $("#previewMp4").setAttribute("aria-pressed", String(!gif));
  $("#previewGif").setAttribute("aria-pressed", String(gif));
  if (!gif) {
    media.gifUrl = null;
    previewImage.hidden = true;
    previewImage.removeAttribute("src");
    if (!previewVideo.hasAttribute("src")) previewVideo.src = mediaUrl("src",j.id);
    previewVideo.hidden = !!previewVideo.error;
    setPreviewMessage(previewVideo.error ? "无法播放这个 MP4 的编码格式" : "");
    return;
  }
  if (!previewVideo.paused) previewVideo.pause();
  previewVideo.hidden = true;
  const url = j.out ? mediaUrl("gif",j.id) + "?run=" + j.finish : "";
  if (media.gifUrl === url) return;
  media.gifUrl = url;
  previewImage.hidden = true;
  if (url) {
    setPreviewMessage("正在加载 GIF…");
    previewImage.src = url;
  } else {
    previewImage.removeAttribute("src");
    setPreviewMessage("转换完成后可预览 GIF");
  }
}
$("#previewMp4").addEventListener("click", () => { if (media) { media.mode = "mp4"; updateMediaPreview(); playMediaPreview(); } });
$("#previewGif").addEventListener("click", () => { if (media) { media.mode = "gif"; updateMediaPreview(); } });
$("#closeMediaPreview").addEventListener("click", () => mediaPreview.close());
mediaPreview.addEventListener("close", () => {
  media = null;
  previewVideo.pause(); previewVideo.removeAttribute("src"); previewVideo.load();
  previewImage.removeAttribute("src");
});
previewVideo.addEventListener("error", () => { if (media?.mode === "mp4") updateMediaPreview(); });
previewImage.addEventListener("load", () => {
  if (media?.mode !== "gif" || !media.gifUrl || previewImage.currentSrc !== media.gifUrl) return;
  previewImage.hidden = false;
  setPreviewMessage("");
});
previewImage.addEventListener("error", () => {
  if (media?.mode === "gif" && media.gifUrl) {
    previewImage.hidden = true;
    setPreviewMessage("无法读取这份 GIF");
  }
});

/* 手动抽帧和抽帧结果预览保持在独立的编辑弹窗。 */
async function openEditor(j) {
  if (editor?.id === j.id) return true;
  if (!await closeEditor() || !getRow(j.id)) return false;
  editor = {id:j.id, dirty:false, marks:[], mode:"source", pending:false, saving:false, previewKey:"",
    revision:0, refreshGif:false, clock:0, scrubFrame:0, scrubAt:null, seekAt:null, presented:null, frameWatch:0,
    thumbs:new Map(), shots:new Map(), thumbLoader:null, thumbAbort:new AbortController(), thumbBusy:false};
  $("#editorFile").textContent = j.name;
  $("#editorNotice").hidden = true;
  $("#toast").hidden = true;
  loadEditorMarks(j);
  player.src = mediaUrl("src",j.id);
  watchPresentedFrame(editor);
  sourceMode();
  inspector.showModal();
  renderRows();
  return true;
}

function loadEditorMarks(j) {
  editor.marks = [...(j.marks || [])]; editor.dirty = false;
  gapInput.value = j.gap_ms == null ? "" : String(j.gap_ms / 1000);
  invalidateDraft(editor);
  renderMarks();
}
function readGap() {
  const el = gapInput;
  if (!el.validity.valid) throw new Error("帧间隔须为 0.02–60 秒，精确到 0.01 秒");
  return el.value === "" ? null : Math.round(Number(el.value) * 1000);
}
function setDirty() {
  if (!editor) return;
  editor.dirty = true;
  invalidateDraft(editor);
  renderMarks();
}
function invalidateDraft(current) {
  current.previewKey = "";
  current.revision++;
  if (current.mode === "gif" && current.marks.length) $("#previewStatus").textContent = "参数已更改 · 可点击 GIF 预览刷新";
}
async function commitMarks() {
  const current = editor;
  if (!current || !current.dirty) return true;
  if (current.saving) return false;
  current.saving = true;
  $("#closeInspector").disabled = true;
  try {
    const r = await call("marks",{id:current.id, marks:current.marks, gap_ms:readGap()});
    if (editor === current) {
      current.marks = r.marks;
      current.dirty = false;
      renderMarks();
    }
    requestEstimates(false,90); refresh();
    return true;
  } catch (e) { notify(e.message,true); return false; }
  finally { current.saving = false; $("#closeInspector").disabled = false; }
}
function destroyEditor() {
  if (capturingShortcut) stopShortcutCapture();
  if (editor) {
    cancelAnimationFrame(editor.clock);
    cancelAnimationFrame(editor.scrubFrame);
    if (editor.frameWatch) player.cancelVideoFrameCallback(editor.frameWatch);
    editor.thumbAbort.abort();
    editor.thumbLoader?.removeAttribute("src");
    editor.thumbLoader?.load();
  }
  editor = null; mediaSerial++;
  player.pause(); player.removeAttribute("src"); player.load();
  image.removeAttribute("src");
  if (inspector.open) inspector.close();
  $("#editorNotice").hidden = true;
}
async function closeEditor() {
  if (!editor) return true;
  if (!await commitMarks()) return false;
  destroyEditor(); renderRows();
  return true;
}

function sourceMode() {
  if (!editor) return;
  ++mediaSerial;
  editor.mode = "source";
  editor.pending = false;
  editor.refreshGif = false;
  $("#showSource").setAttribute("aria-pressed","true");
  $("#showGif").setAttribute("aria-pressed","false");
  $("#gifViewer").hidden = true;
  image.hidden = true;
  image.removeAttribute("src");
  player.hidden = !!player.error;
  $("#playerError").hidden = !player.error;
  $("#seekControls").hidden = false;
  updatePlayer();
  updateClock();
}

async function showGif() {
  const current = editor;
  if (!current || current.pending) return;
  const j = findJob(current.id);
  if (!j) return;
  const useLast = !current.marks.length;
  if (useLast && !j.out) { notify("先标记一帧或转换视频，再预览 GIF"); return; }
  let gap;
  if (!useLast) {
    try { gap = readGap(); } catch (e) { notify(e.message,true); return; }
  }
  const seq = ++mediaSerial;
  const revision = current.revision;
  current.pending = true;
  current.mode = "gif";
  if (capturingShortcut) stopShortcutCapture();
  player.pause(); player.hidden = true;
  $("#showSource").setAttribute("aria-pressed","false");
  $("#showGif").setAttribute("aria-pressed","true");
  $("#playerError").hidden = true; $("#seekControls").hidden = true;
  $("#gifViewer").hidden = false;
  $("#previewStatus").textContent = "正在生成预览…";
  updatePlayer();
  try {
    let src, note;
    if (useLast) { src = mediaUrl("gif",j.id) + "?run=" + j.finish; note = "已输出 · " + size(j.out_size); }
    else {
      const key = JSON.stringify([current.marks,gap,paramKey()]);
      let out = current.previewKey === key && current.preview;
      if (!out) out = await call("preview",{id:j.id, marks:current.marks, gap_ms:gap, opts:params()});
      if (editor !== current || mediaSerial !== seq || current.revision !== revision) return;
      current.previewKey = key; current.preview = out;
      src = mediaUrl("draft",out.token);
      note = "抽帧预览 · " + current.marks.length + " 帧";
    }
    if (editor !== current || mediaSerial !== seq || current.revision !== revision) return;
    image.src = src; image.hidden = false;
    $("#previewStatus").textContent = note;
  } catch (e) {
    if (editor === current && mediaSerial === seq) $("#previewStatus").textContent = e.message;
  } finally {
    if (editor === current && mediaSerial === seq) {
      current.pending = false; updatePlayer();
      if (current.refreshGif) { current.refreshGif = false; void refreshEditedGif(); }
    }
  }
}
function refreshEditedGif() {
  if (editor?.mode !== "gif") return;
  if (!editor.marks.length && !findJob(editor.id)?.out) {
    ++mediaSerial;
    editor.pending = false;
    editor.refreshGif = false;
    image.hidden = true;
    image.removeAttribute("src");
    $("#previewStatus").textContent = "标记一帧后可生成 GIF 预览";
    updatePlayer();
  } else if (editor.pending) editor.refreshGif = true;
  else void showGif();
}
image.addEventListener("error", () => { if (editor?.mode === "gif") {
  image.hidden = true;
  $("#previewStatus").textContent = "这份预览已失效，请重新打开";
  editor.previewKey = "";
}});

function updatePlayer() {
  if (!editor) return;
  const j = findJob(editor.id);
  const timeline = editor.mode === "source" && player.duration > 0 && Number.isFinite(player.duration) && !player.error;
  const ready = timeline && player.readyState >= 2;
  seek.disabled = frameTime.disabled = !timeline;
  framePlay.disabled = !timeline;
  frameNav.forEach((b) => { b.disabled = !timeline; });
  const playing = timeline && !player.paused && !player.ended;
  framePlay.dataset.playing = String(!!playing);
  framePlay.title = playing ? "暂停" : "播放";
  framePlay.setAttribute("aria-label", framePlay.title);
  framePlay.querySelector("use").setAttribute("href", playing ? "#i-pause" : "#i-play");
  $("#markFrame").disabled = !ready || player.seeking || editor.scrubFrame !== 0 || !!j?.active;
  $("#showGif").disabled = editor.pending || (!j?.out && !editor.marks.length);
  gapInput.disabled = !!j?.active;
  $("#clearMarks").disabled = !!j?.active || editor.marks.length === 0;
  for (const b of $("#markList").querySelectorAll("[data-op=del-mark]")) b.disabled = !!j?.active;
}
function seekTo(at) {
  if (!editor || !Number.isFinite(at) || !Number.isFinite(player.duration) || player.error) return;
  if (editor.mode !== "source") sourceMode();
  if (editor.scrubFrame) cancelAnimationFrame(editor.scrubFrame);
  editor.scrubFrame = 0; editor.scrubAt = null;
  player.pause();
  const target = Math.min(tailTime(), Math.max(0, at));
  editor.seekAt = Math.abs(player.currentTime - target) > .0000001 ? target : null;
  if (editor.seekAt !== null) { editor.presented = null; player.currentTime = target; }
  updateClock(); updatePlayer();
}
function tailTime() { return Math.max(0, player.duration - .0001); }
function sourceRate() { return findJob(editor?.id)?.source_fps || 30; }
function stepFrame(action) {
  if (!editor || player.error || !Number.isFinite(player.duration)) return;
  if (action === "first") return seekTo(0);
  if (action === "last") return seekTo(tailTime());
  const rate = sourceRate();
  const time = editor.seekAt ?? (player.seeking ? player.currentTime : editor.presented ?? player.currentTime);
  const index = Math.floor(time * rate + .002);
  seekTo((index + (action === "prev" ? -1 : 1)) / rate + .0001);
}
function watchPresentedFrame(current) {
  if (!player.requestVideoFrameCallback) return;
  current.frameWatch = player.requestVideoFrameCallback((_, info) => {
    if (editor !== current) return;
    current.presented = info.mediaTime;
    watchPresentedFrame(current);
  });
}
function updateClock() {
  if (!editor || !Number.isFinite(player.duration)) return;
  const at = editor.scrubAt ?? editor.seekAt ?? player.currentTime;
  seek.max = String(player.duration); frameTime.max = player.duration.toFixed(3);
  seek.value = String(at);
  paintRange(seek);
  if (document.activeElement !== frameTime) frameTime.value = at.toFixed(3);
  const total = "/ " + player.duration.toFixed(3) + " 秒";
  if ($("#frameDuration").textContent !== total) $("#frameDuration").textContent = total;
}
function animateClock() {
  if (!editor) return;
  editor.clock = 0;
  updateClock();
  if (!player.paused && !player.ended && editor.mode === "source") editor.clock = requestAnimationFrame(animateClock);
}
function togglePlayback() {
  if (!editor || editor.mode !== "source" || framePlay.disabled) return;
  if (!player.paused && !player.ended) { player.pause(); return; }
  if (player.ended || player.currentTime >= tailTime()) player.currentTime = 0;
  player.play().catch(() => {});
}
["loadedmetadata","loadeddata","canplay","timeupdate","seeking","seeked","ended","play","pause"].forEach((ev) => {
  player.addEventListener(ev, () => {
    if (!editor) return;
    if (ev === "seeked") editor.seekAt = null;
    updateClock(); updatePlayer();
    if (ev === "play" && !editor.clock) editor.clock = requestAnimationFrame(animateClock);
  });
});
player.addEventListener("error", () => { if (editor?.mode === "source") { player.hidden = true; $("#playerError").hidden = false; updatePlayer(); } });
player.addEventListener("click", togglePlayback);
framePlay.addEventListener("click", togglePlayback);
frameNav.forEach((b) => b.addEventListener("click", () => stepFrame(b.dataset.frame)));
seek.addEventListener("input", () => {
  if (!editor) return;
  editor.scrubAt = Number(seek.value);
  paintRange(seek);
  if (!editor.scrubFrame) {
    editor.scrubFrame = requestAnimationFrame(() => { if (editor) seekTo(editor.scrubAt); });
    updatePlayer();
  }
});
seek.addEventListener("change", () => { if (editor?.scrubAt !== null && editor?.scrubAt !== undefined) seekTo(editor.scrubAt); });
seek.addEventListener("keydown", (e) => {
  const byKey = {ArrowLeft:"prev",ArrowDown:"prev",ArrowRight:"next",ArrowUp:"next",Home:"first",End:"last"};
  if (byKey[e.key]) { e.preventDefault(); stepFrame(byKey[e.key]); }
});
frameTime.addEventListener("change", () => { if (frameTime.value !== "") seekTo(Number(frameTime.value)); });
frameTime.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); frameTime.blur(); } });
$("#showSource").addEventListener("click",sourceMode);
$("#showGif").addEventListener("click",()=>showGif());
$("#closeInspector").addEventListener("click",closeEditor);
gapInput.addEventListener("input",setDirty);
gapInput.addEventListener("change", () => { if (gapInput.validity.valid) void refreshEditedGif(); });
gapInput.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); gapInput.blur(); } });
$("#clearMarks").addEventListener("click",()=>{
  if (!editor) return;
  editor.marks=[]; gapInput.value="";
  setDirty(); void refreshEditedGif();
});
$("#markFrame").addEventListener("click",() => {
  if (!editor || $("#markFrame").disabled) return;
  player.pause();
  const point = Math.round((editor.presented ?? player.currentTime) * 1000)/1000;
  if (editor.marks.includes(point)) { notify("这个时间点已经标记"); return; }
  const shot = shotFromVideo(player);
  if (shot) editor.thumbs.set(point, shot);
  if (!editor.marks.length && gapInput.value === "") gapInput.value = DEFAULT_MARK_INTERVAL;
  editor.marks.push(point); editor.marks.sort((a,b)=>a-b);
  setDirty();
});
function renderMarks() {
  if (!editor) return;
  const current = editor, j = findJob(editor.id);
  $("#markCount").textContent = editor.marks.length ? "已标记帧 · " + editor.marks.length : "已标记帧";

  const fragment = document.createDocumentFragment();
  const retained = new Set(current.marks);
  for (const at of current.thumbs.keys()) if (!retained.has(at)) current.thumbs.delete(at);
  current.shots.clear();
  editor.marks.forEach((t, idx) => {
    const span = document.createElement("span");
    span.className = "mark-item";
    const jump = document.createElement("button"), remove = document.createElement("button");
    jump.type = remove.type = "button";
    jump.className = "mark-jump";
    jump.title = "跳到 " + t.toFixed(3) + " 秒";
    const shot = document.createElement("span"), thumb = document.createElement("img"), stamp = document.createElement("span");
    shot.className = "mark-shot"; stamp.className = "mark-time";
    shot.innerHTML = '<svg aria-hidden="true"><use href="#i-film"/></svg>';
    thumb.alt = ""; thumb.hidden = true;
    const cached = current.thumbs.get(t);
    if (cached) { thumb.src = cached; thumb.hidden = false; }
    shot.append(thumb); current.shots.set(t, thumb);
    stamp.textContent = t.toFixed(3) + " s";
    jump.append(shot, stamp);
    remove.textContent = "×"; remove.dataset.op = "del-mark"; remove.className = "mark-delete";
    remove.title = "移除 " + t.toFixed(3) + " 秒的标记";
    remove.setAttribute("aria-label", remove.title);
    remove.disabled = !!j?.active;
    jump.addEventListener("click",()=>seekTo(t));
    remove.addEventListener("click",()=>{
      if (editor !== current) return;
      current.marks.splice(idx, 1);
      if (!current.marks.length) gapInput.value = "";
      setDirty(); void refreshEditedGif();
    });
    span.append(jump,remove);fragment.append(span);
  });
  if (!editor.marks.length) {
    const text = document.createElement("small"); text.textContent = "没有标记 · 转换整段";
    fragment.append(text);
  }
  const offset = marksList.scrollLeft;
  marksList.replaceChildren(fragment);
  marksList.scrollLeft = offset;
  const min = j?.source_fps ? Math.max(.02, Math.ceil(100 / j.source_fps - 1e-9)/100) : .02;
  const hint = $("#editHint");
  hint.title = gapInput.value && +gapInput.value < min ? "受源视频帧率限制，实际间隔至少 " + min + " 秒" : "";
  updatePlayer();
  void loadFrameThumbnails(current);
}
function shotFromVideo(video) {
  if (video.readyState < 2 || !video.videoWidth || !video.videoHeight) return "";
  try {
    const canvas = document.createElement("canvas"), factor = Math.min(1, 176 / video.videoWidth, 112 / video.videoHeight);
    canvas.width = Math.max(1, Math.round(video.videoWidth * factor));
    canvas.height = Math.max(1, Math.round(video.videoHeight * factor));
    canvas.getContext("2d").drawImage(video, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/jpeg", .82);
  } catch (_) { return ""; }
}
function waitForDecoded(video, event, signal) {
  return new Promise((resolve) => {
    if (signal.aborted || video.error) { resolve(false); return; }
    const timer = setTimeout(() => done(false), 6500);
    const success = () => done(true), fail = () => done(false);
    function done(ok) {
      clearTimeout(timer);
      video.removeEventListener(event, success); video.removeEventListener("error", fail);
      signal.removeEventListener("abort", fail);
      resolve(ok);
    }
    video.addEventListener(event, success, {once:true}); video.addEventListener("error", fail, {once:true});
    signal.addEventListener("abort", fail, {once:true});
  });
}
async function loadFrameThumbnails(current) {
  if (current.thumbBusy || !current.marks.some((at) => !current.thumbs.has(at))) return;
  current.thumbBusy = true;
  const signal = current.thumbAbort.signal;
  try {
    const video = current.thumbLoader ||= document.createElement("video");
    if (!video.hasAttribute("src")) {
      video.preload = "auto"; video.muted = true; video.src = mediaUrl("src", current.id);
    }
    if (video.readyState < 2 && !await waitForDecoded(video, "loadeddata", signal)) {
      for (const at of current.marks) if (!current.thumbs.has(at)) current.thumbs.set(at, "");
      return;
    }
    while (editor === current && !signal.aborted) {
      const at = current.marks.find((point) => !current.thumbs.has(point));
      if (at === undefined) break;
      const target = Math.max(0, Math.min(video.duration - .0001, at + (at > 0 ? .00051 : 0)));
      let ok = true;
      if (Math.abs(video.currentTime - target) > .000001 || video.seeking) {
        const done = waitForDecoded(video, "seeked", signal);
        video.currentTime = target;
        ok = await done;
      }
      if (editor !== current) break;
      if (!current.marks.includes(at)) continue;
      const src = ok ? shotFromVideo(video) : "";
      if (!current.thumbs.has(at)) current.thumbs.set(at, src);
      const shot = current.shots.get(at);
      if (shot && current.thumbs.get(at)) {
        shot.src = current.thumbs.get(at); shot.hidden = false;
      }
    }
  } finally { current.thumbBusy = false; }
}

/* One-key shortcuts are scoped to the source editor, never to numeric inputs or the main window. */
function normalizeShortcut(key) {
  if (typeof key !== "string") return null;
  if (key.length === 1 && /^[a-z0-9 ]$/i.test(key)) return key.toLowerCase();
  return ["ArrowLeft","ArrowRight","ArrowUp","ArrowDown","Home","End"].includes(key) ? key : null;
}
function loadEditorKeys(saved) {
  const keys = Object.fromEntries(Object.entries(DEFAULT_EDITOR_KEYS).map(([action,fallback]) =>
    [action,normalizeShortcut(saved?.[action]) ?? fallback]));
  editorKeys = new Set(Object.values(keys)).size === shortcutButtons.length ? keys : {...DEFAULT_EDITOR_KEYS};
  renderShortcutGuide();
}
function formatShortcut(key) {
  return ({" ":"空格",ArrowLeft:"←",ArrowRight:"→",ArrowUp:"↑",ArrowDown:"↓",Home:"Home",End:"End"})[key] ?? key.toUpperCase();
}
function renderShortcutGuide() {
  for (const b of shortcutButtons) {
    const action = b.dataset.shortcut, active = capturingShortcut === action;
    const key = editorKeys[action], label = b.firstElementChild.textContent;
    b.dataset.capturing = String(active);
    b.lastElementChild.textContent = active ? "按键…" : formatShortcut(key);
    b.title = active ? "按下新快捷键，Esc 取消" : "点击修改「" + label + "」快捷键";
    b.setAttribute("aria-label", label + "：" + (active ? "请按键，Esc 取消" : formatShortcut(key) + "，点击修改"));
    const target = action === "play" ? framePlay : action === "mark" ? $("#markFrame") : frameNav.find((n)=>n.dataset.frame === action);
    target?.setAttribute("aria-keyshortcuts",key === " " ? "Space" : key.length === 1 ? key.toUpperCase() : key);
  }
}
function stopShortcutCapture() {
  capturingShortcut = null;
  shortcutStatus.textContent = "";
  renderShortcutGuide();
}
shortcutGuide.addEventListener("click", (e) => {
  const b = e.target.closest("[data-shortcut]");
  if (!b || !editor || editor.mode !== "source") return;
  if (capturingShortcut === b.dataset.shortcut) { stopShortcutCapture(); return; }
  capturingShortcut = b.dataset.shortcut;
  shortcutStatus.textContent = "请按下新快捷键，按 Esc 取消";
  renderShortcutGuide();
});
inspector.addEventListener("pointerdown", (e) => {
  if (capturingShortcut && !shortcutGuide.contains(e.target)) stopShortcutCapture();
});
inspector.addEventListener("keydown", (e) => {
  if (!editor || editor.mode !== "source" || e.isComposing) return;
  if (capturingShortcut && e.key === "Tab") { stopShortcutCapture(); return; }
  if (e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;
  const key = normalizeShortcut(e.key);
  if (capturingShortcut) {
    e.preventDefault();
    e.stopPropagation();
    if (e.key === "Escape") { stopShortcutCapture(); return; }
    if (!key || e.repeat) return;
    const changed = capturingShortcut, other = Object.keys(editorKeys).find((a) => a !== changed && editorKeys[a] === key);
    const previous = editorKeys[changed];
    editorKeys = {...editorKeys,[changed]:key};
    if (other) editorKeys[other] = previous; // Swapping keeps the six commands available.
    stopShortcutCapture();
    if (previous !== key) requestEstimates(true, 90);
    return;
  }
  if (!key || e.target.closest("input,select,textarea,[contenteditable='true']")) return;
  if (key === " " && e.target.closest("#shortcutGuide button")) return;
  const action = Object.keys(editorKeys).find((a)=>editorKeys[a] === key);
  if (!action) return;
  const b = action === "play" ? framePlay : action === "mark" ? $("#markFrame") : frameNav.find((n)=>n.dataset.frame === action);
  if (!b || b.disabled) return;
  e.preventDefault();
  e.stopPropagation();
  if (!e.repeat || action !== "play" && action !== "mark") b.click();
}, true);
renderShortcutGuide();

// Cancelling the second press's default action blocks word/line selection,
// but still lets both click events run. Keyboard editing and deliberate drag selection are unchanged.
document.addEventListener("mousedown", (e) => {
  if (e.button === 0 && e.detail > 1) e.preventDefault();
}, {capture:true});

const catSpeak=$("#catSpeak"), catBubble=$("#catBubble"), catMouth=$(".cat-mouth-opening");
const catLines={
  empty:["今天揉点什么？","有视频吗？我爪子空着呢。","喵，今天也来做 GIF 吗？","来一颗视频毛球吧。"],
  wait:["都排好啦，等你按开始。","这颗先留给我，喵。","就等你发号施令啦。","毛球准备好啦！"],
  busy:["别急，正在揉呢。","这颗毛球有点倔。","等等，我再拨一下。","喵，马上就圆了。"],
  done:["整理好啦，去看看吧。","GIF 到手，喵！","整整齐齐，都在右边。","收工啦，让我伸个懒腰。"]
};
const catVoiceShapes=[
  [0,0.0,0.0,0.082,0.173,0.218,0.151,0.125,0.181,0.239,0.235,0.432,0.656,0.915,1.0,0.964,0.909,0.84,0.845,0.873,0.764,0.746,0.703,0.62,0.515,0.323,0.074,0.0,0.0,0.0,0.0,0.0,0],
  [0,0.289,0.584,0.672,0.869,1.0,0.958,0.878,0.97,0.959,0.761,0.532,0.457,0.335,0.54,0.647,0.914,0.846,0.725,0.763,0.766,0.776,0.726,0.753,0.736,0.744,0.687,0.652,0.593,0.408,0.354,0.0,0],
  [0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.467,0.696,0.724,0.692,0.9,0.991,1.0,0.929,0.913,0.809,0.693,0.636,0.509,0.355,0.206,0.264,0.4,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0],
  [0,0.0,0.0,0.0,0.29,0.516,0.628,0.692,0.766,0.856,0.976,1.0,0.974,0.963,0.952,0.914,0.823,0.675,0.515,0.357,0.279,0.284,0.233,0.283,0.21,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0],
  [0,0.0,0.0,0.0,0.0,0.048,0.151,0.3,0.56,0.638,0.729,0.746,0.886,1.0,0.995,0.822,0.611,0.449,0.394,0.356,0.287,0.312,0.328,0.307,0.298,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0],
  [0,0.0,0.0,0.0,0.0,0.279,0.481,0.603,0.623,0.761,0.969,1.0,1.0,0.97,0.88,0.614,0.577,0.432,0.347,0.213,0.167,0.304,0.347,0.389,0.4,0.334,0.247,0.0,0.0,0.0,0.0,0.0,0],
  [0,0.0,0.0,0.0,0.131,0.362,0.368,0.303,0.534,0.831,0.758,1.0,0.798,0.56,0.673,0.755,0.562,0.536,0.569,0.732,0.772,0.636,0.606,0.517,0.368,0.328,0.285,0.288,0.176,0.0,0.0,0.0,0],
  [0,0.0,0.0,0.163,0.0,0.433,0.401,0.518,0.707,0.774,0.844,0.955,1.0,0.965,0.951,0.84,0.773,0.666,0.584,0.559,0.635,0.746,0.762,0.701,0.727,0.73,0.251,0.0,0.0,0.0,0.0,0.0,0],
  [0,0.0,0.0,0.141,0.195,0.169,0.294,0.311,0.407,0.542,0.682,0.688,0.794,1.0,0.986,0.864,0.862,0.869,0.613,0.571,0.646,0.624,0.535,0.464,0.319,0.257,0.245,0.0,0.0,0.0,0.0,0.0,0]
];
let catCurrentVoice=null, catLastVoice=-1, catLastLine="", catLastTap=-Infinity, catBubbleTimer=0, catMouthFrame=0;
const catVoices=catVoiceShapes.map((shape,i)=>{
  const audio=new Audio(new URL("cat-voice-"+(i+1)+".wav",document.baseURI).href);
  audio.preload="auto";
  audio.volume=.68;
  const voice={audio,shape};
  const stop=()=>{if (catCurrentVoice===voice) closeCatMouth();};
  ["ended","error","pause"].forEach((event)=>audio.addEventListener(event,stop));
  audio.addEventListener("playing",()=>{
    if (catCurrentVoice!==voice) return;
    cancelAnimationFrame(catMouthFrame);
    animateCatMouth(voice);
  });
  return voice;
});
function closeCatMouth() {
  cancelAnimationFrame(catMouthFrame);
  catMouthFrame=0;
  catMouth.setAttribute("opacity","0");
  catCurrentVoice=null;
}
function animateCatMouth(voice) {
  if (catCurrentVoice!==voice) return;
  const {audio,shape}=voice;
  if (audio.paused || audio.ended) {closeCatMouth(); return;}
  const at=Math.min(shape.length-1,audio.currentTime/Math.max(.04,audio.duration||.5)*(shape.length-1));
  const i=Math.floor(at), f=at-i, smooth=f*f*(3-2*f);
  const open=shape[i]+((shape[i+1]??shape[i])-shape[i])*smooth;
  catMouth.setAttribute("transform","translate(113.5 57.8) scale(1 "+(.18+.82*open).toFixed(3)+") translate(-113.5 -57.8)");
  catMouth.setAttribute("opacity",String(Math.min(1,open*7)));
  catMouthFrame=requestAnimationFrame(()=>animateCatMouth(voice));
}
function speakCat() {
  const now=performance.now();
  if (catCurrentVoice || now-catLastTap<450) return;
  catLastTap=now;
  const phase=!jobs.length?"empty":jobs.some((j)=>j.active)?"busy":jobs.every((j)=>j.out)?"done":"wait";
  const lines=catLines[phase].filter((line)=>line!==catLastLine);
  catLastLine=lines[Math.floor(Math.random()*lines.length)];
  catBubble.textContent=catLastLine;
  catBubble.dataset.visible="true";
  clearTimeout(catBubbleTimer);
  catBubbleTimer=setTimeout(()=>{catBubble.dataset.visible="false";},2000);
  const choices=catVoices.filter((_,i)=>i!==catLastVoice);
  const voice=choices[Math.floor(Math.random()*choices.length)];
  catLastVoice=catVoices.indexOf(voice);
  catCurrentVoice=voice;
  voice.audio.currentTime=0;
  voice.audio.play().catch(()=>{if (catCurrentVoice===voice) closeCatMouth();});
}
catSpeak.addEventListener("click",speakCat);

/* The queue owns conversion; the scene only follows observed states. */
const scene = $("#catLane"), traveller = $("#traveller"), catSvg = $(".cat");
const displayCat = CatRig.mount(catSvg);
const metric=traveller.firstElementChild,leftPile=$("[data-input]"),rightPile=$("[data-output]");
const slots=new Map(),finishedCards=new Map();
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
// Five level, identically spaced pockets, flush with the workspace edge.
const SLOT_POSITIONS = Array.from({length:5},(_,i)=>13*i);

/* One vector fiber pattern reused by all orbs. A job keeps its color through waiting, play and exit. */
const svgNS = "http://www.w3.org/2000/svg";
const woolHues = [152, 31, 196, 285, 343, 60, 222];
function woolHue(id) {
  return woolHues[Array.from(id).reduce((h,ch)=>(Math.imul(h,31)+ch.charCodeAt(0))>>>0,0)%woolHues.length];
}
function makeWoolSymbol() {
  let seed = 251;
  const rand = () => ((seed = (Math.imul(seed,1664525) + 1013904223)>>>0) / 2**32);
  const layers = ["","",""];
  const point = (angle,radius) => (32+Math.cos(angle)*radius).toFixed(2)+" "+(32+Math.sin(angle)*radius).toFixed(2);
  for (let i=0; i<208; i++) {
    const a = (i + rand()*.9) * Math.PI / 104, bend = (rand()-.22)*.23;
    const radius = 26.4 + rand()*4.7;
    layers[i%3] += "M"+point(a,19+rand()*6)+"Q"+point(a+bend*.27,radius-2.8)+" "+point(a+bend,radius);
  }
  for (const [index,name] of ["dark","medium","light"].entries()) {
    const fiber = document.createElementNS(svgNS,"path");
    fiber.setAttribute("class","fur-"+name);
    fiber.setAttribute("d",layers[index]);
    fiber.setAttribute("fill","none");
    fiber.setAttribute("stroke-linecap","round");
    fiber.setAttribute("stroke-width",[".9","1.1",".72"][index]);
    fiber.setAttribute("opacity",[".64",".88",".78"][index]);
    $("#i-fur").append(fiber);
  }
}
if (document.createElementNS && $("#i-fur")) makeWoolSymbol();
function styleOrb(el, job, done) {
  const wool = document.createElementNS(svgNS,"svg"), fibers = document.createElementNS(svgNS,"use");
  wool.setAttribute("class","orb-hairs"); wool.setAttribute("viewBox","0 0 64 64");
  wool.setAttribute("aria-hidden","true"); fibers.setAttribute("href","#i-fur"); wool.append(fibers);
  el.style.setProperty("--fur-hue",String(woolHue(job.id)));
  const inside = document.createElement("span");
  inside.className = "orb-inner";
  const label = done ? "GIF" : "MP4";
  if (job.thumb) {
    const img = document.createElement("img");
    img.alt = "";
    img.src = mediaUrl("thumb",job.id);
    img.addEventListener("error", () => { inside.textContent = label; }, {once:true});
    inside.append(img);
  } else inside.textContent = label;
  el.classList.toggle("done",done);
  el.replaceChildren(wool,inside);
}

function drawWaiting(group) {
  // Removing the featured ball doesn't reflow the other balls.
  const live = new Map(group.map((j)=>[j.id,j]));
  for (const [id,slot] of slots) {
    if (!live.has(id)) { slot.el.remove(); slots.delete(id); }
  }
  const used = new Set([...slots.values()].map((slot)=>slot.index));
  for (const job of group) {
    let slot=slots.get(job.id);
    if (!slot) {
      const index=SLOT_POSITIONS.findIndex((_,i)=>!used.has(i));
      if (index < 0) continue;
      used.add(index);
      const el=document.createElement("span");
      el.className="orb"; el.dataset.job=job.id;
      el.style.setProperty("--orb-x",SLOT_POSITIONS[index]+"px");
      el.style.zIndex=String(10-index);
      leftPile.append(el);
      slot={index,el}; slots.set(job.id,slot);
    }
    if (slot.thumb!==!!job.thumb) {styleOrb(slot.el,job,false);slot.thumb=!!job.thumb;}
  }
}

function drawFinished(group,capacity) {
  const cards=group.slice(0,capacity), live=new Set(cards.map((j)=>j.id));
  for (const [id,card] of finishedCards) if (!live.has(id)) {card.remove();finishedCards.delete(id);}
  cards.forEach((job,index)=>{
    let card=finishedCards.get(job.id);
    if (!card) {
      card=document.createElement("span");
      card.className="orb"; card.dataset.job=job.id;
      finishedCards.set(job.id,card); rightPile.append(card);
    }
    if (card.dataset.art!==String(!!job.thumb)) {
      card.dataset.art=String(!!job.thumb);styleOrb(card,job,true);
    }
    card.dataset.slot=String(index);
  });
}

function renderScene() {
  const held=new Set([...flights.values()].map((f)=>f.id));
  const waiting=jobs.filter((j)=>(j.active||!j.out)&&!held.has(j.id));
  const done=jobs.filter((j)=>j.out&&!j.active&&!held.has(j.id)).sort((a,b)=>b.finish-a.finish);
  const layout=geometry();
  drawWaiting(waiting);drawFinished(done,layout.capacity);
  $("[data-left]").textContent=waiting.length;
  $("[data-right]").textContent=done.length;
  writeRail(layout,railShift);
}

/* Separate visual flights for each engine attempt. Nothing takes over a moving orb. */
const ARRIVE_MS=560, EXIT_MS=760, GESTURE_MS=225, FADE_MS=230;
const ease=(v)=>{const t=Math.max(0,Math.min(1,v));return t*t*(3-2*t);};
const lerp=(a,b,t)=>a+(b-a)*t;
const mixPoint=(a,b,t)=>({x:lerp(a.x,b.x,t),y:lerp(a.y,b.y,t)});
const ballSize=()=>Math.max(1,metric.offsetWidth);
function geometry() {
  const base=scene.getBoundingClientRect(), cat=catSvg.getBoundingClientRect(), rail=rightPile.getBoundingClientRect();
  const width=ballSize(), step=width+4;
  const capacity=Math.max(0,Math.floor((rail.width+4+.01)/step));
  return {base,cat,width,step,capacity,left:rail.left-base.left,top:rail.top-base.top};
}
function catPoint(x,y,g) {
  const frame=CatRig.FRAME;
  return {x:g.cat.left-g.base.left+g.cat.width*(x-frame.x)/frame.width-g.width/2,
    y:g.cat.top-g.base.top+g.cat.height*y/frame.height-g.width/2};
}
function localPoint(p,g) {
  const frame=CatRig.FRAME;
  return {x:frame.x+(p.x+g.width/2+g.base.left-g.cat.left)*frame.width/Math.max(1,g.cat.width),
    y:(p.y+g.width/2+g.base.top-g.cat.top)*frame.height/Math.max(1,g.cat.height)};
}
function drawFlight(f,p,spin) {
  f.point=p; f.angle=spin;
  f.el.style.transform="translate3d("+p.x+"px,"+p.y+"px,0) rotate("+spin+"deg)";
}
function syncFlight(f,data) {
  const edge=f.state==="exit"&&f.result==="done";
  if (f.thumb===!!data.thumb && f.edge===edge) return;
  f.thumb=!!data.thumb; f.edge=edge;
  styleOrb(f.orb,{id:f.id,thumb:f.thumb},f.edge);
}
let motionTime=performance.now(), previousFrame=null, activeKey=null, railShift=0, lastEntrance=-Infinity;
const flights=new Map();
function createFlight(cue) {
  if (flights.has(cue.key) || reducedMotion.matches || document.hidden) return;
  const el=document.createElement("div"), orb=document.createElement("span");
  el.className="traveller"; el.dataset.job=cue.id;
  orb.className="orb"; el.append(orb);
  const slot=slots.get(cue.id), g=geometry();
  const rect=(slot?.el||leftPile).getBoundingClientRect();
  const p={x:rect.left-g.base.left+(rect.width-g.width)/2,y:rect.top-g.base.top+(rect.height-g.width)/2};
  const a=0;
  // A single snapshot may contain several very short attempts. Leave visual room between these flights.
  const since=Math.max(motionTime,lastEntrance+180);
  lastEntrance=since;
  const f={key:cue.key,id:cue.id,el,orb,state:"enter",since,from:p,startAngle:a,result:null};
  flights.set(f.key,f);
  syncFlight(f,cue); drawFlight(f,p,a);
  traveller.append(el);
}
function removeFlight(f) {
  flights.delete(f.key);
  f.el.remove();
}
function clearFlights() {
  for (const f of flights.values()) removeFlight(f);
  railShift=0; lastEntrance=-Infinity;
}
function workAt(t,spin,g) {
  const pose=CatRig.work(t,Math.max(10,Math.min(28,g.width*CatRig.FRAME.width/2/Math.max(1,g.cat.width))));
  const k=ease(t/175), rest=CatRig.STILL;
  pose.left=[lerp(rest.left[0],pose.left[0],k),lerp(rest.left[1],pose.left[1],k)];
  pose.right=[lerp(rest.right[0],pose.right[0],k),lerp(rest.right[1],pose.right[1],k)];
  pose.leftReach*=k; pose.rightReach*=k; pose.spin+=spin;
  return pose;
}
function beginExit(f,time,g) {
  const t=f.state==="work"?Math.max(0,time-f.since):0;
  const pose=workAt(t,f.spin,g), last=workAt(Math.max(0,t-16),f.spin,g);
  const a=catPoint(pose.x,pose.y,g), b=catPoint(last.x,last.y,g);
  f.state="exit"; f.since=time; f.from=a; f.startAngle=pose.spin; f.pose=pose;
  f.handle={x:a.x+(a.x-b.x)*EXIT_MS/48,y:a.y+(a.y-b.y)*EXIT_MS/48};
  syncFlight(f,{thumb:f.thumb});
  drawFlight(f,a,pose.spin);
}
function exitPoint(f,t,g) {
  const u=Math.max(0,Math.min(1,t/EXIT_MS)), z=1-u;
  const target={x:g.left,y:g.top};
  // Using the current velocity at takeoff gives a continuous tangent, even mid-backstroke.
  const tail=u*u*(3-2*u);
  const p={x:z*z*z*f.from.x+3*z*z*u*f.handle.x+tail*target.x,
    y:z*z*z*f.from.y+3*z*z*u*f.handle.y+tail*target.y};
  const roll=360/(Math.PI*g.width), full=f.startAngle+(target.x-f.from.x)*roll;
  const settle=Math.round(full/360)*360-full;
  return {p,spin:f.startAngle+(p.x-f.from.x)*roll+settle*ease((u-.42)/.58)};
}
function completeFlight(cue,g) {
  const f=flights.get(cue.key);
  if (!f || f.result) return;
  f.result=cue.status;
  if (cue.thumb) syncFlight(f,{thumb:true});
  if (cue.status==="done") {
    // A short conversion can finish during arrival; do not speed up or skip the remaining arrival.
    if (f.state==="work") beginExit(f,motionTime,g);
  } else {
    f.state="fade"; f.since=motionTime;
  }
}
function writeRail(g,shift) {
  for (const card of finishedCards.values()) {
    const slot=Number(card.dataset.slot);
    const transform="translate3d("+(slot*g.step+shift)+"px,0,0)";
    if (card.style.transform!==transform) card.style.transform=transform;
  }
}
function motionFrame(stamp) {
  if (previousFrame===null) previousFrame=stamp;
  const dt=Math.max(0,Math.min(40,stamp-previousFrame));
  motionTime+=dt; previousFrame=stamp;
  if (!reducedMotion.matches && !document.hidden) {
    const g=geometry(), time=motionTime;
    let lead=null, outgoing=null, changed=false, landed=false, shift=0, leadArrival=Infinity;
    for (const f of flights.values()) {
      const t=Math.max(0,time-f.since);
      if (f.state==="enter") {
        const start=workAt(0,0,g), target=catPoint(start.x,start.y,g), u=ease(t/ARRIVE_MS);
        f.spin=f.startAngle+(target.x-f.from.x)*360/(Math.PI*g.width);
        drawFlight(f,mixPoint(f.from,target,u),lerp(f.startAngle,f.spin,u));
        if (f.key===activeKey) lead={phase:"roll",t,look:localPoint(f.point,g)};
        if (t>=ARRIVE_MS) {
          if (f.result==="done") beginExit(f,time,g);
          else {f.state="work";f.since=time;}
        }
      } else if (f.state==="work") {
        const pose=workAt(t,f.spin,g);
        drawFlight(f,catPoint(pose.x,pose.y,g),pose.spin);
        if (f.key===activeKey) lead={phase:"work",t,pose,look:pose};
      } else if (f.state==="exit") {
        const now=exitPoint(f,t,g);
        drawFlight(f,now.p,now.spin);
        if (t>=EXIT_MS) { removeFlight(f); changed=true; landed=true; continue; }
        // As the incoming product touches the rail, all prior results slide one slot together.
        if (f.since<leadArrival) {
          leadArrival=f.since;
          shift=Math.max(0,Math.min(g.step,g.step-(g.left-now.p.x)));
        }
        if (t<=GESTURE_MS+170) {
          const p=localPoint(exitPoint(f,Math.min(t,GESTURE_MS),g).p,g);
          const hand=CatRig.push(Math.min(t,GESTURE_MS),f.pose,{x:Math.min(145,p.x),y:p.y});
          outgoing=t<=GESTURE_MS
            ? {phase:"push",t,pose:hand,look:localPoint(now.p,g)}
            : {phase:"release",t:t-GESTURE_MS,pose:CatRig.rest(t-GESTURE_MS,hand),look:localPoint(now.p,g)};
        }
      } else if (f.state==="fade") {
        f.el.style.opacity=String(1-ease(t/FADE_MS));
        if (t>=FADE_MS) {removeFlight(f);changed=true;}
      }
    }
    const limit=.28*dt;
    railShift=landed?0:railShift+Math.max(-limit,Math.min(limit,shift-railShift));
    if (changed) renderScene();
    writeRail(g,railShift);
    const focus=(lead?.phase==="work"?lead:outgoing||lead)||{phase:"idle",t:0};
    displayCat(time,focus.phase,focus.t,focus.pose||null,focus.look||null);
  }
  requestAnimationFrame(motionFrame);
}
requestAnimationFrame(motionFrame);

function updateCat(state={}) {
  const g=geometry();
  activeKey=state.running_key??null;
  if (reducedMotion.matches || document.hidden) {
    clearFlights();
  } else {
    for (const item of state.cues||[]) {
      if (item.phase==="start") createFlight(item);
      else if (item.phase==="end") completeFlight(item,g);
    }
    // Renderer reloads still show the current task; normal handoffs use the ordered transitions.
    const current=activeKey&&findJob(state.running_id);
    if (current) {
      if (!flights.has(activeKey)) createFlight({key:activeKey,id:current.id,thumb:current.thumb});
      const f=flights.get(activeKey);
      if (f) syncFlight(f,current);
    }
  }
  renderScene();
}
function syncMotionPreference() {
  if (reducedMotion.matches || document.hidden) {
    clearFlights();renderScene();
    displayCat(motionTime,"settled",0,null,null);
  } else refresh();
}
reducedMotion.addEventListener("change",syncMotionPreference);
document.addEventListener("visibilitychange",syncMotionPreference);
if (typeof ResizeObserver==="function") new ResizeObserver(()=>renderScene()).observe(rightPile);
if (reducedMotion.matches) syncMotionPreference();

async function boot() {
  if (connected) return;
  connected = true;
  try {
    const {prefs} = await call("prefs");
    controls.percent.value = prefs.percent ?? 50;
    originalSize.checked = +controls.percent.value === 100;
    if (!originalSize.checked) customPercent = +controls.percent.value;
    preferredFps = Math.max(2,Math.min(30,Number(prefs.fps) || 12));
    controls.colors.value = colors.includes(prefs.colors) ? colors.indexOf(prefs.colors) : 3;
    if (prefs.dither && Array.from(controls.dither.options).some((o)=>o.value===prefs.dither)) controls.dither.value=prefs.dither;
    controls.loop.checked = prefs.loop !== false;
    outputDir = prefs.out_dir || "";
    loadEditorKeys(prefs.editor_keys);
  } catch (e) { notify(e.message,true); }
  renderSettings(); refresh();
}
window.converter?.onQueueChange?.(()=>refresh());
if (window.converter?.request) boot();
setTimeout(()=>{
  if (!connected) { $("#environment").hidden=false; $("#environment").textContent="尚未连接桌面引擎，请关闭窗口后重新打开 Meow MP42GIF.exe。"; }
},5500);
