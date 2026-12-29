import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { capturePanel, captureScript } from "../src/lab/capture-page.js";

class Element {
  textContent: unknown = "";
  hidden = false;
  disabled = false;
  checked = true;
  className = "";
  srcObject: unknown = null;
  muted = false;
  readyState = 4;
  videoWidth = 1280;
  videoHeight = 720;
  children: Element[] = [];
  listeners = new Map<string, Array<(event: unknown) => unknown>>();
  addEventListener(name: string, fn: (event: unknown) => unknown) { this.listeners.set(name, [...(this.listeners.get(name) ?? []), fn]); }
  async emit(name: string) { for (const fn of this.listeners.get(name) ?? []) await fn({preventDefault() {}}); }
  append(...nodes: Element[]) { this.children.push(...nodes); }
  replaceChildren(...nodes: Element[]) { this.children = nodes; }
  play() { return Promise.resolve(); }
  getContext() { return {drawImage() {}}; }
  toBlob(fn: (blob: Blob) => void) { fn(new Blob([Buffer.from([0xff, 0xd8, 0xff, 0xd9])], {type:"image/jpeg"})); }
}
class Track extends Element {
  readyState: any = "live";
  stopped = false;
  constructor(public kind: "video" | "audio") { super(); }
  stop() { this.stopped = true; this.readyState = "ended"; }
}
class Stream {
  constructor(public tracks: Track[]) {}
  getTracks() { return this.tracks; }
  getVideoTracks() { return this.tracks.filter(track => track.kind === "video"); }
  getAudioTracks() { return this.tracks.filter(track => track.kind === "audio"); }
}
type Call = {path:string;body?:Record<string, any>;keepalive?:boolean;signal?:AbortSignal};
const initial = {active:false,visionReady:true,speechReady:true,audioEnabled:false,visual:null,transcript:[],errors:{vision:null,speech:null},busy:{vision:false,speech:false},lastFrameAt:null,lastAudioAt:null,fresh:false};
const drain = async () => { for (let i = 0; i < 5; i++) await new Promise<void>(resolve => setImmediate(resolve)); };
function deferred<T = unknown>() {
  let resolve!: (value:T) => void;
  const promise = new Promise<T>(done => {resolve = done;});
  return {promise,resolve};
}

function harness(options: {audio?:boolean;picker?:Promise<Stream>;image?:Promise<Blob>;respond?:(call:Call)=>unknown|Promise<unknown>} = {}) {
  const nodes = new Map<string,Element>();
  for (const match of capturePanel.matchAll(/\bid="([^"]+)"/g)) nodes.set(match[1],new Element());
  const el = (id:string) => {const element=nodes.get(id);assert.ok(element,id);return element;};
  const window = new Element();
  const stream = new Stream([new Track("video"), ...(options.audio === false ? [] : [new Track("audio")])]);
  const calls:Call[] = [];
  const captureOptions:unknown[] = [];
  const timers = new Map<number,{fn:()=>unknown;ms:number;interval:boolean}>();
  let nextTimer = 0, clock = 0;
  const recorders: Recorder[] = [];
  class Recorder {
    state = "inactive";
    ondataavailable: ((event:{data:Blob}) => void) | null = null;
    onstop: (()=>void) | null = null;
    onerror: (()=>void) | null = null;
    startArgs: unknown[] = [];
    constructor(public source:Stream, public options:{mimeType:string}) {recorders.push(this);}
    static isTypeSupported(type:string) {return type === "audio/webm;codecs=opus";}
    start(...args:unknown[]) {this.startArgs = args;this.state = "recording";}
    stop() {
      this.state = "inactive";
      this.ondataavailable?.({data:new Blob([Buffer.from([0x1a,0x45,0xdf,0xa3,recorders.indexOf(this)])],{type:this.options.mimeType})});
      this.onstop?.();
    }
  }
  const context = vm.createContext({
    document:{getElementById:el,createElement:(name:string)=>{
      const element=new Element();
      if(name==="canvas"&&options.image)element.toBlob=callback=>{void options.image!.then(callback);};
      return element;
    }},window,performance:{now:()=>clock},
    navigator:{mediaDevices:{getDisplayMedia:(constraints:unknown)=>{captureOptions.push(constraints);return options.picker ?? Promise.resolve(stream);}}},
    MediaStream:Stream,MediaRecorder:Recorder,Blob,Uint8Array,AbortController,console,
    btoa:(value:string)=>Buffer.from(value,"binary").toString("base64"),
    setTimeout:(fn:()=>unknown,ms:number)=>{const id=++nextTimer;timers.set(id,{fn,ms,interval:false});return id;},
    setInterval:(fn:()=>unknown,ms:number)=>{const id=++nextTimer;timers.set(id,{fn,ms,interval:true});return id;},
    clearTimeout:(id:number)=>timers.delete(id),clearInterval:(id:number)=>timers.delete(id),
    fetch:async(path:string,settings:{body?:string;keepalive?:boolean;signal?:AbortSignal})=>{
      const call={path,body:settings.body?JSON.parse(settings.body):undefined,keepalive:settings.keepalive,signal:settings.signal};calls.push(call);
      const custom=await options.respond?.(call);
      const data=custom ?? (path==="/lab/analysis/state"?initial:path==="/lab/analysis/start"?{sessionId:"capture-1"}:{ok:true});
      if(data && typeof data === "object" && "httpError" in data) return {ok:false,status:(data as any).httpError,json:async()=>({error:"Сессия истекла"})};
      return {ok:true,status:200,json:async()=>data};
    },
  });
  new vm.Script(captureScript).runInContext(context);
  async function tick(ms:number) {
    clock += ms;
    const entries=[...timers].filter(([,timer])=>timer.ms===ms);
    for(const [id,timer] of entries) {if(!timers.has(id))continue;if(!timer.interval)timers.delete(id);timer.fn();}
    await drain();
  }
  return {el,window,stream,calls,captureOptions,recorders,timers,tick,advance:(ms:number)=>{clock+=ms;}};
}

