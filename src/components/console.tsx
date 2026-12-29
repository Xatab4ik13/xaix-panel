import { Link, useLocation } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { MonitorPlay, BotMessageSquare, Users, MessagesSquare, Keyboard, CircleHelp, Sparkles, ScrollText, BarChart3, PanelLeftClose, PanelLeftOpen, MoreHorizontal, Network } from "lucide-react";
import { cn } from "@/lib/utils";

const NAV = [
  { to: "/", label: "Гостевой просмотр", icon: MonitorPlay, exact: true },
  { to: "/chat", label: "Чат с ИИ", icon: BotMessageSquare, exact: true },
  { to: "/accounts", label: "Аккаунты", icon: Users, exact: false },
  { to: "/proxies", label: "Прокси", icon: Network, exact: false },
  { to: "/topics", label: "Темы и сообщения", icon: MessagesSquare, exact: false },
  { to: "/questions", label: "Вопросы", icon: CircleHelp, exact: false },
  { to: "/assistant", label: "ИИ-помощник", icon: Sparkles, exact: false },
  { to: "/hotkeys", label: "Горячие клавиши", icon: Keyboard, exact: false },
  { to: "/log", label: "Журнал", icon: ScrollText, exact: false },
  { to: "/stats", label: "Статистика", icon: BarChart3, exact: false },
] as const;

export function Sidebar() {
  const [collapsed, setCollapsed] = useState(false);
  return (
    <aside className={cn("hidden shrink-0 md:flex flex-col border-r border-border bg-sidebar text-sidebar-foreground transition-[width]", collapsed ? "w-14" : "w-52")}>
      <div className="flex h-10 items-center border-b border-sidebar-border px-3">
        {!collapsed && <span className="text-base font-semibold">Пульт</span>}
        <button
          onClick={() => setCollapsed(!collapsed)}
          aria-label={collapsed ? "Развернуть меню" : "Свернуть меню"}
          className="ml-auto text-muted-foreground hover:text-foreground"
        >
          {collapsed ? <PanelLeftOpen className="size-4" /> : <PanelLeftClose className="size-4" />}
        </button>
      </div>
      <nav className="flex flex-col gap-1 px-2 py-2">
        {NAV.map(({ to, label, icon: Icon, exact }) => (
          <Link
            key={to}
            to={to}
            title={label}
            activeOptions={{ exact }}
            className="flex h-9 items-center gap-3 rounded-md px-2.5 text-sm text-muted-foreground hover:bg-sidebar-accent hover:text-foreground"
            activeProps={{ className: "bg-sidebar-accent text-foreground! font-medium" }}
          >
            <Icon className="size-4 shrink-0" strokeWidth={1.75} />
            {!collapsed && <span>{label}</span>}
          </Link>
        ))}
      </nav>
    </aside>
  );
}

export function Panel({ title, right, children, className }: { title: string; right?: React.ReactNode; children: React.ReactNode; className?: string }) {
  return (
    <section className={cn("flex min-h-0 flex-col overflow-hidden bg-card", className)}>
      <header className="flex h-8 shrink-0 items-center justify-between border-b border-border px-3">
        <h2 className="text-sm font-semibold text-foreground">{title}</h2>
        {right}
      </header>
      <div className="min-h-0 flex-1 overflow-auto">{children}</div>
    </section>
  );
}

export function Btn({ children, tone = "default", active, onClick, className }: { children: React.ReactNode; tone?: "default" | "primary" | "danger" | "warn"; active?: boolean; onClick?: () => void; className?: string }) {
  const tones = {
    default: "border-border bg-secondary text-secondary-foreground hover:bg-accent",
    primary: "border-primary bg-primary text-primary-foreground hover:opacity-90",
    danger: "border-destructive/60 bg-destructive/15 text-destructive hover:bg-destructive/25",
    warn: "border-warning/60 bg-warning/10 text-warning hover:bg-warning/20",
  };
  return (
    <button onClick={onClick} className={cn("h-8 rounded-md border px-2.5 text-sm font-medium transition-colors", tones[tone], active && "border-transparent bg-primary/15 text-primary hover:bg-primary/20", className)}>
      {children}
    </button>
  );
}

