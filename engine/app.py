#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""双遍调色板、抽帧编码、体积估算与并发队列。由 Electron 工作进程调用。"""

import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from fractions import Fraction
from pathlib import Path


CREATE_NO_WINDOW = 0x08000000 if os.name == "nt" else 0

# ---------------------------------------------------------------- 路径 / ffmpeg

if getattr(sys, "frozen", False):
    ROOT = Path(getattr(sys, "_MEIPASS", Path(sys.executable).parent))
    EXE_DIR = Path(sys.executable).parent
else:
    ROOT = Path(__file__).resolve().parent
    EXE_DIR = ROOT

DROP_OUT_DIR = Path.home() / "Downloads" / "MP42GIF"


def _find_exe(name):
    cands = [
        EXE_DIR / f"{name}.exe",
        EXE_DIR / "bin" / f"{name}.exe",
        EXE_DIR / "tools" / f"{name}.exe",
        ROOT / f"{name}.exe",
        Path(r"C:\ffmpeg\bin") / f"{name}.exe",
    ]
    for c in cands:
        try:
            if c.is_file():
                return str(c)
        except OSError:
            pass
    return shutil.which(name)


FFMPEG = _find_exe("ffmpeg")
FFPROBE = _find_exe("ffprobe")

VIDEO_EXT = {".mp4", ".mov", ".m4v", ".webm", ".mkv", ".avi", ".flv", ".wmv", ".mpg", ".mpeg", ".ts"}

# ---------------------------------------------------------------- 状态

LOCK = threading.RLock()
JOBS = {}          # id -> dict
ORDER = []         # 显示顺序
POOL = ThreadPoolExecutor(max_workers=1)  # Meow 一次只转换一条，等待队列按提交顺序执行
OUTPUT_LOCK = threading.Lock()
SEQ = 0


def now():
    return time.time()


def new_id():
    global SEQ
    with LOCK:
        SEQ += 1
        return f"j{SEQ}"


def job_public(j):
    keys = ("id", "name", "path", "dur", "w", "h", "source_fps", "marks", "gap_ms", "uploaded", "status",
            "progress", "msg", "out", "out_size", "est", "est_pending", "est_for",
            "thumb", "used", "cost", "src_size")
    return {k: j.get(k) for k in keys}


# ---------------------------------------------------------------- 探测

DUR_RE = re.compile(r"Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)")
FPS_RE = re.compile(r"(?:^|,\s*)(\d+(?:\.\d+)?)\s+fps\b")
TBR_RE = re.compile(r"(?:^|,\s*)(\d+(?:\.\d+)?)\s+tbr\b")
VIDEO_LINE_RE = re.compile(r"^\s*Stream .*?: Video:.*$", re.M)
RES_RE = re.compile(r",\s*(\d{2,5})x(\d{2,5})[\s,\[]")
ROT_RE = re.compile(r"rotation of\s*(-?\d+(?:\.\d+)?)\s*degrees")
ROT2_RE = re.compile(r"rotate\s*:\s*(-?\d+)")


def _run(cmd, timeout=60):
    return subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8",
                          errors="replace", timeout=timeout,
                          creationflags=CREATE_NO_WINDOW)


def parse_rate(rate):
    try:
        fps = float(Fraction(str(rate)))
        return fps if math.isfinite(fps) and fps > 0 else None
    except (TypeError, ValueError, ZeroDivisionError, OverflowError):
        return None