test("capture stays off until an explicit selection, sends a real frame and stops tracks on pagehide",async()=>{
  const h=harness();await drain();
  assert.equal(h.captureOptions.length,0);
  assert.equal(h.el("analysis-start").disabled,false);
  await h.el("analysis-start").emit("click");await drain();
  assert.deepEqual(JSON.parse(JSON.stringify(h.captureOptions[0])),{video:true,audio:true});
  assert.deepEqual(h.calls.find(call=>call.path.endsWith("/start"))?.body,{audio:true});
  const frame=h.calls.find(call=>call.path.endsWith("/frame"));
  assert.equal(frame?.body?.sequence,1);
  assert.deepEqual(Buffer.from(frame!.body!.data,"base64"),Buffer.from([0xff,0xd8,0xff,0xd9]));
  assert.equal(h.el("analysis-preview").srcObject,h.stream);
  await h.window.emit("pagehide");await drain();
  assert.equal(h.stream.getTracks().every(track=>track.stopped),true);
  assert.ok(h.calls.some(call=>call.path.endsWith("/stop")&&call.keepalive&&call.body?.sessionId==="capture-1"));
  assert.equal(h.el("analysis-preview").srcObject,null);
});

test("audio uploads contain complete independent recordings, with only one queued newest clip",async()=>{
  const pending=deferred();
  const h=harness({respond:call=>call.path.endsWith("/audio")&&call.body?.sequence===1?pending.promise:undefined});
  await drain();await h.el("analysis-start").emit("click");await drain();
  await h.tick(6000);await h.tick(6000);await h.tick(6000);
  assert.equal(h.recorders.length,4);
  assert.equal(h.recorders.every(recorder=>recorder.startArgs.length===0),true,"timeslice fragments must not be used");
  assert.equal(h.calls.filter(call=>call.path.endsWith("/audio")).length,1);
  assert.match(String(h.el("analysis-capture-status").textContent),/Пропущено аудиофрагментов.*1/);
  pending.resolve({ok:true});await drain();
  const uploads=h.calls.filter(call=>call.path.endsWith("/audio"));
  assert.deepEqual(uploads.map(call=>call.body?.sequence),[1,3]);
  assert.equal(uploads.every(call=>call.body?.mimeType==="audio/webm"),true);
  assert.equal(uploads.every(call=>Buffer.from(call.body!.data,"base64").subarray(0,4).equals(Buffer.from([0x1a,0x45,0xdf,0xa3]))),true);
});

test("missing tab audio is disclosed and sends no fabricated speech",async()=>{
  const h=harness({audio:false});await drain();await h.el("analysis-start").emit("click");await drain();
  assert.deepEqual(h.calls.find(call=>call.path.endsWith("/start"))?.body,{audio:false});
  assert.equal(h.recorders.length,0);
  assert.match(String(h.el("analysis-capture-status").textContent),/Звук не передаётся/);
  assert.equal(h.calls.some(call=>call.path.endsWith("/audio")),false);
});

test("a late browser selection is closed after stop without creating a server capture",async()=>{
  const picker=deferred<Stream>();const h=harness({picker:picker.promise});await drain();
  await h.el("analysis-start").emit("click");await drain();
  assert.equal(h.el("analysis-stop").disabled,false);
  await h.el("analysis-stop").emit("click");picker.resolve(h.stream);await drain();
  assert.equal(h.stream.getTracks().every(track=>track.stopped),true);
  assert.equal(h.calls.some(call=>call.path.endsWith("/start")),false);
});

