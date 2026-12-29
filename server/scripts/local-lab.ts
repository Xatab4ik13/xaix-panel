import { createLabApp } from "../src/lab/app.js";

const port = Number(process.env.LAB_PORT ?? 4100);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("LAB_PORT должен быть от 1 до 65535");
const browserTestEnabled = process.env.LOCAL_BROWSER_TEST === "1";
const controlToken = process.env.LOCAL_TEST_CONTROL_TOKEN;
if (browserTestEnabled && (!controlToken || controlToken.length < 24)) throw new Error("LOCAL_TEST_CONTROL_TOKEN должен содержать не менее 24 символов для браузерного тестового режима");
const { app, runner, analysis } = createLabApp(browserTestEnabled ? {
  browserTest: {
    controlToken: controlToken!,
    emailCode: process.env.LOCAL_TEST_EMAIL_CODE || "246810",
    emailUsers: (process.env.LOCAL_TEST_EMAIL_USERS || "mailbot").split(",").map(value => value.trim()).filter(Boolean),
    sessionTtlMs: 15_000,
  },
} : {});
let closing = false;
async function close() {
  if (closing) return;
  closing = true;
  analysis.dispose();
  // Delete sessions while the local HTTP endpoint is still accepting requests.
  await runner.close();
  await app.close();
}
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => {
  void close().catch(error => { console.error(error); process.exitCode = 1; });
});

try {
  await app.listen({ host: "127.0.0.1", port });
  console.log(`Локальная тестовая трансляция: http://127.0.0.1:${port}`);
  console.log("Два независимых пула: тестовые зрительские сессии и аккаунты чата.");
  console.log("Синтетические сессии проверяют счётчик, а не декодирование 1000 видеопотоков. Ctrl+C — остановка.");
} catch (error) {
  await close();
  throw error;
}
