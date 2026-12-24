"""Render the vector cat stamp into a multi-resolution Windows icon (requires Pillow)."""
from pathlib import Path
import sys
from PIL import Image, ImageDraw

target = Path(sys.argv[1])
tile = Image.new("RGBA", (1024, 1024))
d = ImageDraw.Draw(tile)


def point(p):
    return tuple(round(v * 32) for v in p)


def contour(start, *segments):
    pts = [start]
    for end, *controls in segments:
        seq = [pts[-1], *controls, end]
        for i in range(1, 25):
            t = i / 24
            row = seq
            while len(row) > 1:
                row = [tuple(a + (b - a) * t for a, b in zip(u,v)) for u,v in zip(row,row[1:])]
            pts.append(row[0])
    return [point(p) for p in pts]


d.rounded_rectangle((*point((1,1)),*point((31,31))), radius=round(7*32), fill="#dcdcdc")
black, white = "#000000", "#ffffff"
d.polygon(contour((4,7),((6.6,6),(4,4)),((12,10),),((20,10),(16,9)),((25.4,6),),
                  ((28,7),(28,4)),((28,19),),((16,28),(28,25),(23,28)),((4,19),(9,28),(4,25)),((4,7),)),fill=black)
for mirror in (False, True):
    shape = contour((7.2,17.3),((14.1,18.5),(11,15)),((8.8,21.1),(12,22)),((7.2,17.3),(7.5,20.6)))
    pupil = contour((11.7,16.7),((11.4,21.5),(13,18.7)),((11.7,16.7),(10.2,19.4)))
    if mirror:
        shape = [(1024-x,y) for x,y in shape]
        pupil = [(1024-x,y) for x,y in pupil]
    d.polygon(shape,fill=white)
    d.polygon(pupil,fill=black)
tile.resize((256,256),Image.Resampling.LANCZOS).save(target, sizes=[(n,n) for n in (16,20,24,32,40,48,64,128,256)])
