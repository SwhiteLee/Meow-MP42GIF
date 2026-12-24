"""Generate both icons from the mascot's canonical head and eyes."""
import argparse
from pathlib import Path
import runpy
from PIL import Image, ImageChops, ImageDraw

def build(art, filename):
    rig=runpy.run_path(str(art))
    body,eyes,pupils=(rig[k] for k in ("BODY","EYES","PUPILS"))
    path,polygon=rig["path"],rig["polygon"]
    chin=body[2+13*6+4:2+14*6]
    head=body[:2+9*6]+[117.3,67.3,107.2,66.7,*chin]+body[2+14*6:]
    symbol=(
        '<symbol id="i-cat" viewBox="0 0 32 32">\n'
        '    <g transform="translate(16 16) scale(.455) translate(-113.4 -38.4)">\n'
        f'      <path fill="#000" d="{path(head)}"/>\n'
        '      <g>'
        f'<path id="meow-icon-eyes" fill="#fff" d="{"".join(path(p) for p in eyes)}"/>\n'
        + "".join(f'<path fill="#000" d="{path(p)}"/>' for p in pupils)
        + '</g>\n    </g>\n  </symbol>'
    )
    s=32
    size=(32*s,32*s)
    icon=Image.new("RGBA",size,0)
    ImageDraw.Draw(icon).rounded_rectangle((0,0,size[0]-1,size[1]-1),radius=7*s,fill="#dcdcdc")
    transform=lambda p:((16+(p[0]-113.4)*.455)*s,(16+(p[1]-38.4)*.455)*s)
    ImageDraw.Draw(icon).polygon(polygon(head,transform),fill="#000000")
    def mask(shapes):
        layer=Image.new("L",size)
        d=ImageDraw.Draw(layer)
        for p in shapes:
            d.polygon(polygon(p,transform),fill=255)
        return layer
    eye=mask(eyes)
    icon.paste("#ffffff",(0,0,*size),eye)
    icon.paste("#000000",(0,0,*size),ImageChops.multiply(eye,mask(pupils)))
    icon.resize((256,256),Image.Resampling.LANCZOS).save(filename,
        sizes=[(n,n) for n in (16,20,24,32,40,48,64,128,256)])
    return symbol

if __name__=="__main__":
    p=argparse.ArgumentParser()
    p.add_argument("ico",type=Path)
    p.add_argument("--art",type=Path,default=Path(__file__).with_name("make_cat_art.py"))
    args=p.parse_args()
    print(build(args.art,args.ico))
