import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { useTopics, setTopics, sortTopics } from "@/lib/topics-store";
import { cn } from "@/lib/utils";
import { Panel, Btn } from "@/components/console";
import { API_ENABLED, api } from "@/lib/api";

export const Route = createFileRoute("/assistant")({
  head: () => ({
    meta: [
      { title: "ИИ-помощник — пульт модератора" },
      { name: "description", content: "Подготовка вариантов сообщений и вопросов для тем с помощью ИИ." },
    ],
  }),
  component: Assistant,
});

const STYLES = ["Нейтральный", "Эмоциональный", "Ироничный", "Поддерживающий", "Короткие реакции"];

const SAMPLE = [
  "вот это поворот", "ну он красавчик", "я аж привстал", "это в нарезку однозначно", "как так-то",
  "спокойно, всё под контролем", "чат, вы это видели?", "нереально", "дайте повтор", "легенда",
  "ну всё, теперь точно победа", "это было близко", "реакция топ", "уважение", "без шансов",
];

const input = "w-full rounded-md border border-input bg-background px-3 text-sm outline-none focus:border-ring";

function Assistant() {
  const [prompt, setPrompt] = useState("Стример выиграл раунд в одиночку против троих");
  const [style, setStyle] = useState("Эмоциональный");
  const [count, setCount] = useState(8);
  const [limits, setLimits] = useState("Без мата, до 6 слов");
  const TARGETS = sortTopics(useTopics()).flatMap((t) => t.subs.map((s) => ({ id: s.id, name: `${t.code} / ${s.code}` })));
  const [targetId, setTargetId] = useState<number>(102);
  const target = (TARGETS.find((t) => t.id === targetId) ?? TARGETS[0])?.name ?? "—";
  const save = () => {
    const id = TARGETS.find((t) => t.name === target)?.id;
    const texts = result.filter((r) => r.on).map((r) => r.text);
    if (id == null || !texts.length) return;
    setTopics((l) => l.map((t) => ({ ...t, subs: t.subs.map((s) => (s.id === id ? { ...s, messages: [...s.messages, ...texts] } : s)) })));
    setSaved(`Добавлено ${texts.length} в ${target}`);
  };
  const [result, setResult] = useState<{ text: string; on: boolean }[]>([]);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const generate = () => {
    setBusy(true); setSaved(null); setError(null);
    if (API_ENABLED) {
      api<{ variants: string[] }>("POST", "/ai/generate", { prompt, style, count, limits })
        .then((r) => setResult(r.variants.map((text) => ({ text, on: true }))))
        .catch((e: Error) => setError(e.message))
        .finally(() => setBusy(false));
      return;
    }
    setTimeout(() => {
      const pool = [...SAMPLE].sort(() => Math.random() - 0.5).slice(0, count);
      setResult(pool.map((text) => ({ text, on: true })));
      setBusy(false);
    }, 700);
  };
  const chosen = result.filter((r) => r.on).length;

  return (
    <div className="flex min-h-full flex-col bg-background text-foreground lg:h-full">
      <header className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-2 px-3 py-2 lg:h-14 lg:flex-nowrap lg:px-4 lg:py-0">
        <h1 className="text-base font-semibold">ИИ-помощник</h1>
      </header>

      <main className="flex flex-col gap-2 p-2 pt-0 [&>*]:shrink-0 lg:grid lg:min-h-0 lg:flex-1 lg:grid-cols-[440px_1fr]">
        <Panel title="Запрос">
          <div className="space-y-5 p-4">
            <label className="block space-y-1.5"><span className="panel-title block">Тема или ситуация</span>
              <textarea rows={3} className={cn(input, "resize-none py-2")} value={prompt} onChange={(e) => setPrompt(e.target.value)} /></label>
            <div className="space-y-1.5"><span className="panel-title block">Стиль</span>
              <div className="flex flex-wrap gap-1.5">{STYLES.map((s) => <Btn key={s} active={style === s} onClick={() => setStyle(s)}>{s}</Btn>)}</div>
            </div>
            <label className="block space-y-1.5"><span className="panel-title block">Количество вариантов · {count}</span>
              <input type="range" min={3} max={15} value={count} onChange={(e) => setCount(+e.target.value)} className="w-full accent-primary" /></label>
            <label className="block space-y-1.5"><span className="panel-title block">Ограничения</span>
              <input className={cn(input, "h-9")} value={limits} onChange={(e) => setLimits(e.target.value)} /></label>
            <div className="space-y-1.5"><span className="panel-title block">Куда сохранить</span>
              <div className="flex flex-wrap gap-1.5">{TARGETS.map((t) => <Btn key={t.id} active={target === t.name} onClick={() => setTargetId(t.id)}>{t.name}</Btn>)}</div>
            </div>
            <Btn tone="primary" className="h-10 w-full text-sm" onClick={generate}>{busy ? "Генерирую…" : "Сгенерировать"}</Btn>
            {error && <p className="text-sm text-destructive">{error}</p>}
          </div>
        </Panel>

        <Panel
          title={result.length ? `Варианты · выбрано ${chosen} из ${result.length}` : "Варианты"}
          right={result.length > 0 && <Btn onClick={() => setResult(result.map((r) => ({ ...r, on: chosen < result.length })))}>{chosen < result.length ? "Выбрать все" : "Снять все"}</Btn>}
        >
          {result.length === 0 ? (
            <p className="p-4 text-sm text-muted-foreground">Опишите ситуацию слева и нажмите «Сгенерировать».</p>
          ) : (
            <div className="flex h-full flex-col">
              <ul className={cn("flex-1 overflow-auto", busy && "opacity-50")}>
                {result.map((r, i) => (
                  <li key={i} className="flex items-center gap-3 border-b border-border/60 px-4 py-1.5">
                    <input type="checkbox" checked={r.on} onChange={() => setResult(result.map((x, k) => (k === i ? { ...x, on: !x.on } : x)))} className="size-4 accent-primary" />
                    <input className="h-8 flex-1 rounded-md border border-transparent bg-transparent px-2 text-sm outline-none hover:border-input focus:border-ring focus:bg-background" value={r.text} onChange={(e) => setResult(result.map((x, k) => (k === i ? { ...x, text: e.target.value } : x)))} />
                  </li>
                ))}
              </ul>
              <div className="flex items-center gap-3 border-t border-border p-3">
                {saved && <span className="text-sm text-success">{saved}</span>}
                <Btn className="ml-auto h-9" onClick={generate}>Ещё варианты</Btn>
                <Btn tone="primary" className="h-9" onClick={save}>Добавить {chosen} в {target}</Btn>
              </div>
            </div>
          )}
        </Panel>
      </main>
    </div>
  );
}
