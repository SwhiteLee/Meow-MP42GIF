"""Electron 主进程与本地转码引擎的 JSON Lines 通道。HTTP 仅提供带会话令牌的只读素材。"""
import argparse
from concurrent.futures import ThreadPoolExecutor
import json
import logging
from pathlib import Path
import sys
import threading

import service
from service import core, Engine, UserError

LOG = logging.getLogger("mp42gif.electron.worker")


def dispatch(engine, op, d):
    if engine.closed:
        raise UserError("程序正在退出")
    if op == "state":
        cursor = d.get("after_cue", 0)
        if not isinstance(cursor, int) or cursor < 0:
            cursor = 0
        return {**engine.get_state(cursor), "drag_ready": True}
    if op == "prefs":
        return {"prefs": engine.read_prefs()}
    if op == "set-prefs":
        engine.write_prefs(d)
    elif op == "add":
        paths = d.get("paths")
        if not isinstance(paths, list) or not all(isinstance(p, str) and Path(p).is_absolute() for p in paths):
            raise UserError("没有可读取的本地路径")
        return engine.add_paths(paths)
    elif op == "start":
        return engine.start(d.get("ids"), d.get("opts") or {})
    elif op == "estimate":
        core.schedule_est(core.normal_opts(d.get("opts") or {}))
    elif op == "marks":
        return engine.save_marks(d)
    elif op == "preview":
        return engine.preview(d)
    elif op == "cancel":
        engine.cancel(d.get("id"))
    elif op == "remove":
        return engine.remove(d.get("id"))
    elif op == "output":
        return {"path": str(engine.output(d.get("id")))}
    elif op == "active":
        return {"active": engine.has_active()}
    else:
        raise UserError("不支持的桌面操作")
    return {}


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--ui", type=Path, required=True)
    p.add_argument("--prefs", type=Path, required=True)
    args = p.parse_args()
    service.WEB = args.ui.resolve(strict=True)
    if not (service.WEB / "index.html").is_file():
        raise RuntimeError("没有找到本地界面资源")
    sys.stdin.reconfigure(encoding="utf-8")
    sys.stdout.reconfigure(encoding="utf-8", line_buffering=True)
    engine = Engine(args.prefs)
    server, url = service.media_server(engine)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    output_lock = threading.Lock()

    def write(value):
        with output_lock:
            try:
                sys.stdout.write(json.dumps(value, ensure_ascii=False, allow_nan=False) + "\n")
            except (BrokenPipeError, OSError):
                pass

    engine.notify_queue = lambda: write({"event": "queue-change"})

    def respond(ident, op, body):
        try:
            payload = dispatch(engine, op, body if isinstance(body, dict) else {})
            write({"id": ident, "ok": True, **payload})
        except (UserError, core.JobError, ValueError, OSError) as e:
            write({"id": ident, "ok": False, "msg": str(e)})
        except Exception:
            LOG.exception("Command error: %s", op)
            write({"id": ident, "ok": False, "msg": "转码引擎操作失败，请重试"})

    requests = ThreadPoolExecutor(max_workers=8, thread_name_prefix="desktop-request")
    write({"event": "ready", "url": url, "version": service.VERSION})
    try:
        for line in sys.stdin:
            try:
                request = json.loads(line)
                ident, op = request["id"], request["op"]
            except (ValueError, KeyError, TypeError):
                continue
            if op == "shutdown":
                write({"id": ident, "ok": True})
                break
            requests.submit(respond, ident, op, request.get("data"))
    finally:
        engine.closed = True
        engine.cancel("*")
        if engine.preview_job is not None:
            core.cancel_job(engine.preview_job)
        requests.shutdown(wait=True, cancel_futures=True)
        server.shutdown()
        server.server_close()
        engine.close()


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, stream=sys.stderr)
    main()
