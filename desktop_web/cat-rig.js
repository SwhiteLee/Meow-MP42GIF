"use strict";
/* Lottie-like vector keyframes: interpolate vertices and Bézier handles, not bitmap parts. */
const CatRig = (() => {
  const BODY_AXIS=113.5, HEAD_DROP=5;
  // One continuous outline flows from the short neck around the resting paws.
  const HEAD_TO_RIGHT=[90.28,36.58,90.11,30.53,90.82,23.05,92.06,19.49,93.31,15.93,94.73,19.31,95.62,23.76,97.05,30.53,98.12,35.69,101.68,36.05,108.08,36.4,117.16,35.87,124.28,35.33,127.13,35.33,126.95,31.42,127.31,27.32,127.66,23.05,127.66,17.18,129.44,17,131.22,16.82,132.83,25.19,134.43,33.02,136.03,40.32,137.63,47.08,137.45,52.24,137.45,60.25,132.47,65.95,123.4,68.2,121.9,68.65,121.5,69.25,122.3,70.2];
  const LEFT_TO_HEAD=[105.5,69.25,105.1,68.65,103.6,68.2,94.2,64.35,91.53,59.19,90.64,51.89,89.75,45.84,90.28,40.5,90.28,36.58];
  const GROUNDED_FLANK=[124.7,73.05,131.6,84.5,134.8,93.1,136.4,97.4,139.15,102.4,140.8,105.7,141.9,107.9,143,111.2,140.1,111.75,137.2,112.3,134.7,111.75,133.6,110.4,132.5,109.05,132.6,108,130.2,108];
  const LIFTED_FLANK=[124.7,73.05,131.6,84.5,134.8,93.1,136.4,97.4,137.2,101.4,138,105.4,138.36,107.2,138.4,108,137.1,108,135.8,108,135.55,108,134.6,108,133.65,108,131.2,108,130.2,108];
  const LEDGE_BELLY=[119.75,108,107.25,108,96.8,108];
  const TAIL_REST=[77.47,157.25,69.81,149.59,61.98,139.27,59.49,128.06,56.64,115.6,59.31,99.22,63.94,88.36,68.57,77.15,75.87,64.69,80.32,61.66,81.92,60.42,82.81,61.66,82.63,64.15,82.27,70.38,75.69,82.49,71.77,91.57,67.32,101.53,64.65,110.79,65.36,122.36,65.72,136.07,69.99,148.35,77.47,157.25];
  const EYE_OUTLINES=[[94.2,45.64,94.02,41.19,97.94,36.92,102.21,36.74,106.66,36.56,110.93,40.3,111.29,44.75,111.47,49.2,107.91,53.47,103.81,54.01,99.36,54.36,94.2,50.98,94.2,45.64],[116.27,44.04,116.27,39.59,119.65,35.85,123.57,35.5,128.02,35.14,132.83,38.34,133.36,42.97,134.07,47.42,130.33,52.05,125.71,52.58,121.43,53.47,116.45,49.91,116.27,44.04]];
  // The ears are part of one unbroken silhouette. Only selected vector handles twitch.
  const DRIVE_EAR=[
    [0,[0,0]],[100,[-2.1,.8]],[184,[.8,-.5]],[302,[0,0]],[8250,[0,0]],
  ];
  const DRIVE_TAIL=[
    [0,[0,0]],[530,[-1.15,-.9]],[1120,[-3.35,-1.8]],[1760,[.5,-2.2]],
    [2300,[1.5,-.2]],[2820,[0,0]],[6960,[0,0]],
  ];
  const L_EAR={1:.10,2:.66,3:1,4:1,5:.96,6:.74,7:.24,8:.07};
  const R_EAR={13:.07,14:.2,15:.53,16:.72,17:1,18:1,19:.9,20:.5,21:.11};
  const TAIL_WEIGHTS=[0,.14,.25,.44,.60,.77,.86,.94,1,1,1,1,.97,.88,.73,.61,.45,.29,.14,0,0,0];
  const clamp = (v) => Math.max(0,Math.min(1,v));
  const lerp = (a,b,t) => a + (b-a)*t;
  const soft = (v) => {const t=clamp(v); return t*t*(3-2*t);};
  const wrap = (t,d) => ((t%d)+d)%d;
  const round = (v) => Math.round(v*100)/100;
  function sample(keys,t) {
    const end = keys[keys.length-1][0], clock = wrap(t,end);
    const at = keys.findIndex(([ms]) => ms > clock);
    const [a,from] = keys[at-1], [b,to] = keys[at];
    return from.map((v,i) => lerp(v,to[i],soft((clock-a)/(b-a))));
  }
  function cubicPath(pts,close=false) {
    const n=pts.map(round);
    let s="M"+n[0]+" "+n[1];
    for (let i=2;i<n.length;i+=6) s+="C"+n.slice(i,i+6).join(" ");
    return s+(close?"Z":"");
  }
  const add=(p,q)=>[p[0]+q[0],p[1]+q[1]], sub=(p,q)=>[p[0]-q[0],p[1]-q[1]];
  const scale=(p,s)=>[p[0]*s,p[1]*s];
  const mix=(p,q,t)=>[lerp(p[0],q[0],t),lerp(p[1],q[1],t)];
  const unit=(p)=>scale(p,1/Math.max(.001,Math.hypot(...p)));
  const normal=(p)=>[-p[1],p[0]];
  function splitCurve([a,b,c,d],t) {
    const ab=mix(a,b,t), bc=mix(b,c,t), cd=mix(c,d,t);
    const abc=mix(ab,bc,t), bcd=mix(bc,cd,t), joint=mix(abc,bcd,t);
    return [[a,ab,abc,joint],[joint,bcd,cd,d]];
  }
  function foreleg(side,tip,reach) {
    const dir=side===0?1:-1;
    const shoulder=[BODY_AXIS-dir*6.6,76];
    const facing=unit([dir*(.10+.55*reach),.97-.34*reach]);
    const spread=tip[0]-shoulder[0], depth=tip[1]-shoulder[1];
    const elbow=[shoulder[0]+spread*.62-dir*2.4*reach,shoulder[1]+depth*.61];
    const elbowDir=unit([spread*.64-dir*2.8*reach,depth*.72]);
    const shoulderDir=unit([spread*.075,depth]);
    const d=Math.max(6,depth);
    const p1=add(shoulder,scale(shoulderDir,Math.min(11.5,d*.31))), p2=sub(elbow,scale(elbowDir,Math.min(9,d*.20)));
    const p4=add(elbow,scale(elbowDir,Math.min(8,d*.20))), p5=sub(tip,scale(facing,Math.min(10.5,d*.29)));
    const centers=[shoulder,p1,p2,elbow,p4,p5,tip];
    const bends=[shoulderDir,unit(sub(p2,shoulder)),elbowDir,elbowDir,elbowDir,unit(sub(tip,p4)),facing];
    // Hide the narrowed upper cap inside the chest; the elbow blends into the main silhouette.
    const width=[2.65,3.55,4.6,4.6,4.6,4.15,5.35];
    const edges=(sign)=>centers.map((p,i)=>add(p,scale(normal(bends[i]),sign*width[i])));
    const a=edges(1), b=edges(-1), roundToe=scale(facing,5.7);
    const cap=[a[6],add(a[6],roundToe),add(b[6],roundToe),b[6]];
    const rootInset=scale(shoulderDir,-1.6);
    const rootCap=[add(b[0],rootInset),add(a[0],rootInset),a[0]];
    const fill=cubicPath([...a.flat(),...cap.slice(1).flat(),...b.slice(0,6).reverse().flat(),...rootCap.flat()],true);
    // Reuse just the center of the actual toe curve, inset so it remains legible at contact.
    const [,after]=splitCurve(cap,.30);
    const [hint]=splitCurve(after,.59);
    const mark=cubicPath(hint.map((p)=>sub(p,scale(facing,1.35))).flat());
    return {fill,mark,alpha:round(.82*soft((reach-.40)/.60))};
  }

  const FRAME=Object.freeze({x:48,width:124,height:108});
  const STILL={left:[89,106.8],right:[138,106.8],leftReach:0,rightReach:0};
  const ballHeight=(radius)=>FRAME.height-radius-5;
  const BALL_START={...STILL,x:96,y:ballHeight(19.5),spin:0};
  function perch(tip,reach) {
    const a=1-soft(Math.abs(tip[1]-STILL.left[1])/9), [x,y]=tip, crease=(off)=>[
      x+off,y+.65,x+off+.36,y+1.22,x+off+.45,y+1.98,x+off+.19,y+2.63
    ];
    return {path:cubicPath(crease(-1.7))+cubicPath(crease(1.6)),alpha:round(a*(1-reach)*.55)};
  }
  const DURATION=1740, PUSH_MS=320, RELAX_MS=240;
  function touch(x,y,radius,dir) {
    // The rounded cap projects toward the rim. The contact point scales with the actual thumbnail.
    return [x-dir*(radius+2.9),y+4];
  }
  function work(ms,radius=19.5) {
    const t=wrap(ms,DURATION)/DURATION;
    const turn=t<.5?soft((t-.038)/.415):1-soft((t-.54)/.413);
    const x=lerp(96,124,turn), y=ballHeight(radius)-1.15*Math.sin(turn*Math.PI);
    const l=t<.5?1-soft((t-.21)/.16):soft((t-.79)/.17);
    const r=t<.5?soft((t-.28)/.19):1-soft((t-.70)/.18);
    const left=mix(STILL.left,touch(x,y,radius,1),l), right=mix(STILL.right,touch(x,y,radius,-1),r);
    return {x,y,radius,spin:(x-96)*180/(Math.PI*radius),left,right,leftReach:l,rightReach:r};
  }
  function push(ms,start,position=null) {
    const t=clamp(ms/PUSH_MS), meet=soft(t/.28), follow=soft((t-.21)/.79);
    const radius=start.radius||19.5, x=position?.x??lerp(start.x,153,follow), y=position?.y??lerp(start.y,ballHeight(radius),follow);
    const retreat=soft(t*1.7);
    return {x,y,radius,spin:start.spin+(x-start.x)*180/(Math.PI*radius),
      left:mix(start.left,touch(x,y,radius,1),meet),right:mix(start.right,STILL.right,retreat),
      leftReach:lerp(start.leftReach,1,meet),rightReach:lerp(start.rightReach,0,retreat)};
  }
  function rest(ms,start) {
    const t=soft(ms/RELAX_MS);
    return {left:mix(start.left,STILL.left,t),right:mix(start.right,STILL.right,t),
      leftReach:start.leftReach*(1-t),rightReach:start.rightReach*(1-t)};
  }
  function blinking(time) {
    const at = wrap(time-740,5870);
    const blink = at < 85 ? soft(at/85) : 1-soft((at-85)/115);
    return 1-.90*blink;
  }
  // A brief idle curiosity beat, with the eyes leading the head and a held pose before each glance.
  const IDLE_HEAD=[
    [0,[0,0]],[2000,[0,0]],[2500,[-3.4,5.0]],[3040,[-3.4,5.2]],
    [3790,[3.7,5.1]],[4290,[3.6,4.8]],[4860,[0,0]],[12000,[0,0]],
  ];
  const IDLE_EYES=[
    [0,[0,0]],[1840,[0,0]],[2260,[-2.75,1.75]],[3060,[-2.75,1.75]],
    [3590,[2.85,1.85]],[4200,[2.8,1.75]],[4700,[0,0]],[12000,[0,0]],
  ];
  function eyeShape(aperture) {
    // The outline stays slightly oval and off-axis, including while blinking.
    return EYE_OUTLINES.map((eye,i)=>{
      const middle=i===0?45.5:44.5;
      return cubicPath(eye.map((v,j)=>j%2?middle+(v-middle)*aperture:v),true);
    }).join("");
  }
  function flank(lift,mirror=false) {
    const pts=GROUNDED_FLANK.map((v,i)=>lerp(v,LIFTED_FLANK[i],lift));
    if (!mirror) return pts;
    const reverse=[];
    for (let i=pts.length-4;i>=0;i-=2) reverse.push(2*BODY_AXIS-pts[i],pts[i+1]);
    reverse.push(2*BODY_AXIS-HEAD_TO_RIGHT.at(-2),HEAD_TO_RIGHT.at(-1));
    return reverse;
  }
  function pawLift(tip,rest,reach) {
    return soft(Math.max(reach,Math.hypot(tip[0]-rest[0],tip[1]-rest[1])/18));
  }
  function headPose(time,tiltX,tiltY,leftLift,rightLift) {
    const a=sample(DRIVE_EAR,time+1200), b=sample(DRIVE_EAR,time+6370);
    const left=L_EAR, right=R_EAR;
    const silhouette=[...HEAD_TO_RIGHT,...flank(rightLift),...LEDGE_BELLY,...flank(leftLift,true),...LEFT_TO_HEAD];
    return silhouette.map((v,i)=>{
      const n=i>>1, y=i%2;
      const neck=1-soft((silhouette[2*n+1]-56)/18);
      return v+(left[n]||0)*a[y]+(right[n]||0)*b[y]*(y?1:-1)+neck*(y?tiltY:tiltX);
    });
  }
  function easedTail(time) {
    const k=DRIVE_TAIL, tick=wrap(time,k.at(-1)[0]), i=k.findIndex(([ms])=>ms>tick)-1;
    const [a,v]=k[i], [b,w]=k[i+1], prev=k[Math.max(0,i-1)], next=k[Math.min(k.length-1,i+2)];
    const t=(tick-a)/(b-a), size=b-a;
    const slope=(x,y)=>x*y>0?2*x*y/(x+y):0;
    return v.map((p,j)=>{
      const q=w[j], mid=(q-p)/size;
      const s=slope(mid,(p-prev[1][j])/Math.max(1,a-prev[0]));
      const e=slope(mid,(next[1][j]-q)/Math.max(1,next[0]-b));
      return lerp(p,q,soft(t)) + size*(s*t*(1-t)*(1-t)-e*t*t*(1-t));
    });
  }
  function tailPose(time) {
    const shifts=TAIL_WEIGHTS.map((w)=>easedTail(time+2930-w*210));
    return TAIL_REST.map((v,i)=>v+(TAIL_WEIGHTS[i>>1]||0)*(shifts[i>>1]?.[i%2]||0));
  }
  function mount(svg) {
    const find=(s)=>svg.querySelector(s), shape=(s)=>find(s);
    const tail=shape(".cat-tail"), body=shape(".cat-body"), hands=shape(".cat-hands");
    const left=shape(".cat-arm-left"), right=shape(".cat-arm-right"), eyes=shape("#cat-eye-clip path"), pupils=shape(".cat-pupils");
    const pawL=shape(".cat-paw-left"),pawR=shape(".cat-paw-right"),face=shape(".cat-face");
    const gripL=shape(".cat-grip-left"),gripR=shape(".cat-grip-right"),mouth=shape(".cat-mouth");
    const set=(node,key,val)=>{if(node.getAttribute(key)!==val) node.setAttribute(key,val);};
    let last=null, idleFrom=null, tiltX=0, tiltY=0, eyeX=0, eyeY=0;
    return (time, phase, t, pose, look=pose) => {
      const dt=last===null?16:Math.max(0,Math.min(48,time-last)); last=time;
      const focus=look&&Number.isFinite(look.x)?look:null;
      const track=focus?Math.max(-1,Math.min(1,(focus.x-113)/51)):0;
      const down=focus?clamp((focus.y-52)/35):0, weight=phase==="roll"?.72:1;
      const step=1-Math.exp(-dt/105);
      if (phase === "idle") idleFrom ??= time;
      else idleFrom=null;
      if (phase==="settled") tiltX=tiltY=eyeX=eyeY=0;
      else {
        const idle = idleFrom !== null;
        const [headX,headY]=idle?sample(IDLE_HEAD,time-idleFrom):[track*1.55,down*4.3*weight];
        const [pupilX,pupilY]=idle?sample(IDLE_EYES,time-idleFrom):[track*2.55,down*1.65];
        tiltX=lerp(tiltX,headX,step); tiltY=lerp(tiltY,headY,step);
        eyeX=lerp(eyeX,pupilX,step); eyeY=lerp(eyeY,pupilY,step);
      }
      const poseHands=pose||STILL;
      const liftL=pawLift(poseHands.left,STILL.left,poseHands.leftReach);
      const liftR=pawLift(poseHands.right,STILL.right,poseHands.rightReach);
      set(tail,"d",cubicPath(tailPose(time),true));
      set(body,"d",cubicPath(headPose(time,tiltX,tiltY,liftL,liftR),true));
      const headTransform="translate("+round(tiltX)+" "+round(HEAD_DROP+tiltY)+")";
      set(face,"transform",headTransform);
      if (mouth) set(mouth,"transform",headTransform);
      const l=foreleg(0,poseHands.left,poseHands.leftReach), r=foreleg(1,poseHands.right,poseHands.rightReach);
      const ll=perch(poseHands.left,poseHands.leftReach), rr=perch(poseHands.right,poseHands.rightReach);
      set(hands,"opacity","1");
      // A resting paw is already part of the contour. Draw the separate front leg
      // only as it lifts, while the paw at the ledge recedes into the body outline.
      set(left,"opacity",String(round(soft(liftL/.25))));
      set(right,"opacity",String(round(soft(liftR/.25))));
      if (liftL>0) set(left,"d",l.fill);
      if (liftR>0) set(right,"d",r.fill);
      set(pawL,"d",l.mark); set(pawR,"d",r.mark);
      set(pawL,"opacity",String(l.alpha));set(pawR,"opacity",String(r.alpha));
      set(gripL,"d",ll.path);set(gripR,"d",rr.path);
      set(gripL,"opacity",String(ll.alpha));set(gripR,"opacity",String(rr.alpha));
      set(eyes,"d",eyeShape(blinking(time)));
      set(pupils,"transform","translate("+round(eyeX)+" "+round(eyeY)+")");
    };
  }
  return Object.freeze({mount,work,push,rest,STILL,BALL_START,PUSH_MS,FRAME});
})();
