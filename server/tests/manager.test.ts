import assert from "node:assert/strict";
import test from "node:test";
import { randomBytes } from "node:crypto";

process.env["BOT_SECRET"] = randomBytes(32).toString("hex");
process.env["JWT_SECRET"] = "manager-tests-only";
process.env["DATABASE_URL"] = "postgres://test:test@127.0.0.1:1/test";
const { Manager } = await import("../src/manager.js");
const { pool } = await import("../src/lib/db.js");
const { BotError } = await import("../src/adapter/browser-session.js");

type Session = { startReading():Promise<void>; close(): Promise<void>; health(): Promise<{ok:boolean;reason?:string}>; send(text:string):Promise<{confirmed:boolean}> };
type Entry = { id: number; name: string; status: "joining"|"online"|"retry"|"error"; attempts: number; healthFailures: number; session: Session|null; timer?: ReturnType<typeof setTimeout> };
type Internals = { entries:Map<number,Entry>; askCode(e:Entry):Promise<string>; healthTick():Promise<void>; lost(e:Entry,why:string):Promise<void>; waves:Set<ReturnType<typeof setTimeout>>; queue:{snapshot:{queued:number;joining:number}} };
function fixture() {
  const manager = new Manager(), internal = manager as unknown as Internals;
  let closes = 0, healthy = true;
  const entry:Entry = { id:7,name:"tester",status:"online",attempts:0,healthFailures:0,session:{
    async close() { closes++; }, async startReading() {}, async health() { return {ok:healthy,reason:"Нет сети"}; }, async send() { return {confirmed:false}; },
  } };
  internal.entries.set(entry.id,entry); manager.running = true; Object.assign(manager, { leased:true });
  return {manager,internal,entry,closes:()=>closes,setHealth:(value:boolean)=>{healthy=value;}};
}
const recorded: {sql:string;values:unknown[]}[] = [];
let dbFail = false;
const originalQuery = pool.query;
pool.query = (async (sql:string,values:unknown[] = []) => {
  recorded.push({sql,values});
  if (dbFail) throw new Error("database temporarily unavailable");
  if (sql.startsWith("insert into log")) return {rows:[{id:recorded.length,at:new Date()}],rowCount:1};
  return {rows:[],rowCount:0};
}) as typeof pool.query;
test.after(async () => { pool.query=originalQuery; await pool.end(); });

test("email wait expires and is removed from control state", async t => {
  const f=fixture();
  t.mock.timers.enable({apis:["setTimeout"]});
  const outcome=assert.rejects(f.internal.askCode(f.entry),/10 минут/);
  assert.deepEqual(f.manager.state().codes,[{id:7,name:"tester"}]);
  t.mock.timers.tick(10*60_000);
  await outcome; assert.deepEqual(f.manager.state().codes,[]);
  await f.manager.dispose();
});
test("stop cancels email wait, delayed waves, queued joins and closes active sessions", async t => {
  const f=fixture();
  t.mock.timers.enable({apis:["setTimeout"]});
  const outcome=assert.rejects(f.internal.askCode(f.entry),/остановлена/);
  let sent=false;
  f.internal.waves.add(setTimeout(()=>{sent=true;},1000));
  await f.manager.stop(); await outcome;
  t.mock.timers.tick(10*60_000);
  assert.equal(sent,false); assert.equal(f.closes(),1); assert.equal(f.manager.running,false);
  assert.equal(f.internal.entries.size,0); assert.equal(f.internal.queue.snapshot.queued,0);
  assert.deepEqual(f.manager.state().codes,[]);
  await f.manager.dispose();
});
test("health requires consecutive failures, recovery resets them, duplicate drops schedule one retry", async () => {
  const f=fixture(); f.setHealth(false);
  await f.internal.healthTick(); assert.equal(f.entry.status,"online");
  f.setHealth(true); await f.internal.healthTick(); assert.equal(f.entry.healthFailures,0);
  f.setHealth(false); await f.internal.healthTick(); await f.internal.healthTick();
  assert.equal(f.entry.status,"retry"); assert.equal(f.closes(),1); assert.equal(f.entry.attempts,1);
  await f.internal.lost(f.entry,"duplicate"); assert.equal(f.entry.attempts,1); assert.equal(f.closes(),1);
  await f.manager.dispose();
});
test("a delayed drop from an old entry cannot affect its replacement", async () => {
  const f=fixture(); const replacement={...f.entry,session:null};
  f.internal.entries.set(7,replacement);
  await f.internal.lost(f.entry,"old browser");
  assert.equal(replacement.status,"online"); assert.equal(f.closes(),0);
  await f.manager.dispose();
});
test("unconfirmed messages are not logged as delivered; failed sends are never resent", async () => {
  const f=fixture(); recorded.length=0;
  assert.deepEqual(await f.manager.say(7,"hello"),{confirmed:false});
  assert.ok(recorded.some(r=>r.sql.startsWith("insert into log") && r.values[0]==="mod"));
  assert.ok(!recorded.some(r=>r.sql.startsWith("insert into log") && r.values[0]==="msg"));
  let sends=0;
  f.entry.session!.send=async()=>{sends++;throw new BotError("Подтверждение не получено",false);};
  await assert.rejects(f.manager.say(7,"hello"),/Подтверждение/);
  assert.equal(sends,1); assert.equal(f.entry.status,"retry");
  await f.manager.dispose();
});
test("database logging failure does not prevent scheduling reconnect", async () => {
  const f=fixture(); dbFail=true;
  try {
    await f.internal.lost(f.entry,"network");
    assert.equal(f.entry.status,"retry"); assert.ok(f.entry.timer); assert.equal(f.entry.attempts,1);
  } finally { dbFail=false; await f.manager.dispose(); }
});
test("proxy changes are rejected while running, accepted after stop", async () => {
  const f=fixture(); let changed=false;
  await assert.rejects(f.manager.withStopped(async()=>{changed=true;}),/Стоп всё/);
  assert.equal(changed,false); await f.manager.stop();
  await f.manager.withStopped(async()=>{changed=true;}); assert.equal(changed,true);
  await f.manager.dispose();
});

