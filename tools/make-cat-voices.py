"""Split the user-supplied cat recordings at natural pauses and soften both ends."""
import argparse
import json
import math
import re
import struct
import subprocess
import wave
from pathlib import Path

RATE = 24000
DEST = Path(__file__).resolve().parents[1] / "desktop_web"
SOURCES = (
    ("小猫被抚摸舒服叫声_爱给网_aigei_com.mp3", (
        (1.78, 2.56), (4.17, 4.94), (5.10, 5.85),
        (8.60, 9.19), (9.86, 10.55), (12.27, 13.03),
    )),
    ("三声猫叫_爱给网_aigei_com.mp3", (
        (0.00, 1.01), (1.45, 2.48), (2.82, 3.87),
    )),
)


def weight(position, count):
    t = min(1, max(0, position / max(1, count-1)))
    return .5 - .5 * math.cos(math.pi * t)


def energy(seq):
    return math.sqrt(sum(v*v for v in seq) / max(1, len(seq)))


def prepare(samples, a, b):
    clip = samples[round(a*RATE):round(b*RATE)]
    assert len(clip) > .5*RATE and max(abs(s) for s in clip) > .015
    rise, fall = round(RATE*.075), round(RATE*.130)
    shaped = [s * weight(i, rise) * weight(len(clip)-1-i, fall) for i, s in enumerate(clip)]
    levels = sorted(energy(shaped[i:i+600]) for i in range(0, len(shaped), 600))
    strong = levels[round((len(levels)-1)*.9)]
    assert strong > 0
    gain = min(10**(10/20), .135/strong, .74/max(abs(x) for x in shaped))
    return [s*gain for s in shaped]


def write_clip(index, signal):
    with wave.open(str(DEST/f"cat-voice-{index}.wav"), "wb") as f:
        f.setnchannels(1)
        f.setsampwidth(2)
        f.setframerate(RATE)
        samples = [round(s*32767) for s in signal]
        f.writeframes(struct.pack("<"+"h"*len(samples), *samples))

    # Drive the SVG mouth from each clip's actual, smoothed loudness profile.
    length = len(signal) - 1
    centers = [round(i*length/32) for i in range(33)]
    radius = round(RATE*.018)
    levels = [energy(signal[max(0, k-radius):k+radius+1]) for k in centers]
    top = max(levels) or 1
    shape = [round(math.sqrt(max(0, (x/top-.075)/.925)), 3) for x in levels]
    shape[0] = shape[-1] = 0
    return shape


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--source", type=Path, required=True, help="Folder containing the two named MP3 source recordings")
    p.add_argument("--ffmpeg", default=r"C:\ffmpeg\bin\ffmpeg.exe")
    args = p.parse_args()
    shapes = []
    for filename, segments in SOURCES:
        raw = subprocess.check_output([
            args.ffmpeg, "-nostdin", "-v", "error", "-i", str(args.source/filename),
            "-ac", "1", "-ar", str(RATE), "-f", "f32le", "pipe:1",
        ])
        samples = tuple(v for (v,) in struct.iter_unpack("<f", raw))
        for start, end in segments:
            assert 0 <= start < end <= len(samples)/RATE
            shape = write_clip(len(shapes)+1, prepare(samples, start, end))
            shapes.append(shape)
            print(f"cat-voice-{len(shapes)}.wav: {end-start:.3f}s, {start:.3f}–{end:.3f}s")
    source = DEST/"desktop.js"
    js=source.read_text("utf-8")
    declaration = "const catVoiceShapes=[\n" + ",\n".join("  "+json.dumps(v, separators=(",", ":")) for v in shapes) + "\n];"
    updated, n = re.subn(r"const catVoiceShapes=\[[\s\S]*?\n\];",lambda _:declaration,js,count=1)
    if n != 1:
        raise RuntimeError("Could not find mouth timing declaration")
    source.write_text(updated, "utf-8")


if __name__ == "__main__":
    main()
