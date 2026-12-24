'''Electron 版共用的本地转换核心，操作仅通过工作进程 stdio。'''
from __future__ import annotations
from collections import deque
import json
import logging
import mimetypes
import os
from pathlib import Path
import re
import secrets
import shutil
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit
import app as core

VERSION = "2.3.7"
WEB = Path(__file__).resolve().parents[1] / "desktop_web"
APP_DATA = Path(os.environ.get("LOCALAPPDATA", Path.home())) / "MP42GIF-Electron"
STATIC = {"index.html", "desktop.css", "desktop.js", "cat-rig.js"} | {f"cat-voice-{i}.wav" for i in range(1, 10)}
LOG = logging.getLogger("mp42gif.worker")

class UserError(Exception):
    pass


class Engine:
    def __init__(self, prefs_path=None):
        self.session = tempfile.TemporaryDirectory(prefix="mp42gif-desktop-")
        core.TMP_DIR = Path(self.session.name)
        core.THUMB_DIR = core.TMP_DIR / "thumb"
        core.UPLOAD_DIR = core.TMP_DIR / "unused"
        core.THUMB_DIR.mkdir()
        self.prefs_path = prefs_path or APP_DATA / "settings.json"
        self.prefs_lock = threading.Lock()
        self.import_lock = threading.Lock()
        self.preview_lock = threading.Lock()
        self.preview_job = None
        self.previews = {}
        self.closed = False
        self.completion_counter = 0
        self.finish_order = {}
        self.pending = {}
        self.cue_seq = 0
        self.cues = deque(maxlen=512)
        self.notify_queue = None

    def get_state(self, after_cue=0):
        with core.LOCK:
            jobs = []
            for jid in core.ORDER:
                j = core.JOBS[jid]
                row = core.job_public(j)
                row["active"] = j["_active"]
                row["thumb"] = bool(j["thumb"])
                row["finish"] = self.finish_order.get(jid, 0)
                jobs.append(row)
            current = next((j["id"] for j in jobs if j["active"] and j["status"] == "running"), None)
            key = core.JOBS[current].get("_cue_key") if current else None
            cues = [cue for cue in self.cues if cue["seq"] > after_cue]
            cursor = self.cue_seq
        return {"version": VERSION, "ffmpeg": bool(core.FFMPEG), "jobs": jobs,
                "running_id": current, "running_key": key, "cues": cues, "cue_cursor": cursor}

    def add_paths(self, paths):
        if not core.FFMPEG:
            raise UserError("未找到 ffmpeg.exe。请完整解压，保留程序同目录的 ffmpeg.exe。")
        if not self.import_lock.acquire(blocking=False):
            raise UserError("正在导入上一批视频")
        try:
            ready = []
            for raw in paths:
                if self.closed:
                    break
                p = Path(raw)
                if p.is_dir():
                    ready.extend(sorted(f for f in p.rglob("*") if f.suffix.lower() in core.VIDEO_EXT and f.is_file()))
                elif p.is_file() and p.suffix.lower() in core.VIDEO_EXT:
                    ready.append(p)
            with core.LOCK:
                known = {os.path.normcase(j["path"]) for j in core.JOBS.values()}
            ids, skipped = [], 0
            for p in ready:
                if self.closed:
                    break
                p = p.resolve()
                key = os.path.normcase(str(p))
                if key in known:
                    skipped += 1
                    continue
                jid = core.add_one(p)
                if jid:
                    with core.LOCK:
                        j = core.JOBS[jid]
                        if not j["w"] or not j["h"]:
                            j.update(status="error", msg="未能读取此视频的画面")
                    known.add(key)
                    ids.append(jid)
            return {"ids": ids, "skipped": skipped}
        finally:
            self.import_lock.release()

    def start(self, ids, raw):
        if not core.FFMPEG:
            raise UserError("未找到 ffmpeg.exe")
        if not isinstance(ids, list):
            raise UserError("没有选择任务")
        opts = core.normal_opts(raw)
        if opts["out_dir"]:
            out = Path(opts["out_dir"])
            if not out.is_dir():
                raise UserError("输出文件夹不存在，请重新选择")
        with core.LOCK:
            selected = {jid for jid in ids if isinstance(jid, str)}
            targets = [core.JOBS[j] for j in core.ORDER if j in selected and
                       not core.JOBS[j]["_active"] and core.JOBS[j]["w"] and core.JOBS[j]["h"]]
            for job in targets:
                job.update(status="queued", progress=0.0, msg="", _active=True)
                self.pending[job["id"]] = core.POOL.submit(self._convert, job, opts, tuple(job["marks"]), job["gap_ms"])
        return {"count": len(targets)}

    def _convert(self, job, opts, marks, gap):
        with core.LOCK:
            self.pending.pop(job["id"], None)
        core.run_job(job, opts, marks, gap, self._record_finish, self._queue_cue)

    def _queue_cue(self, phase, job):
        # Run under the core lock; the state and lifecycle journal describe the same instant.
        self.cue_seq += 1
        if phase == "start":
            job["_cue_key"] = self.cue_seq
        self.cues.append({"seq": self.cue_seq, "key": job["_cue_key"], "id": job["id"],
                          "phase": phase, "status": job["status"], "thumb": bool(job["thumb"])})
        if self.notify_queue is not None:
            self.notify_queue()

    def _record_finish(self, job):
        # Called with the core lock held; publish result and completion order together.
        self.completion_counter += 1
        self.finish_order[job["id"]] = self.completion_counter

    def cancel(self, jid):
        with core.LOCK:
            targets = list(core.JOBS.values()) if jid == "*" else [core.JOBS.get(jid)]
            for job in targets:
                if job:
                    core.cancel_job(job)
                    pending = self.pending.get(job["id"])
                    if pending is not None and pending.cancel():
                        self.pending.pop(job["id"], None)
                        job["_active"] = False

    def remove(self, jid):
        with core.LOCK:
            targets = ([i for i in core.ORDER if core.JOBS[i]["status"] == "done" and not core.JOBS[i]["_active"]]
                       if jid == "done" else [jid])
            gone = []
            for i in targets:
                j = core.JOBS.get(i)
                if j and j["_active"]:
                    raise UserError("请先取消这条转换")
                if j:
                    gone.append(core.JOBS.pop(i))
                    core.ORDER.remove(i)
                    self.finish_order.pop(i, None)
        for j in gone:
            core.forget(j)
        return {"count": len(gone)}

    @staticmethod
    def _job(jid):
        job = core.JOBS.get(jid)
        if not job:
            raise UserError("这条任务已移除")
        return job

    def save_marks(self, data):
        with core.LOCK:
            j = self._job(data.get("id"))
            if j["_active"]:
                raise UserError("请先等这条转换完成")
            marks, gap = core.checked_marks(data, j["dur"])
            if marks != j["marks"] or gap != j["gap_ms"]:
                status = "done" if j["out"] else "ready"
                j.update(marks=marks, gap_ms=gap, status=status, msg="", est=0,
                         est_pending=False, est_sig_pending=None, est_for=None)
                if not j["out"]:
                    j["progress"] = 0.0
            return {"marks": marks, "gap_ms": gap}

    def preview(self, data):
        if not self.preview_lock.acquire(blocking=False):
            raise UserError("正在生成另一份抽帧预览，请稍后重试")
        tmp = None
        try:
            with core.LOCK:
                j = self._job(data.get("id"))
                marks, gap = core.checked_marks(data, j["dur"])
                opts, gap = core.conversion_options(j, core.normal_opts(data.get("opts") or {}), gap)
                if not marks:
                    raise UserError("请先标记一帧")
                if not core.FFMPEG:
                    raise UserError("未找到 ffmpeg.exe")
                if self.closed:
                    raise UserError("程序正在退出")
                preview_job = {"path": j["path"], "dur": j["dur"], "status": "running"}
                self.preview_job = preview_job
            token = secrets.token_hex(14)
            tmp = core.TMP_DIR / ("preview-" + token + ".gif")
            with tempfile.TemporaryDirectory(dir=core.TMP_DIR, prefix="frames-") as work:
                rendered = Path(work) / "preview.gif"
                core.encode_once(preview_job, rendered, opts, marks, gap)
                rendered.replace(tmp)
            with core.LOCK:
                self.previews[token] = tmp
                while len(self.previews) > 8:
                    oldest = next(iter(self.previews))
                    try:
                        self.previews.pop(oldest).unlink(missing_ok=True)
                    except OSError:
                        pass
            return {"token": token, "size": tmp.stat().st_size}
        except core.JobError as exc:
            raise UserError(str(exc)) from exc
        finally:
            self.preview_job = None
            self.preview_lock.release()

    def media(self, kind, key):
        with core.LOCK:
            if kind == "draft":
                return self.previews.get(key)
            job = core.JOBS.get(key)
            if not job:
                return None
            if kind == "thumb" and job["thumb"]:
                return core.THUMB_DIR / (key + ".jpg")
            if kind == "src":
                return Path(job["path"])
            if kind == "gif" and job["out"]:
                return Path(job["out"])
        return None

    def output(self, jid=None):
        with core.LOCK:
            if jid:
                path = self._job(jid).get("out")
            else:
                finished = [j for j in core.JOBS.values() if j.get("out")]
                last = max(finished, key=lambda j: self.finish_order.get(j["id"], 0), default=None)
                path = last and last["out"]
        if not path or not Path(path).is_file():
            raise UserError("尚无可用的 GIF，或文件已被移动")
        return Path(path)

    def read_prefs(self):
        with self.prefs_lock:
            try:
                value = json.loads(self.prefs_path.read_text(encoding="utf-8"))
                return value if isinstance(value, dict) else {}
            except (OSError, ValueError):
                return {}

    def write_prefs(self, value):
        opts = core.normal_opts(value)
        keys = value.get("editor_keys")
        actions = ("first", "prev", "play", "next", "last", "mark")
        if isinstance(keys, dict):
            clean = {action: keys.get(action) for action in actions}
            if all(isinstance(key, str) and re.fullmatch(r"[a-z0-9 ]|Arrow(Left|Right|Up|Down)|Home|End", key)
                   for key in clean.values()) and len(set(clean.values())) == len(actions):
                opts["editor_keys"] = clean
        with self.prefs_lock:
            self.prefs_path.parent.mkdir(parents=True, exist_ok=True)
            tmp = self.prefs_path.with_suffix(".tmp")
            tmp.write_text(json.dumps(opts, ensure_ascii=False), encoding="utf-8")
            tmp.replace(self.prefs_path)

    def has_active(self):
        with core.LOCK:
            return any(j["_active"] for j in core.JOBS.values()) or self.preview_job is not None

    def close(self):
        self.closed = True
        self.cancel("*")
        if self.preview_job is not None:
            core.cancel_job(self.preview_job)
        core.POOL.shutdown(wait=True, cancel_futures=True)
        core.EST_POOL.shutdown(wait=True, cancel_futures=True)
        core.PROBE_POOL.shutdown(wait=True, cancel_futures=True)
        with self.preview_lock, self.import_lock:
            self.session.cleanup()


