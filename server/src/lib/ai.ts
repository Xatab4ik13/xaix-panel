/**
 * ИИ через любой OpenAI-совместимый сервис (OpenAI, OpenRouter, локальная модель и т.п.).
 * Настройка: AI_BASE_URL, AI_API_KEY, AI_MODEL в .env.
 */
const BASE = (process.env["AI_BASE_URL"] ?? "https://api.openai.com/v1").replace(/\/$/, "");
const KEY = process.env["AI_API_KEY"] ?? "";
const MODEL = process.env["AI_MODEL"] ?? "gpt-4o-mini";
const VISION_MODEL = process.env["AI_VISION_MODEL"] || MODEL;
const TIMEOUT_MS = 30_000;

export const aiReady = () => KEY !== "";

export class AiError extends Error {}

export async function complete(system: string, user: string, temperature = 0.9, image?: Buffer, signal?: AbortSignal): Promise<string> {
  if (!KEY) throw new AiError("ИИ не настроен: укажите AI_API_KEY в .env сервера");
  const res = await fetch(`${BASE}/chat/completions`, {
    method: "POST",
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]) : AbortSignal.timeout(TIMEOUT_MS),
    headers: { "content-type": "application/json", authorization: `Bearer ${KEY}` },
    body: JSON.stringify({ model: image ? VISION_MODEL : MODEL, temperature, messages: [{ role: "system", content: system }, { role: "user", content: image ? [{ type: "text", text: user }, { type: "image_url", image_url: { url: `data:image/jpeg;base64,${image.toString("base64")}` } }] : user }] }),
  }).catch(() => { throw new AiError("Нет связи с ИИ-сервисом"); });
  if (res.status === 429) throw new AiError("ИИ-сервис: слишком много запросов, попробуйте позже");
  if (res.status === 401 || res.status === 403) throw new AiError("ИИ-сервис отклонил ключ");
  if (!res.ok) throw new AiError(`ИИ-сервис вернул ошибку ${res.status}`);
  const j = await res.json() as { choices?: { message?: { content?: string } }[] };
  return (j.choices?.[0]?.message?.content ?? "").trim();
}

/** Список строк из ответа модели: по одной фразе на строку, без нумерации и кавычек. */
export const lines = (s: string) => s.split("\n").map((l) => l.replace(/^\s*(\d+[.)]|[-*•])\s*/, "").replace(/^["«]|["»]$/g, "").trim()).filter(Boolean);