test("log failure after a successful send does not disconnect or request a resend", async t => {
  const f=fixture(); dbFail=true;
  t.mock.method(console,"error",()=>{});
  try {
    assert.deepEqual(await f.manager.say(7,"hello"),{confirmed:false});
    assert.equal(f.entry.status,"online"); assert.equal(f.closes(),0);
  } finally { dbFail=false; await f.manager.dispose(); }
});
test("stop waits for in-flight status write before its final offline update", async () => {
  const f=fixture(), base=pool.query;
  let release!:()=>void, started=false;
  const waiting=new Promise<void>(resolve=>{release=resolve;});
  const finished:string[]=[];
  pool.query=(async(sql:string,values:unknown[])=>{
    if(sql.startsWith("update bots set status=$2")) {started=true;await waiting;finished.push("online");}
    else if(sql.startsWith("update bots set status = 'offline'")) finished.push("offline");
    return base.call(pool,sql,values);
  }) as typeof pool.query;
  try {
    const writing=(f.manager as unknown as {persistStatus(e:Entry,a:string,b:string):Promise<void>}).persistStatus(f.entry,"online","online");
    await new Promise<void>(resolve=>setImmediate(resolve)); assert.equal(started,true);
    const stopping=f.manager.stop(); await new Promise<void>(resolve=>setImmediate(resolve));
    assert.deepEqual(finished,[]); release(); await writing; await stopping;
    assert.deepEqual(finished,["online","offline"]);
  } finally {pool.query=base;await f.manager.dispose();}
});
test("loss of runtime lease during startup prevents queue dispatch", async () => {
  const manager=new Manager(),base=pool.query;
  let onLost=()=>{},resumes=0;
  Object.assign(manager,{
    lease:{async acquire(callback:()=>void){onLost=callback;},async release(){}},
    queue:{clear(){},wake(){},resume(){resumes++;},snapshot:{queued:0,joining:0}},
  });
  pool.query=(async(sql:string,values:unknown[])=>{
    if(sql.includes("key = 'stream'")) return {rows:[{value:"https://owned.test/stream"}]};
    if(sql.includes("key='proxy_source'")) {onLost();return {rows:[{value:"database"}]};}
    if(sql==="select * from bot_proxies") return {rows:[{bot_id:7,server:"http://proxy.test:3128",username:"",password_enc:""}]};
    return base.call(pool,sql,values);
  }) as typeof pool.query;
  try {
    await assert.rejects(manager.start(),/Связь с базой потеряна/);
    assert.equal(manager.running,false); assert.equal(resumes,0);
  } finally {pool.query=base;await manager.dispose();}
});
