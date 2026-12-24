"use strict";
const {readFileSync}=require("node:fs"), {runInNewContext}=require("node:vm"), assert=require("node:assert/strict");
const rigSource=readFileSync("desktop_web/cat-rig.js","utf8");
const sceneSource=readFileSync("desktop_web/desktop.js","utf8").split("/* The queue owns conversion")[1].split("async function boot()")[0];

function element(x=0,w=39,h=w) {
  return {attrs:new Map(),classList:{toggle(){}},dataset:{},style:{setProperty(k,v){this[k]=v;}},children:[],offsetWidth:w,
    append(el){el.parent=this;this.children.push(el);},
    replaceChildren(...n){this.children=[];n.forEach((el)=>this.append(el));},
    remove(){this.parent.children=this.parent.children.filter((n)=>n!==this);},
    getAttribute(k){return this.attrs.get(k);},setAttribute(k,v){this.attrs.set(k,v);},
    addEventListener(){},getBoundingClientRect(){return {left:x,top:20,width:w,height:h};}};
}
const channels=new Map(), svg=element(134,124,108);
svg.querySelector=(s)=>{if(!channels.has(s))channels.set(s,element());return channels.get(s);};
const rig=runInNewContext(rigSource+"\nCatRig",{});
const draw=rig.mount(svg), read=(s,k)=>channels.get(s).getAttribute(k);
draw(3000,"idle",0,null);
assert.equal(read(".cat-face","transform"),"translate(0 5)");
assert.equal(read(".cat-mouth","transform"),read(".cat-face","transform"),"mouth follows the head");
assert.equal(rig.FRAME.height,108);
const shell=read(".cat-body","d").split("C");
const torso=[...shell[10].split(" ").slice(-2),...shell.slice(11,22).flatMap(s=>s.split(" "))].map(Number);
for (let i=0,j=torso.length-2;i<=j;i+=2,j-=2) {
  assert.ok(Math.abs(torso[i]+torso[j]-227)<1e-8 && torso[i+1]===torso[j+1],"symmetric torso and shoulder handles");
}
const neck=shell[10].split(" ").slice(-2).map(Number);
assert.ok(neck[0]-113.5<9,"short narrow throat is retained");
const parts=shell.map(s=>s.split(" ").map(Number));
for (let i=10;i<=15;i++) {
  const [x,y]=parts[i].slice(-2), [cx,cy]=parts[i].slice(-4,-2), [nx,ny]=parts[i+1];
  const dx=x-cx, dy=y-cy, ex=nx-x, ey=ny-y;
  assert.ok(Math.abs(dx*ey-dy*ex)<.001 && dx*ex+dy*ey>0,"no corner at the resting body/paw join");
}
assert.equal(read(".cat-arm-left","opacity"),"0","resting paw is joined to the body silhouette");
assert.equal(read(".cat-arm-right","opacity"),"0","no overlapping right foreleg on the ledge");
assert.equal(read(".cat-hands","opacity"),"1");
assert.ok(parseFloat(read(".cat-grip-left","opacity"))>0);
for (const radius of [16,19.5,26]) {
  const p=rig.work(0,radius);
  assert.ok(p.y+radius<rig.FRAME.height,"working ball stays above the output ledge");
}
const tail=read(".cat-tail","d");
draw(5000,"idle",0,null);assert.notEqual(read(".cat-tail","d"),tail);
for (let j=0;j<12;j++) draw(5200+16*j,"work",260,rig.work(260),{x:90,y:145});
assert.ok(parseFloat(read(".cat-face","transform").split(" ")[1])>7.4,"head should lower from its resting height");
assert.ok(read(".cat-pupils","transform").startsWith("translate(-"),"gaze should follow ball left");
for (let j=0;j<15;j++) draw(5400+16*j,"work",860,rig.work(860),{x:152,y:145});
assert.ok(!read(".cat-pupils","transform").startsWith("translate(-"),"gaze should follow ball right");
const arm=read(".cat-arm-right","d");
assert.ok(+read(".cat-arm-right","opacity")>0,"active paw can leave the resting outline");
assert.equal(arm.split("C").length-1,6,"rounded paw and shoulder caps");
assert.ok(!read(".cat-paw-right","d").endsWith("Z"));
const numbers=arm.match(/[-\d.]+/g).map(Number);
const pairs=Array.from({length:numbers.length/2},(_,i)=>[numbers[i*2],numbers[i*2+1]]);
const a=pairs[2], b=pairs[3], c=pairs[4];
const cross=(b[0]-a[0])*(c[1]-b[1])-(b[1]-a[1])*(c[0]-b[0]);
assert.ok(Math.abs(cross)<.22,"elbow join must have matching tangents");
const rootShoulder=pairs.at(-1);
assert.ok(rootShoulder[0]>110&&rootShoulder[0]<124,"shoulder cap ends inside the chest");
for (let t=5800;t<=8540;t+=16) draw(t,"idle",0,null);
assert.ok(read(".cat-face","transform").startsWith("translate(-"),"idle inspection leans to the left");
assert.ok(parseFloat(read(".cat-face","transform").split(" ")[1])>9,"idle inspection lowers the head from its resting height");
assert.ok(read(".cat-pupils","transform").startsWith("translate(-"),"idle eyes turn left");
for (let t=8556;t<=9860;t+=16) draw(t,"idle",0,null);
assert.ok(!read(".cat-pupils","transform").startsWith("translate(-"),"idle eyes then turn right");
for (let t=9876;t<=11300;t+=16) draw(t,"idle",0,null);
assert.equal(read(".cat-face","transform"),"translate(0 5)","the cat settles after the idle glance");

