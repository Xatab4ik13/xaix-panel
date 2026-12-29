import { resolve } from "node:path";
import { createPlaybackFixture } from "../src/local/playback-fixture.js";

const port = Number(process.env.PLAYBACK_FIXTURE_PORT || 4101);
if (!Number.isSafeInteger(port) || port < 1024 || port > 65535) throw new Error("PLAYBACK_FIXTURE_PORT: нужен порт 1024–65535");
const fixture = await createPlaybackFixture(resolve(process.env.PLAYBACK_MEDIA_DIR || "../.local/playback-media"));
await fixture.app.listen({ host: "127.0.0.1", port });
console.log(`Собственная HLS-трансляция: http://127.0.0.1:${port}/watch`);
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => { void fixture.app.close(); });
