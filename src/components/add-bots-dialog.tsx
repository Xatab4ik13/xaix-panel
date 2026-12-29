import { useState } from "react";
import { Upload, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { Btn } from "@/components/console";

export type NewBot = { name: string; login: string; password: string; group: "auto" | "manual" };

export function parseBotList(text: string) {
  const ok: Omit<NewBot, "group">[] = [];
  const bad: number[] = [];
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith("#")) return;
    const parts = line.split(/[;,:\t]/).map((p) => p.trim());
    const [login, password, name] = parts;
    if (i === 0 && /^(login|логин)$/i.test(login ?? "")) return;
    if (!login || !password) return void bad.push(i + 1);
    ok.push({ login, password, name: name || login });
  });
  return { ok, bad };
}

const input = "h-9 w-full rounded-md border border-input bg-background px-3 text-sm outline-none focus:border-ring";

export function AddBotsDialog({ onClose, onAdd, existing }: { onClose: () => void; onAdd: (b: NewBot[]) => void; existing: string[] }) {
  const [tab, setTab] = useState<"one" | "file">("one");
  const [group, setGroup] = useState<"auto" | "manual">("manual");
  const [form, setForm] = useState({ name: "", login: "", password: "" });
  const [file, setFile] = useState<{ name: string; ok: Omit<NewBot, "group">[]; bad: number[] } | null>(null);

  const dup = file ? file.ok.filter((b) => existing.includes(b.login)).length : 0;
  const fresh = file ? file.ok.filter((b) => !existing.includes(b.login)) : [];

  const readFile = async (f: File) => setFile({ name: f.name, ...parseBotList(await f.text()) });

  const submit = () => {
    if (tab === "one") {
      if (!form.login || !form.password) return;
      onAdd([{ ...form, name: form.name || form.login, group }]);
    } else onAdd(fresh.map((b) => ({ ...b, group })));
    onClose();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-background/70 sm:items-center backdrop-blur-sm" onClick={onClose}>
      <div className="max-h-[90dvh] w-full overflow-auto rounded-t-lg sm:w-[520px] sm:rounded-lg border border-border bg-card shadow-2xl" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between border-b border-border px-5 py-4">
          <h2 className="text-base font-semibold">Добавить ботов</h2>
          <button onClick={onClose} aria-label="Закрыть" className="text-muted-foreground hover:text-foreground"><X className="size-4" /></button>
        </div>

        <div className="space-y-5 p-5">
          <div className="grid grid-cols-2 gap-1 rounded-md bg-background p-1">
            {([["one", "Вручную"], ["file", "Из файла"]] as const).map(([k, l]) => (
              <button key={k} onClick={() => setTab(k)} className={cn("h-8 rounded text-sm", tab === k ? "bg-accent font-medium text-foreground" : "text-muted-foreground hover:text-foreground")}>{l}</button>
            ))}
          </div>

          {tab === "one" ? (
            <div className="space-y-3">
              <label className="block space-y-1.5"><span className="panel-title">Название</span>
                <input className={input} placeholder="Необязательно, по умолчанию — логин" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></label>
              <div className="grid grid-cols-2 gap-3">
                <label className="block space-y-1.5"><span className="panel-title">Логин</span>
                  <input className={input} value={form.login} onChange={(e) => setForm({ ...form, login: e.target.value })} /></label>
                <label className="block space-y-1.5"><span className="panel-title">Пароль</span>
                  <input className={input} type="password" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} /></label>
              </div>
            </div>
          ) : (
            <div className="space-y-3">
              <label
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => { e.preventDefault(); const f = e.dataTransfer.files[0]; if (f) void readFile(f); }}
                className="flex cursor-pointer flex-col items-center gap-2 rounded-md border border-dashed border-input bg-background px-4 py-8 text-center hover:border-ring"
              >
                <Upload className="size-5 text-muted-foreground" strokeWidth={1.75} />
                <span className="text-sm">{file ? file.name : "Перетащите файл или нажмите, чтобы выбрать"}</span>
                <span className="text-xs text-muted-foreground">CSV или TXT · одна строка: <span className="font-mono">логин;пароль;название</span></span>
                <input type="file" accept=".csv,.txt" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; if (f) void readFile(f); }} />
              </label>
              {file && (
                <div className="space-y-1 rounded-md border border-border px-3 py-2.5 text-sm">
                  <div className="flex justify-between"><span>Будет добавлено</span><span className="font-mono">{fresh.length}</span></div>
                  {dup > 0 && <div className="flex justify-between text-muted-foreground"><span>Уже есть в системе, пропущено</span><span className="font-mono">{dup}</span></div>}
                  {file.bad.length > 0 && <div className="flex justify-between text-destructive"><span>Ошибки в строках</span><span className="font-mono">{file.bad.slice(0, 6).join(", ")}{file.bad.length > 6 ? "…" : ""}</span></div>}
                </div>
              )}
            </div>
          )}

          <div className="space-y-1.5">
            <span className="panel-title">Группа</span>
            <div className="grid grid-cols-2 gap-1">
              <Btn active={group === "auto"} onClick={() => setGroup("auto")}>Автоматическая</Btn>
              <Btn active={group === "manual"} onClick={() => setGroup("manual")}>Управляемая</Btn>
            </div>
          </div>
        </div>

        <div className="flex justify-end gap-2 border-t border-border px-5 py-4">
          <Btn onClick={onClose}>Отмена</Btn>
          <Btn tone="primary" onClick={submit}>
            {tab === "one" ? "Добавить" : `Добавить ${fresh.length}`}
          </Btn>
        </div>
      </div>
    </div>
  );
}