const layer=element(), rail=element(282,140), left=element(12,110);
let railWidth=140;
const railRect=rail.getBoundingClientRect;
rail.getBoundingClientRect=()=>({...railRect(),width:railWidth});
layer.firstElementChild=element(0,39);
const dom={"#catLane":element(0,600), "#traveller":layer, ".cat":svg,"#i-fur":element(),
  "[data-input]":left,"[data-output]":rail,"[data-left]":element(),"[data-right]":element()};
const jobs=[{id:"j1",status:"done",active:false,out:"old.gif",finish:1,thumb:true},
  {id:"j2",status:"queued",active:true,thumb:true},{id:"j3",status:"queued",active:true,thumb:true}];
let clock=0,next;
const doc={hidden:false,addEventListener(){},createElement:()=>element(),createElementNS:()=>element()};
const app=runInNewContext(rigSource+"\n/* The queue owns conversion"+sceneSource+"\n({updateCat,flights,ARRIVE_MS,EXIT_MS,geometry})",{
  jobs,$:(s)=>dom[s],document:doc,requestAnimationFrame(cb){next=cb;},
  matchMedia:()=>({matches:false,addEventListener(){}}),mediaUrl:(kind,id)=>kind+"/"+id,
  findJob:(id)=>jobs.find((j)=>j.id===id),performance:{now:()=>clock},refresh(){},
});
const tick=(ms)=>{while(ms>0){const d=Math.min(16,ms);clock+=d;ms-=d;next(clock);}};
const update=(running_id,running_key,cues)=>app.updateCat({running_id,running_key,cues});
const cue=(phase,key,id,status)=>({phase,key,id,status,thumb:true});
const card=(id)=>rail.children.find((el)=>el.dataset.job===id);
const xpos=(el)=>parseFloat(el.style.transform.split("(")[1]);
update(null,null,[]);
const first=card("j1"), x0=xpos(first);
jobs[1].status="running";
update("j2",2,[cue("start",2,"j2","running")]);
tick(225);
const flight=app.flights.get(2), pos=flight.point.x;
const thirdInput=left.children.find((el)=>el.dataset.job==="j3");
Object.assign(jobs[1],{status:"done",active:false,out:"fast.gif",finish:2});
jobs[2].status="running";
update("j3",3,[cue("end",2,"j2","done"),cue("start",3,"j3","running")]);
assert.equal(app.flights.get(2),flight);
assert.equal(flight.point.x,pos,"completion during entrance must not teleport");
assert.equal(flight.state,"enter");
assert.equal(app.flights.get(3).orb.children[1].children[0].src,"thumb/j3");
assert.equal(app.flights.get(3).orb.children[0].getAttribute("class"),"orb-hairs");
assert.equal(app.flights.get(3).orb.style["--fur-hue"],thirdInput.style["--fur-hue"],"job's color stays consistent in motion");
assert.equal(dom["#i-fur"].children.length,3);
assert.ok(thirdInput);
assert.equal(left.children.find((el)=>el.dataset.job==="j3"),undefined);
tick(165);assert.equal(flight.state,"enter");
tick(203);assert.equal(flight.state,"exit");
tick(565);
const shift=xpos(first)-x0;
assert.ok(shift>0&&shift<app.geometry().step,"prior product should slide smoothly before landing");
tick(220);
assert.equal(card("j2").dataset.slot,"0");
assert.equal(card("j1"),first);
assert.equal(first.dataset.slot,"1");
assert.ok(Math.abs(xpos(first)-x0-app.geometry().step)<.01);
assert.equal(app.flights.get(3).state,"work");
const third=app.flights.get(3), before=third.point.x;
Object.assign(jobs[2],{status:"done",active:false,out:"new.gif",finish:3});
update(null,null,[cue("end",3,"j3","done")]);
assert.ok(Math.abs(third.point.x-before)<.01,"exit starts from the currently displayed position");
tick(app.EXIT_MS+16);
assert.equal(card("j3").dataset.slot,"0");
assert.equal(card("j2").dataset.slot,"1");
assert.equal(card("j1").dataset.slot,"2");
assert.equal(app.flights.size,0);
assert.equal(dom["[data-right]"].textContent,3);
for (let i=15;i<=24;i++) jobs.push({id:"j"+i,status:"done",out:i+".gif",finish:i,thumb:true});
railWidth=341;
update(null,null,[]);
assert.equal(rail.children.length,8);
assert.equal(card("j24").dataset.slot,"0");
assert.equal(card("j17").dataset.slot,"7");
assert.equal(dom["[data-right]"].textContent,13);
railWidth=169;
update(null,null,[]);
assert.equal(rail.children.length,4);
assert.equal(card("j21").dataset.slot,"3");

