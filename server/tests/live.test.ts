import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import { randomBytes } from "node:crypto";

process.env["BOT_SECRET"] = randomBytes(32).toString("hex");
process.env["JWT_SECRET"] = "live-test-only";
process.env["DATABASE_URL"] = "postgres://test:test@127.0.0.1:1/test";
const { liveRoutes } = await import("../src/routes/live.js");
const { signSession } = await import("../src/lib/auth.js");
const { publish } = await import("../src/lib/events.js");

test("SSE authenticates, forwards events and lets server close with client connected", {timeout:5000}, async () => {
  const app=Fastify(); await app.register(liveRoutes);
  const url=await app.listen({port:0,host:"127.0.0.1"});
  let reader:ReadableStreamDefaultReader<Uint8Array>|undefined;
  try {
    assert.equal((await fetch(`${url}/live`)).status,401);
    const token=await signSession({id:1,login:"tester",role:"owner"});
    const response=await fetch(`${url}/live?token=${encodeURIComponent(token)}`);
    assert.equal(response.status,200);
    reader=response.body!.getReader();
    assert.match(new TextDecoder().decode((await reader.read()).value),/retry: 3000/);
    publish({type:"scene",text:"test scene"});
    assert.match(new TextDecoder().decode((await reader.read()).value),/test scene/);
    await app.close();
    assert.equal((await reader.read()).done,true);
    // Closed clients must not receive later events or retain a ping timer.
    publish({type:"scene",text:"after close"});
  } finally {await reader?.cancel();await app.close();}
});