def probe(path):
    """探测显示尺寸、时长和视频流帧率。"""
    dur, w, h, rot, fps = 0.0, 0, 0, 0, None
    if FFPROBE:
        try:
            p = _run([FFPROBE, "-v", "error", "-print_format", "json",
                      "-show_format", "-show_streams", str(path)], timeout=40)
            if p.returncode == 0 and p.stdout.strip():
                d = json.loads(p.stdout)
                try:
                    dur = float(d.get("format", {}).get("duration") or 0)
                except (TypeError, ValueError):
                    dur = 0.0
                for s in d.get("streams", []):
                    if s.get("codec_type") == "video":
                        fps = parse_rate(s.get("avg_frame_rate")) or parse_rate(s.get("r_frame_rate"))
                        w = int(s.get("width") or 0)
                        h = int(s.get("height") or 0)
                        for sd in s.get("side_data_list") or []:
                            if "rotation" in sd:
                                try:
                                    rot = int(float(sd["rotation"]))
                                except (TypeError, ValueError):
                                    pass
                        tags = s.get("tags") or {}
                        if not rot and "rotate" in tags:
                            try:
                                rot = int(float(tags["rotate"]))
                            except (TypeError, ValueError):
                                pass
                        break
                if not dur:
                    for s in d.get("streams", []):
                        try:
                            dur = max(dur, float(s.get("duration") or 0))
                        except (TypeError, ValueError):
                            pass
        except Exception:
            pass

    if not dur or not w or not h or fps is None:
        try:
            cmd = [FFMPEG, "-hide_banner", "-i", str(path)]
            parsed = Path(str(path))
            # 内部测试用的伪路径不探测，直接返回
            if parsed.exists():
                p = _run(cmd, timeout=40)
                txt = (p.stderr or "") + (p.stdout or "")
                if not dur:
                    m = DUR_RE.search(txt)
                    if m:
                        dur = int(m.group(1)) * 3600 + int(m.group(2)) * 60 + float(m.group(3))
                video_line = VIDEO_LINE_RE.search(txt)
                if video_line and fps is None:
                    line = video_line.group()
                    rate = FPS_RE.search(line) or TBR_RE.search(line)
                    fps = parse_rate(rate.group(1)) if rate else None
                if not w or not h:
                    m = RES_RE.search(video_line.group()) if video_line else None
                    if m:
                        w, h = int(m.group(1)), int(m.group(2))
                if not rot:
                    m = ROT_RE.search(txt) or ROT2_RE.search(txt)
                    if m:
                        try:
                            rot = int(float(m.group(1)))
                        except ValueError:
                            rot = 0
        except Exception:
            pass

    if rot and abs(rot) % 180 == 90 and w and h:
        w, h = h, w
    return {"dur": round(max(0.0, dur), 3), "w": w, "h": h, "source_fps": fps}


def estimate_size(w, h, fps, sec):
    """兜底用的粗估（采样算不出来时用）。"""
    if not (w and h and sec):
        return 0
    return max(1, int(w * h * fps * sec * 0.95 / 8))


def make_thumb(job):
    src = job["path"]
    dst = THUMB_DIR / f"{job['id']}.jpg"
    t = 0.6 if (job.get("dur") or 0) > 1.2 else 0.1
    cmd = [FFMPEG, "-hide_banner", "-y", "-ss", f"{t:.2f}", "-i", src,
           "-frames:v", "1", "-vf", "scale=200:-2:flags=bilinear",
           "-q:v", "5", str(dst)]
    try:
        _run(cmd, timeout=40)
    except Exception:
        return None
    if dst.is_file() and dst.stat().st_size > 0:
        job["thumb"] = f"/api/thumb?id={job['id']}&v={int(dst.stat().st_mtime)}"
    return job.get("thumb")


# ---------------------------------------------------------------- 转换

DITHERS = {"bayer:bayer_scale=3", "sierra2_4a", "none"}


def normal_opts(raw):
    def bounded(key, default, low, high):
        try:
            return max(low, min(high, int(raw.get(key, default))))
        except (TypeError, ValueError, OverflowError):
            return default

    colors = bounded("colors", 256, 32, 256)
    dither = raw.get("dither")
    return {
        "percent": 100 if raw.get("original_size") is True else bounded("percent", 50, 1, 100),
        "fps": bounded("fps", 12, 2, 30),
        "colors": colors if colors in (32, 64, 128, 256) else 256,
        "dither": dither if isinstance(dither, str) and dither in DITHERS else "bayer:bayer_scale=3",
        "loop": raw.get("loop") is not False,
        "out_dir": str(raw.get("out_dir") or "").strip(),
    }


def settings_key(opts):
    return tuple(opts[k] for k in ("percent", "fps", "colors", "dither", "loop"))


def conversion_options(job, opts, gap_ms):
    """每条任务独立限制帧率。手动间隔以 GIF 的 0.01 秒为一档。"""
    fps = job.get("source_fps")
    if fps:
        opts = {**opts, "fps": min(opts["fps"], math.floor(fps) if fps >= 2 else fps)}
        if gap_ms is not None:
            gap_ms = max(gap_ms, math.ceil(100 / fps - 1e-9) * 10)
    return opts, gap_ms


def encode_key(opts, marks, gap_ms):
    return (*settings_key(opts), tuple(marks), gap_ms if marks else None)


def ff_rate(fps):
    return str(Fraction(fps).limit_denominator(1000000))