// Crowded queue: show five pockets, count everything, and refill only the pocket that is lifted.
for (let i=4;i<=12;i++) jobs.push({id:"j"+i,status:"ready",thumb:true});
update(null,null,[]);
assert.equal(left.children.length,5);
assert.equal(dom["[data-left]"].textContent,9);
assert.deepEqual(left.children.map((el)=>el.style["--orb-x"]),["0px","13px","26px","39px","52px"]);
assert.ok(left.children.every((el)=>!el.style["--orb-y"]&&!el.style["--orb-angle"]));
const stays=left.children.filter((el)=>el.dataset.job!=="j4");
const stayOffsets=stays.map((el)=>[el.style["--orb-x"],el.style["--orb-y"]]);
Object.assign(jobs.find(j=>j.id==="j4"),{status:"running",active:true});
update("j4",4,[cue("start",4,"j4","running")]);
assert.equal(left.children.length,5);
assert.equal(dom["[data-left]"].textContent,8);
for (const [idx,node] of stays.entries()) {
  assert.ok(left.children.includes(node),"other balls stay in their original slots");
  assert.deepEqual([node.style["--orb-x"],node.style["--orb-y"]],stayOffsets[idx]);
}
console.log("PASS: Bézier forelegs, idle look-around, matching wool fibers/color, short-task cues, newest-first rail and capped dense pile.");
