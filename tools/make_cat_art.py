"""Vector reconstruction in reference-image coordinates; renders the runtime SVG and review PNG."""
from pathlib import Path
import json
from PIL import Image, ImageDraw, ImageFilter

HERE=Path(__file__).resolve().parent
WIDTH, HEIGHT=220,172


def coords(raw):
    return [round((v-345)*.178+112 if i%2==0 else (v-236)*.178+12,2) for i,v in enumerate(raw)]


BODY=coords([
    223,346,
    222,312,226,270,233,250,
    240,230,248,249,253,274,
    261,312,267,341,287,343,
    323,345,374,342,414,339,
    430,339,429,317,431,294,
    433,270,433,237,443,236,
    453,235,462,282,471,326,
    480,367,489,405,488,434,
    488,479,460,511,415,524,
    429,588,440,694,454,781,
    468,880,485,988,494,1052,
    394,1055,240,1055,142,1052,
    145,963,167,825,196,734,
    221,647,251,564,278,518,
    245,502,230,473,225,432,
    220,398,223,368,223,346,
])
TAIL=coords([
    151,1052,
    108,1009,64,951,50,888,
    34,818,49,726,75,665,
    101,602,142,532,167,515,
    176,508,181,515,180,529,
    178,564,141,632,119,683,
    94,739,79,791,83,856,
    85,933,109,1002,151,1052,
])
EYES=[
    coords([245,425,244,400,266,376,290,375,315,374,339,395,341,420,
            342,445,322,469,299,472,274,474,245,455,245,425]),
    coords([369,416,369,391,388,370,410,368,435,366,462,384,465,410,
            469,435,448,461,422,464,398,469,370,449,369,416]),
]
PUPILS=[
    coords([289,373,280,390,277,413,281,432,284,448,291,463,298,473,
            306,461,312,437,309,420,307,401,301,382,289,373]),
    coords([415,366,407,378,400,402,401,424,402,445,408,458,414,466,
            420,456,427,433,426,416,427,397,422,377,415,366]),
]


def path(points, close=True):
    def f(n): return f"{n:.2f}".rstrip("0").rstrip(".")
    return "M"+" ".join(map(f,points[:2]))+"".join(
        "C"+" ".join(map(f,points[i:i+6])) for i in range(2,len(points),6)) + ("Z" if close else "")


def generate_svg():
    eye_paths="".join(map(path,EYES))
    pupils="".join(f'<path d="{path(p)}"/>' for p in PUPILS)
    return f'''<svg class="cat" viewBox="0 0 220 172" aria-hidden="true">
  <defs>
    <filter id="cat-keyline" x="-5%" y="-5%" width="110%" height="110%" color-interpolation-filters="sRGB">
      <feMorphology in="SourceAlpha" operator="dilate" radius=".85" result="rim"/>
      <feFlood flood-color="#4b4b4b" result="ink"/>
      <feComposite in="ink" in2="rim" operator="in" result="edge"/>
      <feMerge><feMergeNode in="edge"/><feMergeNode in="SourceGraphic"/></feMerge>
    </filter>
    <clipPath id="cat-eye-clip"><path d="{eye_paths}"/></clipPath>
  </defs>
  <g class="cat-ink" fill="#000" filter="url(#cat-keyline)">
    <path class="cat-tail" d="{path(TAIL)}"/>
    <path class="cat-body" d="{path(BODY)}"/>
  </g>
  <g clip-path="url(#cat-eye-clip)">
    <rect x="91" y="34" width="46" height="27" fill="#fff"/>
    <g class="cat-pupils" fill="#000">{pupils}</g>
  </g>
  <g class="cat-hands" opacity="0">
    <path class="cat-arm-left" fill="none" stroke="#000" stroke-width="8" stroke-linecap="round"/>
    <path class="cat-arm-right" fill="none" stroke="#000" stroke-width="8" stroke-linecap="round"/>
    <path class="cat-paw-left" fill="#000" stroke="#fff" stroke-width="1.55" stroke-linejoin="round"/>
    <path class="cat-paw-right" fill="#000" stroke="#fff" stroke-width="1.55" stroke-linejoin="round"/>
  </g>
</svg>
'''


def js_shapes():
    return "\n".join("  const "+k+"="+json.dumps(v,separators=(",",":"))+";"
                     for k,v in (("BODY_REST",BODY),("TAIL_REST",TAIL),("EYE_OUTLINES",EYES)))


def polygon(points,transform):
    curve=[tuple(points[:2])]
    for i in range(2,len(points),6):
        start=curve[-1]
        a,b,end=tuple(points[i:i+2]),tuple(points[i+2:i+4]),tuple(points[i+4:i+6])
        for step in range(1,36):
            t=step/35; f=1-t
            curve.append(tuple(f**3*s+3*f*f*t*u+3*f*t*t*v+t**3*e for s,u,v,e in zip(start,a,b,end)))
    return list(map(transform,curve))


def review():
    # Renders the same curves as the SVG, without running or touching an app window.
    scale=4
    canvas=Image.new("RGB",(650*scale,250*scale),"#171717")
    ImageDraw.Draw(canvas).rectangle((325*scale,0,650*scale,250*scale),fill="#f4f4f4")
    for offset, dark in ((0,True),(325,False)):
        def xy(pair): return ((offset+52+pair[0])*scale,(32+pair[1])*scale)
        silhouette=Image.new("L",canvas.size,0)
        p=ImageDraw.Draw(silhouette)
        for shape in (TAIL,BODY):
            p.polygon(polygon(shape,xy),fill=255)
        if dark:
            outline=silhouette.filter(ImageFilter.MaxFilter(7))
            canvas.paste("#4b4b4b",(0,0,*canvas.size),outline)
        canvas.paste("#000000",(0,0,*canvas.size),silhouette)
        eye_mask=Image.new("L",canvas.size,0)
        p=ImageDraw.Draw(eye_mask)
        for shape in EYES:
            p.polygon(polygon(shape,xy),fill=255)
        canvas.paste("#ffffff",(0,0,*canvas.size),eye_mask)
        pupils=Image.new("L",canvas.size,0)
        p=ImageDraw.Draw(pupils)
        for shape in PUPILS:
            p.polygon(polygon(shape,xy),fill=255)
        from PIL import ImageChops
        canvas.paste("#000000",(0,0,*canvas.size),ImageChops.multiply(pupils,eye_mask))
    canvas.resize((650,250),Image.Resampling.LANCZOS).save(HERE/"meow-2.2.3-cat-preview.png")


if __name__=="__main__":
    (HERE/"cat.svg").write_text(generate_svg(),"utf-8")
    review()
