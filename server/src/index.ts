import Fastify from "fastify";
import cors from "@fastify/cors";
import { config } from "./config.js";
import { authRoutes } from "./routes/auth.js";
import { dataRoutes } from "./routes/data.js";
import { liveRoutes } from "./routes/live.js";
import { controlRoutes } from "./routes/control.js";
import { aiRoutes } from "./routes/ai.js";
import { statsRoutes } from "./routes/stats.js";
import { proxyRoutes } from "./routes/proxies.js";
import { analysisRoutes } from "./routes/analysis.js";
import { viewerRoutes } from "./routes/viewers.js";
import { playbackRoutes } from "./routes/playback.js";
import { manager } from "./manager.js";
import { pool } from "./lib/db.js";
import { initializePlaybackService } from "./lib/playback-service.js";

const app = Fastify({ logger: true, bodyLimit: 5 * 1024 * 1024 });
await initializePlaybackService();
await app.register(cors, { origin: config.corsOrigin, methods: ["GET", "PUT", "POST", "DELETE"], allowedHeaders: ["content-type", "authorization", "x-client-id", "if-match"] });

app.get("/health", async () => ({ ok: true }));
await app.register(authRoutes);
await app.register(dataRoutes);
await app.register(liveRoutes);
await app.register(controlRoutes);
await app.register(aiRoutes);
await app.register(statsRoutes);
await app.register(proxyRoutes);
await app.register(analysisRoutes);
await app.register(viewerRoutes);
await app.register(playbackRoutes);

// Stop capture admission and abort pending model work before HTTP requests drain.
app.addHook("preClose", async () => {
  await manager.stop().catch(error => app.log.error(error));
});

app.addHook("onClose", async () => {
  try { await manager.dispose(); }
  finally { await pool.end(); }
});
let closing = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => {
  if (closing) return;
  closing = true;
  void app.close().catch(error => { app.log.error(error); process.exitCode = 1; });
});

await app.listen({ port: config.port, host: process.env.HOST || "0.0.0.0" });
