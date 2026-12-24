"""可选地重导旧版转码算法；Meow 的队列、界面和 IPC 不会被覆盖。"""
import ast
from pathlib import Path
import sys

here = Path(__file__).resolve().parents[1]
old = Path(sys.argv[1]) if len(sys.argv) > 1 else here.parent / "WebView2版"
engine = here / "engine"
engine.mkdir(exist_ok=True)
core = (old / "app.py").read_text(encoding="utf-8")

# 只保留复用的算法。去掉旧版浏览器入口、HTTP 写操作和旧原生窗口实现。
def drop_section(start, end):
    global core
    i = core.index(start)
    core = core[:i] + core[core.index(end, i):]

drop_section("# ---------------------------------------------------------------- 原生 Windows 对话框", "def add_one(")
core = core[:core.index("class Handler(")].rstrip() + "\n"
for line in (
    "import socket\n", "import webbrowser\n", "import traceback\n",
    "from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer\n",
    "from urllib.parse import urlparse, parse_qs\n", 'VERSION = "1.2.0"\n',
    'APP_TITLE = "MP4 → GIF 批量转换"\n', "PORT_START = 8723\n",
    "PAGE_HIT = threading.Event()  # 判断浏览器是否成功启动\n",
    "PREVIEW_SLOT = threading.BoundedSemaphore(1)\n",
):
    core = core.replace(line, "")
drop_section("WEB_DIR = ROOT", "def _find_exe(")
core = core.replace("def _find_exe(", 'DROP_OUT_DIR = Path.home() / "Downloads" / "MP42GIF"\n\n\ndef _find_exe(', 1)
core_tree = ast.parse(core)
start = core_tree.body[0].lineno - 1
end = core_tree.body[0].end_lineno
lines = core.splitlines(keepends=True)
core = "".join(lines[:start] + ['"""双遍调色板、抽帧编码、体积估算与并发队列。由 Electron 工作进程调用。"""\n'] + lines[end:])
core = core.replace('POOL = ThreadPoolExecutor(max_workers=2)  # 固定两条转码任务，避免批量抢占资源', 'POOL = ThreadPoolExecutor(max_workers=1)  # Meow 一次只转换一条，等待队列按提交顺序执行')
core = core.replace('def run_job(job, opts, marks, gap_ms):', 'def run_job(job, opts, marks, gap_ms, on_finish=None):')
core = core.replace('                    job.update(est=0, est_pending=False)\n    except Exception as e:', '                    job.update(est=0, est_pending=False)\n                if on_finish is not None:\n                    on_finish(job)\n    except Exception as e:')
core = core.replace('def run_job(job, opts, marks, gap_ms, on_finish=None):', 'def run_job(job, opts, marks, gap_ms, on_finish=None, on_transition=None):')
core = core.replace('    sig = encode_key(opts, marks, gap_ms)\n    try:\n        with LOCK:\n            if job["status"] == "canceled":\n                return\n            job["status"] = "running"', '    sig = encode_key(opts, marks, gap_ms)\n    began = False\n    try:\n        with LOCK:\n            if job["status"] == "canceled":\n                return\n            job["status"] = "running"\n            began = True\n            if on_transition is not None:\n                on_transition("start", job)')
core = core.replace('    finally:\n        with LOCK:\n            job["_active"] = False\n\n\ndef cancel_job', '    finally:\n        with LOCK:\n            job["_active"] = False\n            if began and on_transition is not None:\n                on_transition("end", job)\n\n\ndef cancel_job')
compile(core, "engine/app.py", "exec")
(engine / "app.py").write_text(core, encoding="utf-8")