test("a late server capture response is revoked after the page closes",async()=>{
  const pending=deferred();const h=harness({respond:call=>call.path.endsWith("/start")?pending.promise:undefined});
  await drain();await h.el("analysis-start").emit("click");await drain();
  await h.window.emit("pagehide");pending.resolve({sessionId:"late-capture"});await drain();
  assert.ok(h.calls.some(call=>call.path.endsWith("/stop")&&call.keepalive&&call.body?.sessionId==="late-capture"));
  assert.equal(h.calls.some(call=>call.path.endsWith("/frame")),false);
  assert.equal(h.stream.getTracks().every(track=>track.stopped),true);
});

test("expired capture stops tracks and suppresses future uploads",async()=>{
  const h=harness({respond:call=>call.path.endsWith("/frame")?{httpError:409}:undefined});
  await drain();await h.el("analysis-start").emit("click");await drain();
  assert.equal(h.stream.getTracks().every(track=>track.stopped),true);
  assert.match(String(h.el("analysis-capture-status").textContent),/завершилась/);
  const count=h.calls.filter(call=>call.path.endsWith("/frame")).length;
  await h.tick(5000);
  assert.equal(h.calls.filter(call=>call.path.endsWith("/frame")).length,count);
});

test("analysis renders transcript safely and marks stale context",async()=>{
  const text='<img src=x onerror=alert(1)>';
  const h=harness({respond:call=>call.path.endsWith("/state")?{...initial,active:true,fresh:false,visual:{text,at:1},transcript:[{id:1,text,at:1}]}:undefined});
  await drain();
  assert.equal(h.el("analysis-visual").textContent,text);
  assert.equal(h.el("analysis-transcript").children[0].children[1].textContent,text);
  assert.match(String(h.el("analysis-freshness").textContent),/устарел/);
  assert.equal(h.el("analysis-start").disabled,true,"another active capture cannot be replaced accidentally");
});

test("an inactive poll started before capture cannot stop the newly created session",async()=>{
  const oldPoll=deferred();let states=0;
  const h=harness({respond:call=>call.path.endsWith("/state")&&++states===2?oldPoll.promise:undefined});
  await drain();await h.tick(2000);
  await h.el("analysis-start").emit("click");await drain();
  oldPoll.resolve(initial);await drain();
  assert.equal(h.stream.getTracks().some(track=>track.stopped),false);
  assert.equal(h.calls.some(call=>call.path.endsWith("/stop")),false);
});

test("queued audio keeps its capture age and drops clips older than fifteen seconds",async()=>{
  const first=deferred(),second=deferred();
  const h=harness({respond:call=>call.path.endsWith("/audio")?(call.body?.sequence===1?first.promise:call.body?.sequence===2?second.promise:undefined):undefined});
  await drain();await h.el("analysis-start").emit("click");await drain();
  await h.tick(6000);await h.tick(6000);
  h.advance(5000);first.resolve({ok:true});await drain();
  let uploads=h.calls.filter(call=>call.path.endsWith("/audio"));
  assert.deepEqual(uploads.map(call=>[call.body?.sequence,call.body?.ageMs]),[[1,0],[2,5000]]);
  await h.tick(6000);h.advance(16000);second.resolve({ok:true});await drain();
  uploads=h.calls.filter(call=>call.path.endsWith("/audio"));
  assert.equal(uploads.length,2,"old queued audio must not become fresh at server receipt");
  assert.match(String(h.el("analysis-capture-status").textContent),/Пропущено аудиофрагментов.*1/);
  await h.tick(6000);
  assert.equal(h.calls.filter(call=>call.path.endsWith("/audio")).at(-1)?.body?.ageMs,0);
});

test("frame age includes image encoding time and stale frames are skipped",async()=>{
  for(const age of [1200,16000]) {
    const image=deferred<Blob>();const h=harness({audio:false,image:image.promise});
    await drain();await h.el("analysis-start").emit("click");await drain();
    h.advance(age);image.resolve(new Blob([Buffer.from([0xff,0xd8,0xff,0xd9])],{type:"image/jpeg"}));await drain();
    const frame=h.calls.find(call=>call.path.endsWith("/frame"));
    if(age>15000)assert.equal(frame,undefined);else assert.equal(frame?.body?.ageMs,age);
  }
});

test("old visual and speech entries are individually marked even while other context is fresh",async()=>{
  const h=harness({respond:call=>call.path.endsWith("/state")?{...initial,active:true,fresh:true,visual:{text:"Старый кадр",at:Date.now()-50000},transcript:[{id:1,text:"Старая речь",at:Date.now()-60000},{id:2,text:"Свежая речь",at:Date.now()}]}:undefined});
  await drain();
  assert.equal(h.el("analysis-freshness").textContent,"Свежий контекст");
  assert.match(String(h.el("analysis-visual-time").textContent),/устарел/);
  assert.match(String(h.el("analysis-transcript").children[0].children[0].textContent),/устарело/);
  assert.doesNotMatch(String(h.el("analysis-transcript").children[1].children[0].textContent),/устарело/);
});