const SHORT: Record<string, string> = { "/": "Просмотр", "/chat": "Чат с ИИ", "/accounts": "Аккаунты", "/proxies": "Прокси", "/topics": "Темы", "/questions": "Вопросы", "/assistant": "ИИ", "/hotkeys": "Клавиши", "/log": "Журнал", "/stats": "Статистика" };

const MOBILE_MAIN = new Set(["/", "/chat", "/accounts", "/topics"]);

export function MobileNav() {
  const [open, setOpen] = useState(false);
  const location = useLocation();
  const main = NAV.filter((item) => MOBILE_MAIN.has(item.to));
  const more = NAV.filter((item) => !MOBILE_MAIN.has(item.to));
  const moreActive = more.some((item) => location.pathname === item.to);

  useEffect(() => {
    if (!open) return;
    const close = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [open]);

  return (
    <nav className="fixed inset-x-0 bottom-0 z-40 border-t border-border bg-sidebar pb-[env(safe-area-inset-bottom)] md:hidden" aria-label="Разделы">
      {open && <div className="fixed inset-0" aria-hidden="true" onClick={() => setOpen(false)} />}
      <div className="relative grid grid-cols-5 gap-1 px-2 py-1">
        {main.map(({ to, icon: Icon, exact }) => (
          <Link
            key={to}
            to={to}
            activeOptions={{ exact }}
            className="flex h-12 min-w-0 flex-col items-center justify-center gap-0.5 rounded-md text-[11px] text-muted-foreground"
            activeProps={{ className: "bg-primary/15 text-primary! font-medium" }}
          >
            <Icon className="size-5" strokeWidth={1.75} />
            {SHORT[to]}
          </Link>
        ))}
        <div className="relative">
          {open && (
            <div id="mobile-more" className="absolute bottom-[calc(100%+0.75rem)] right-0 z-10 grid w-64 grid-cols-2 gap-1 rounded-lg border border-border bg-popover p-2 shadow-xl">
              {more.map(({ to, icon: Icon, exact }) => (
                <Link
                  key={to}
                  to={to}
                  activeOptions={{ exact }}
                  className="flex h-11 items-center gap-2 rounded-md px-3 text-xs font-medium text-muted-foreground"
                  activeProps={{ className: "bg-primary/15 text-primary!" }}
                  onClick={() => setOpen(false)}
                >
                  <Icon className="size-4 shrink-0" strokeWidth={1.75} />
                  {SHORT[to]}
                </Link>
              ))}
            </div>
          )}
          <button
            type="button"
            aria-label="Ещё разделы"
            aria-expanded={open}
            aria-controls="mobile-more"
            onClick={() => setOpen((value) => !value)}
            className={cn(
              "flex h-12 w-full flex-col items-center justify-center gap-0.5 rounded-md text-[11px]",
              open || moreActive ? "bg-primary/15 text-primary" : "text-muted-foreground",
            )}
          >
            <MoreHorizontal className="size-5" strokeWidth={1.75} />
            Ещё
          </button>
        </div>
      </div>
    </nav>
  );
}

export function Switch({ on, onChange, label }: { on: boolean; onChange: (on: boolean) => void; label: string }) {
  return (
    <button type="button" role="switch" aria-checked={on} aria-label={label} onClick={() => onChange(!on)}
      className={cn("relative h-5 w-9 shrink-0 rounded-full transition-colors", on ? "bg-primary" : "bg-input")}>
      <span className={cn("absolute top-0.5 size-4 rounded-full bg-foreground transition-[left]", on ? "left-[18px]" : "left-0.5")} />
    </button>
  );
}
