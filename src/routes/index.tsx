import { createFileRoute } from "@tanstack/react-router";
import { PlaybackViewersPanel } from "@/components/playback-viewers-panel";

export const Route = createFileRoute("/")({
  head: () => ({
    meta: [
      { title: "Гостевой просмотр — пульт модератора" },
      {
        name: "description",
        content: "Проверка воспроизведения открытой трансляции без входа в аккаунт площадки.",
      },
    ],
  }),
  component: GuestPlayback,
});

function GuestPlayback() {
  return (
    <main className="min-h-full md:h-full md:overflow-y-auto">
      <div className="mx-auto max-w-4xl space-y-6 px-3 py-5 sm:px-6 sm:py-8 lg:py-12">
        <header className="space-y-2">
          <h1 className="text-2xl font-semibold tracking-tight">Гостевой просмотр</h1>
          <p className="text-sm leading-relaxed text-muted-foreground">
            Плеер открывает трансляцию без входа в аккаунт площадки. Чат и ИИ при этом не
            запускаются.
          </p>
        </header>
        <PlaybackViewersPanel />
      </div>
    </main>
  );
}
