"""用真实 FFmpeg 和短 MP4 验证源码版或打包版的工作进程。"""
import argparse
from io import BytesIO
import json
import os
from pathlib import Path
from queue import Queue
import shutil
import subprocess as sp
import sys
from tempfile import TemporaryDirectory
from threading import Thread
import time
from urllib.error import HTTPError
from urllib.request import Request, urlopen
import wave

ROOT = Path(__file__).resolve().parents[1]


def capture(*cmd):
    return sp.check_output(cmd, stderr=sp.PIPE)


def assert_http_error(code, url, **kwargs):
    try:
        with urlopen(Request(url, **kwargs), timeout=5):
            raise AssertionError(f"Unexpected response for {url}")
    except HTTPError as exc:
        assert exc.code == code, exc
        exc.close()


def test(folder, packaged):
    if packaged:
        engine = packaged / "resources" / "engine"
        worker = [str(engine / "mp42gif-engine.exe")]
        ui = packaged / "resources" / "desktop_web"
        ffmpeg, ffprobe = (str(engine / f"{n}.exe") for n in ("ffmpeg", "ffprobe"))
    else:
        worker = [sys.executable, "-u", str(ROOT / "engine" / "worker.py")]
        ui = ROOT / "desktop_web"
        ffmpeg, ffprobe = (
            shutil.which(n) or str(Path(r"C:\ffmpeg\bin") / f"{n}.exe") for n in ("ffmpeg", "ffprobe")
        )
    a, b, c = (folder / f"{n}.mp4" for n in ("红熊猫", "角色演示", "待整理"))
    for dst, fps in ((a, 10), (b, 25), (c, 25)):
        capture(ffmpeg, "-y", "-v", "error", "-f", "lavfi", "-i", f"testsrc2=s=400x282:r={fps}:d=3",
                "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart", str(dst))

    prefs = folder / "settings.json"
    log = folder / "engine.log"
    env = os.environ.copy()
    if packaged:
        env["PATH"] = str(Path(os.environ["SYSTEMROOT"]) / "System32")
        for key in ("PYTHONHOME", "PYTHONPATH"):
            env.pop(key, None)
    with log.open("w", encoding="utf-8") as stderr, sp.Popen(
        [*worker, "--ui", str(ui), "--prefs", str(prefs)], stdin=sp.PIPE,
        stdout=sp.PIPE, stderr=stderr, text=True, encoding="utf-8", env=env,
    ) as process:
        incoming = Queue()

        def read():
            for line in process.stdout:
                message = json.loads(line)
                if message.get("event") != "queue-change":
                    incoming.put(message)
            incoming.put(None)

        Thread(target=read, daemon=True).start()
        ix = 0

        def api(op, data=None):
            nonlocal ix
            ix += 1
            process.stdin.write(json.dumps({"id": ix, "op": op, "data": data}, ensure_ascii=False) + "\n")
            process.stdin.flush()
            answer = incoming.get(timeout=45)
            assert answer and answer["ok"] and answer["id"] == ix, answer
            return answer

        def get(jid, cond=lambda row: True):
            deadline = time.monotonic() + 30
            while True:
                row = next(j for j in api("state")["jobs"] if j["id"] == jid)
                if cond(row):
                    return row
                if row["status"] == "error" or time.monotonic() >= deadline:
                    raise AssertionError(row)
                time.sleep(.08)

        def frames(path):
            return json.loads(capture(ffprobe, "-v", "error", "-show_frames", "-show_streams", "-of", "json", str(path)))

        try:
            ready = incoming.get(timeout=30)
            assert ready and ready["event"] == "ready" and ready["version"] == "2.3.7", ready
            url = ready["url"]
            assert url.startswith("http://127.0.0.1:")

            def request(endpoint="", **headers):
                return urlopen(Request(url + endpoint, headers=headers), timeout=8)

            with request() as r:
                page = r.read()
                assert all(part in page for part in (
                    b"Meow MP42GIF", b"cat-arm-left", b"cat-arm-right", b"cat-paw-left", b"cat-keyline", b'stroke="#bdbdbd"', b"app-chrome", b'<dialog id="inspector"',
                    b'data-op="edit"', b'data-op="copy"', b'data-op="paste"', b'id="outputPath"',
                ))
                assert b'id="taskMenu"' in page and b'id="mediaPreview"' in page
                assert all(part not in page for part in (b"settingsToggle", b"panda.css"))
                button = page.index(b'id="startBatch"')
                output_opts = page.index(b'class="output-settings"')
                inline_opts = page.index(b'class="settings-grid"')
                assert button < output_opts < inline_opts < page.index(b'id="percent"') < page.index(b'id="fps"')
                assert page.index(b'id="fps"') < page.index(b'id="colors"') < page.index(b'id="dither"') < page.index(b'id="loop"')
                assert b"cat-ledge-clip" in page and b"cat-grip-left" in page and b"meow-icon-eyes" in page
                assert page.index(b"data-left") < page.index(b"data-input")
                assert page.index(b"data-right") < page.index(b"data-output")
                assert page.count(b'id="startBatch"') == 1
                assert b'id="catSpeak"' in page and b'class="cat-mouth-triangle"' in page
                assert '<p class="scene-tagline">Meow会把视频变成GIF</p>'.encode("utf-8") in page
            voices = []
            for i in range(1, 10):
                with request(f"cat-voice-{i}.wav") as r:
                    data = r.read()
                    assert r.headers["Content-Type"] == "audio/wav"
                    with wave.open(BytesIO(data)) as clip:
                        assert (clip.getnchannels(), clip.getsampwidth(), clip.getframerate()) == (1, 2, 24000)
                        assert 0.5 < clip.getnframes() / clip.getframerate() < 1.2
                        audio_frames = clip.readframes(clip.getnframes())
                        assert audio_frames[:2] == audio_frames[-2:] == b"\0\0", "soft audio endpoints"
                    voices.append(data)
            assert len(set(voices)) == 9
            with request("desktop.css") as r:
                style = r.read()
                assert b"::picker(select)" in style and b"--green:#43ea75" in style
                assert all(token not in style for token in (b"grayscale", b".discs:empty", b".cat-stage::before"))
            with request("cat-rig.js") as r:
                assert b"cubicPath" in r.read()
                assert "'unsafe-eval'" not in r.headers["Content-Security-Policy"]
            with request("desktop.js") as r:
                script = r.read()
                assert b"converter" in script and b"pywebview" not in script
            assert_http_error(404, url.rsplit("/", 2)[0] + "/index.html")
            assert_http_error(403, url, headers={"Sec-Fetch-Site": "cross-site"})
            assert_http_error(501, url + "src/j1", data=b"not a write endpoint")
            assert api("state")["drag_ready"] and api("state")["ffmpeg"]

            added = api("add", {"paths": [str(p) for p in (a, b, c, a)]})
            assert added["skipped"] == 1
            j1, j2, j3 = added["ids"]
            assert get(j1)["path"] == str(a.resolve()) and get(j1)["source_fps"] == 10
            assert get(j2)["source_fps"] == 25 and not get(j1)["uploaded"]
            with request(f"src/{j1}", Range="bytes=0-63") as r:
                assert r.status == 206 and r.read() == a.read_bytes()[:64]
            with request("thumb/" + get(j1, lambda j: j["thumb"])["id"]) as r:
                assert r.read(2) == b"\xff\xd8"

            marks = [.2, 1.2, 2.2]
            opts = dict(percent=50, fps=30, colors=32, loop=False)
            sample = api("preview", dict(id=j1, marks=marks, gap_ms=300, opts=opts))
            assert get(j1)["marks"] == [] and not get(j1)["out"]
            preview = folder / "未保存的抽帧预览.gif"
            with request("draft/" + sample["token"]) as r:
                preview.write_bytes(r.read())
            report = frames(preview)
            assert report["streams"][0]["width"] == 200
            assert [float(f["duration_time"]) for f in report["frames"]] == [.3, .3, .3]
            saved = api("marks", dict(id=j1, marks=marks, gap_ms=20))
            api("marks", dict(id=j2, marks=saved["marks"], gap_ms=saved["gap_ms"]))
            assert api("start", dict(ids=[j1], opts=opts))["count"] == 1
            one = get(j1, lambda j: j["finish"])
            assert one["status"] == "done" and one["out_size"] == Path(one["out"]).stat().st_size
            assert one["used"]["fps"] == 10 and one["used"]["gap_ms"] == 100
            assert Path(one["out"]).parent == a.parent and b"NETSCAPE2.0" not in Path(one["out"]).read_bytes()
            assert get(j2)["status"] == get(j3)["status"] == "ready"
            # Reverse the request on purpose. The worker must respect list order, not request order or job speed.
            assert api("start", dict(ids=[j3, j2], opts=opts))["count"] == 2
            deadline = time.monotonic() + 20
            observed = []
            while True:
                state = api("state")
                rows = {row["id"]: row for row in state["jobs"]}
                running = [row["id"] for row in rows.values() if row["active"] and row["status"] == "running"]
                assert len(running) <= 1
                assert state["running_id"] == (running[0] if running else None)
                if running and running[-1] not in observed:
                    observed.extend(running)
                assert not rows[j3]["finish"] or rows[j2]["finish"]
                if rows[j3]["finish"]:
                    two, three = rows[j2], rows[j3]
                    break
                assert time.monotonic() < deadline, rows
                time.sleep(.018)
            await_idle = time.monotonic() + 5
            while state["running_key"] is not None or not any(c["phase"] == "end" and c["id"] == j3 for c in state["cues"]):
                assert time.monotonic() < await_idle
                state = api("state")
            assert two["finish"] < three["finish"] and observed == sorted(observed), observed
            batch_cues = [c for c in state["cues"] if c["id"] in (j2, j3)]
            assert [(c["phase"], c["id"]) for c in batch_cues] == [("start",j2),("end",j2),("start",j3),("end",j3)]
            assert batch_cues[0]["key"] == batch_cues[1]["key"] and batch_cues[2]["key"] == batch_cues[3]["key"]
            assert batch_cues[0]["key"] != batch_cues[2]["key"]
            assert not api("state", {"after_cue":state["cue_cursor"]})["cues"]
            assert two["used"]["fps"] == three["used"]["fps"] == 25
            assert two["used"]["gap_ms"] == 40
            assert len(frames(three["out"])["frames"]) == 75
            assert api("output", {"id": j2})["path"] == two["out"]
            assert api("output")["path"] == max((one, two, three), key=lambda j: j["finish"])["out"]
            with request("gif/" + j1) as r:
                assert r.read(3) == b"GIF"
            api("estimate", {"opts": dict(opts, percent=30)})
            changed = get(j1, lambda j: j["est_for"] and j["est_for"][0] == 30 and not j["est_pending"])
            assert changed["est"] > 0 and changed["out_size"] == one["out_size"]
            editor_keys = dict(first="q", prev="a", play=" ", next="n", last="e", mark="w")
            api("set-prefs", dict(opts, percent=30, editor_keys=editor_keys))
            persisted = api("prefs")["prefs"]
            assert persisted["percent"] == 30 and json.loads(prefs.read_text("utf-8"))["percent"] == 30
            assert persisted["editor_keys"] == editor_keys
            assert api("remove", {"id": "done"})["count"] == 3
            assert a.exists() and Path(one["out"]).exists() and not api("state")["jobs"]
            api("shutdown")
            assert process.wait(timeout=15) == 0
        except BaseException:
            try:
                process.stdin.close()
                process.wait(timeout=15)
            except sp.TimeoutExpired:
                process.kill()
                process.wait()
            print(log.read_text(encoding="utf-8", errors="replace"), file=sys.stderr)
            raise
    print("PASS: read-only Range media, isolated worker IPC, draft timing, copied marks, single/batch FPS caps, FIFO + running ID, output bytes, changed estimate, persisted settings.")


if __name__ == "__main__":
    args = argparse.ArgumentParser()
    args.add_argument("--packaged", type=Path, help="Path to the win-unpacked folder")
    with TemporaryDirectory(prefix="mp42gif-electron-test-") as temp:
        test(Path(temp), args.parse_args().packaged)