class MediaHandler(BaseHTTPRequestHandler):
    """Capability URL；不开放任何写操作、目录列表或任意路径读取。"""
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        host = f"127.0.0.1:{self.server.server_port}"
        if self.headers.get("Host") != host or self.headers.get("Sec-Fetch-Site") == "cross-site":
            self.send_error(403)
            return
        path = urlsplit(self.path).path
        prefix = "/" + self.server.capability + "/"
        if not path.startswith(prefix):
            self.send_error(404)
            return
        key = path[len(prefix):] or "index.html"
        if key in STATIC:
            file = WEB / key
        else:
            media = re.fullmatch(r"(src|gif|thumb|draft)/([a-zA-Z0-9]+)", key)
            file = self.server.engine.media(*media.groups()) if media else None
        if not file:
            self.send_error(404)
            return
        try:
            fp = file.open("rb")
        except OSError:
            self.send_error(404)
            return
        with fp:
            size = os.fstat(fp.fileno()).st_size
            start, end, code = 0, size - 1, 200
            value = self.headers.get("Range")
            if value:
                match = re.fullmatch(r"bytes=(\d*)-(\d*)", value)
                if match:
                    a, b = match.groups()
                    if a:
                        start = int(a)
                        end = min(end, int(b)) if b else end
                    elif b:
                        start = max(0, size - int(b))
                    else:
                        match = None
                if not match or start >= size or start > end:
                    self.send_response(416)
                    self.send_header("Content-Range", f"bytes */{size}")
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                code = 206
            mime = core.MIME.get(file.suffix.lower()) or mimetypes.guess_type(file.name)[0] or "application/octet-stream"
            self.send_response(code)
            self.send_header("Content-Type", mime)
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("Content-Length", str(max(0, end - start + 1)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Cross-Origin-Resource-Policy", "same-origin")
            self.send_header("Referrer-Policy", "no-referrer")
            if key in STATIC:
                # 只允许本地打包的脚本，不允许远程代码。
                self.send_header("Content-Security-Policy", "default-src 'none'; script-src 'self'; "
                                 "style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; "
                                 "media-src 'self' blob:; connect-src 'self'; object-src 'none'; "
                                 "frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
            if code == 206:
                self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
            self.end_headers()
            if self.command == "HEAD":
                return
            try:
                fp.seek(start)
                remain = end - start + 1
                while remain > 0:
                    block = fp.read(min(remain, 1024 * 128))
                    if not block:
                        break
                    self.wfile.write(block)
                    remain -= len(block)
            except (ConnectionError, OSError):
                pass


def media_server(engine):
    srv = ThreadingHTTPServer(("127.0.0.1", 0), MediaHandler)
    srv.engine = engine
    srv.capability = secrets.token_urlsafe(24)
    return srv, f"http://127.0.0.1:{srv.server_port}/{srv.capability}/"