def scale_filter(percent):
    # GIF 不要求偶数尺寸。宽高分别按百分比四舍五入，100% 保留原像素。
    return (f"scale='max(1,floor(iw*{percent}/100+0.5))':"
            f"'max(1,floor(ih*{percent}/100+0.5))':flags=lanczos,setsar=1")


def build_graph(opts, scaled=False):
    vf = "" if scaled else f"fps={ff_rate(opts['fps'])}:eof_action=pass,{scale_filter(opts['percent'])},"
    return (
        f"[0:v]{vf}split[a][b];"
        f"[a]palettegen=max_colors={opts['colors']}:stats_mode=full[p];"
        f"[b][p]paletteuse=dither={opts['dither']}:diff_mode=rectangle[g]"
    )


class JobError(Exception):
    pass


def start_ffmpeg(job, cmd, **kwargs):
    with LOCK:
        if job["status"] == "canceled":
            raise JobError("已取消")
        proc = subprocess.Popen(cmd, stdin=subprocess.DEVNULL,
                                creationflags=CREATE_NO_WINDOW, **kwargs)
        job["_proc"] = proc
        return proc


def extract_mark(job, at, path_out, opts):
    # 准确定位播放头上显示的帧：从时间点前少量解码，取不晚于该点的最后一帧。
    # 短片和低帧率素材找不到时扩大窗口；窗口长度有限，避免全视频驻内存。
    for window in (0.25, 1.0, 4.0, 12.0):
        anchor = max(0.0, at - window)
        end = at - anchor + 0.0006  # 毫秒取整容差
        vf = f"trim=end={end:.6f},{scale_filter(opts['percent'])},format=rgb24,reverse"
        cmd = [FFMPEG, "-hide_banner", "-nostdin", "-y", "-loglevel", "error",
               "-ss", f"{anchor:.6f}", "-i", job["path"], "-map", "0:v:0", "-an",
               "-filter_threads", "2", "-vf", vf, "-frames:v", "1", "-threads", "1",
               "-update", "1", str(path_out)]
        proc = start_ffmpeg(job, cmd, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        try:
            _, stderr = proc.communicate(timeout=120)
        except subprocess.TimeoutExpired as e:
            proc.kill()
            proc.communicate()
            raise JobError(f"提取 {at:.3f} 秒画面超时") from e
        finally:
            job["_proc"] = None
        if job["status"] == "canceled":
            raise JobError("已取消")
        if proc.returncode == 0 and path_out.is_file() and path_out.stat().st_size:
            return
        if proc.returncode != 0:
            detail = stderr.decode("utf-8", "replace").strip().splitlines()
            raise JobError(f"提取 {at:.3f} 秒画面失败" + (f"：{detail[-1]}" if detail else ""))
        if anchor == 0:
            break
    raise JobError(f"{at:.3f} 秒没有解码出画面，请尝试附近的时间点")


def encode_once(job, path_out, opts, marks, gap_ms):
    cmd = [FFMPEG, "-hide_banner", "-nostdin", "-y"]
    total = job.get("dur") or 0
    delay_cs = min(65535, round(100 / opts["fps"]))
    if marks:
        for i, at in enumerate(marks):
            extract_mark(job, at, path_out.parent / f"frame-{i:06d}.png", opts)
            job["progress"] = 0.8 * (i + 1) / len(marks)
        rate = f"1000/{gap_ms}" if gap_ms is not None else ff_rate(opts["fps"])
        if gap_ms is not None:
            delay_cs = min(65535, gap_ms // 10)
        cmd += ["-framerate", rate, "-start_number", "0", "-i", str(path_out.parent / "frame-%06d.png")]
        total = len(marks) * (gap_ms / 1000 if gap_ms is not None else 1 / opts["fps"])
    else:
        cmd += ["-i", job["path"]]
    # 不循环必须显式设置 -1，FFmpeg 的默认行为是无限循环。设定最后一帧延时，兼容单帧。
    cmd += ["-filter_complex_threads", "2", "-filter_complex", build_graph(opts, bool(marks)),
            "-map", "[g]", "-an", "-loop", "0" if opts["loop"] else "-1",
            "-final_delay", str(delay_cs),
            "-f", "gif", "-progress", "pipe:1", "-nostats", "-loglevel", "error", str(path_out)]

    proc = start_ffmpeg(job, cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    base = 0.8 if marks else 0.0

    errbuf = []

    def drain():
        try:
            for line in proc.stderr:
                errbuf.append(line.decode("utf-8", "replace"))
                if len(errbuf) > 300:
                    del errbuf[:150]
        except Exception:
            pass

    th = threading.Thread(target=drain, daemon=True)
    th.start()

    total = max(0.001, total)
    try:
        for raw in proc.stdout:
            line = raw.decode("ascii", "replace").strip()
            if not line or "=" not in line:
                continue
            k, _, v = line.partition("=")
            if k == "out_time_us":
                try:
                    us = int(v)
                except ValueError:
                    continue
                if us >= 0:
                    job["progress"] = min(0.995, base + (1 - base) * (us / 1e6) / total)
            elif k == "progress" and v == "end":
                job["progress"] = 0.995
    finally:
        try:
            proc.wait(timeout=30)
        except subprocess.TimeoutExpired:
            proc.kill()
        th.join(timeout=3)
        job["_proc"] = None

    if job["status"] == "canceled":
        raise JobError("已取消")
    if proc.returncode != 0:
        tail = "".join(errbuf[-6:]).strip()
        raise JobError(tail or f"ffmpeg 退出码 {proc.returncode}")
    if not path_out.is_file() or path_out.stat().st_size == 0:
        raise JobError("没有生成输出文件")


def safe_out_path(src_path, out_dir, name_hint=None):
    stem = Path(name_hint or src_path).stem
    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    target = out_dir / f"{stem}.gif"
    i = 2
    while target.exists():
        target = out_dir / f"{stem}-{i}.gif"
        i += 1
    return target


def run_job(job, opts, marks, gap_ms, on_finish=None, on_transition=None):
    opts, gap_ms = conversion_options(job, opts, gap_ms)
    sig = encode_key(opts, marks, gap_ms)
    began = False
    try:
        with LOCK:
            if job["status"] == "canceled":
                return
            job["status"] = "running"
            began = True
            if on_transition is not None:
                on_transition("start", job)
        t0 = now()
        out_dir = opts["out_dir"] or (DROP_OUT_DIR if job["uploaded"] else Path(job["path"]).parent)
        with tempfile.TemporaryDirectory(prefix="convert-", dir=TMP_DIR) as work:
            tmp = Path(work) / "result.gif"
            encode_once(job, tmp, opts, marks, gap_ms)
            # 输出重名保护，两个任务即使同名也不会相互覆盖。
            with OUTPUT_LOCK:
                if job["status"] == "canceled":
                    return
                final = safe_out_path(job["path"], out_dir, job["name"])
                shutil.move(str(tmp), str(final))
        size = final.stat().st_size
        with LOCK:
            if job["status"] != "canceled":
                job.update(out=str(final), out_size=size, progress=1.0, status="done",
                           cost=round(now() - t0, 1), _out_sig=sig, used={"percent": opts["percent"],
                           "fps": opts["fps"], "frames": len(marks), "gap_ms": gap_ms if marks else None, "loop": opts["loop"]})
                if job["est_sig_pending"] == sig:
                    job.update(est=0, est_pending=False)
                if on_finish is not None:
                    on_finish(job)
    except Exception as e:
        with LOCK:
            if job["status"] != "canceled":
                job.update(status="error", msg=str(e)[:600], progress=0.0)
    finally:
        with LOCK:
            job["_active"] = False
            if began and on_transition is not None:
                on_transition("end", job)


def cancel_job(job):
    with LOCK:
        if job["status"] in ("running", "queued"):
            job["status"] = "canceled"
            job["msg"] = "已取消"
    p = job.get("_proc")
    if p is not None:
        try:
            p.kill()
        except Exception:
            pass


def forget(job):
    """从列表里去掉一个任务，顺手清理临时文件。"""
    jid = job.get("id")
    src = job.get("path") or ""
    try:
        pp = Path(src)
        if pp.parent == UPLOAD_DIR and pp.is_file():
            pp.unlink()
    except OSError:
        pass
    for f in (THUMB_DIR / f"{jid}.jpg",):
        try:
            f.unlink()
        except OSError:
            pass


def add_one(pp, quiet=False, upload_name=None):
    pp = Path(pp)
    if pp.suffix.lower() not in VIDEO_EXT:
        return None
    info = probe(pp)
    if upload_name is not None and not (info["w"] and info["h"]):
        return None
    jid = new_id()
    job = {
        "id": jid, "name": upload_name or pp.name, "path": str(pp), "uploaded": upload_name is not None,
        "dur": info["dur"], "w": info["w"], "h": info["h"], "source_fps": info["source_fps"],
        "marks": [], "gap_ms": None, "status": "ready", "_active": False,
        "progress": 0.0, "msg": "", "out": "", "out_size": 0,
        "thumb": "", "used": None, "cost": 0,
        "est": 0, "est_pending": False, "est_sig_pending": None, "est_for": None, "_out_sig": None,
        "src_size": pp.stat().st_size if pp.exists() else 0,
    }
    with LOCK:
        JOBS[jid] = job
        ORDER.append(jid)
    try:
        PROBE_POOL.submit(make_thumb, job)
    except Exception:
        pass
    return jid


PROBE_POOL = ThreadPoolExecutor(max_workers=4)
EST_POOL = ThreadPoolExecutor(max_workers=2)
EST_CAP = 80           # 一次最多采样估算这么多个，超出的先用公式兜底


def sample_est(job, opts, sig, marks, gap):
    """整段取第一秒；抽帧模式均匀取至多 3 个标记，以实际编码粗估。"""
    est = 0
    try:
        with LOCK:
            if job["id"] not in JOBS or job["est_sig_pending"] != sig or sig == job["_out_sig"]:
                return
        with tempfile.TemporaryDirectory(prefix="estimate-", dir=TMP_DIR) as work:
            tmp = Path(work) / "sample.gif"
            if marks:
                points = marks if len(marks) <= 3 else (marks[0], marks[len(marks) // 2], marks[-1])
                sample = {"path": job["path"], "dur": job["dur"], "status": "running"}
                encode_once(sample, tmp, opts, points, gap)
                ratio = len(marks) / len(points)
            else:
                sec = job["dur"]
                take = min(1.0, sec)
                cmd = [FFMPEG, "-hide_banner", "-nostdin", "-loglevel", "error", "-t", f"{take:.3f}",
                       "-i", job["path"], "-filter_complex_threads", "1", "-filter_complex", build_graph(opts),
                       "-map", "[g]", "-an", "-loop", "0" if opts["loop"] else "-1", "-f", "gif", str(tmp)]
                if _run(cmd, timeout=25).returncode:
                    return
                ratio = sec / take
            est = int(tmp.stat().st_size * ratio)
    except (OSError, subprocess.TimeoutExpired, JobError):
        pass
    finally:
        with LOCK:
            if job["id"] in JOBS and job["est_sig_pending"] == sig:
                job["est"] = (est or job["est"]) if sig != job["_out_sig"] else 0
                job["est_pending"] = False


def schedule_est(opts, ids=None):
    todo = 0
    key = settings_key(opts)
    with LOCK:
        for jid in ORDER:
            if ids is not None and jid not in ids:
                continue
            j = JOBS[jid]
            marks = tuple(j["marks"])
            effective, gap = conversion_options(j, opts, j["gap_ms"] if marks else None)
            sig = encode_key(effective, marks, gap)
            j["est_for"] = key
            if j["est_sig_pending"] == sig:
                continue
            j.update(est_sig_pending=sig, est=0, est_pending=False)
            if sig == j["_out_sig"]:
                continue
            fps = effective["fps"]
            sec = len(marks) / fps if marks else j["dur"]
            w = max(1, round(j["w"] * effective["percent"] / 100)) if j["w"] else 0
            h = max(1, round(j["h"] * effective["percent"] / 100)) if j["h"] else 0
            j["est"] = estimate_size(w, h, fps, sec)
            if FFMPEG and (marks or j["dur"]) and todo < EST_CAP:
                j["est_pending"] = True
                todo += 1
                EST_POOL.submit(sample_est, j, effective, sig, marks, gap)
    return todo


def checked_marks(data, dur):
    marks = data.get("marks")
    gap = data.get("gap_ms")
    if gap is not None and (type(gap) is not int or not 20 <= gap <= 60000 or gap % 10):
        raise ValueError("帧间隔须为 0.02–60 秒（精确到 0.01 秒）")
    if not isinstance(marks, list) or any(
        type(t) not in (int, float) or not 0 <= t <= 10**8 for t in marks
    ):
        raise ValueError("抽帧时间点格式不正确")
    if dur and any(t > dur + 0.02 for t in marks):
        raise ValueError("抽帧时间点超出视频长度")
    return sorted({round(min(t, dur) if dur else t, 3) for t in marks}), gap


# ---------------------------------------------------------------- HTTP

MIME = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".gif": "image/gif",
    ".wav": "audio/wav",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".svg": "image/svg+xml",
    ".ico": "image/x-icon",
    ".mp4": "video/mp4",
    ".webm": "video/webm",
    ".mov": "video/quicktime",
    ".m4v": "video/mp4",
}
