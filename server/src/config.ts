function req(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Не задана переменная ${name}`);
  return v;
}

const botSecret = req("BOT_SECRET");
if (!/^[0-9a-f]{64}$/i.test(botSecret)) throw new Error("BOT_SECRET должен быть 64 шестнадцатеричных символа");

export const config = {
  port: Number(process.env.PORT ?? 4000),
  databaseUrl: req("DATABASE_URL"),
  jwtSecret: new TextEncoder().encode(req("JWT_SECRET")),
  botKey: Buffer.from(botSecret, "hex"),
  corsOrigin: (process.env.CORS_ORIGIN ?? "http://localhost:8080").split(",").map((s) => s.trim()),
};
