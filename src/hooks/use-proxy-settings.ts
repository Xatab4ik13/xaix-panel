import { useEffect, useState } from "react";
import { api, API_ENABLED } from "@/lib/api";

export type ProxyAssignment = {
  botId: number;
  name: string;
  server: string;
  username: string;
  passwordConfigured: boolean;
};

type ProxySettings = {
  source: "database" | "file";
  items: ProxyAssignment[];
  running: boolean;
};

type ProxyInput = { server: string; username: string; password?: string };

export function useProxySettings() {
  const [settings, setSettings] = useState<ProxySettings | null>(null);
  const [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(API_ENABLED);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    if (!API_ENABLED) return;
    let active = true;
    api<ProxySettings>("GET", "/data/proxies")
      .then((result) => {
        if (active) setSettings(result);
      })
      .catch((reason: unknown) => {
        if (!active) return;
        setSettings(null);
        setError(reason instanceof Error ? reason.message : "Не удалось загрузить прокси");
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [revision]);

  const needsImport =
    settings?.source === "file" && settings.items.some((item) => Boolean(item.server));
  const disabled = loading || busy || !settings || settings.running;

  const clearFeedback = () => {
    setError("");
    setNotice("");
  };

  const refresh = () => {
    clearFeedback();
    setLoading(true);
    setRevision((value) => value + 1);
  };

  const write = async (
    method: "PUT" | "DELETE" | "POST",
    path: string,
    body: ProxyInput | undefined,
    success: string,
  ) => {
    if (disabled || (method === "POST" ? !needsImport : needsImport)) return false;
    setBusy(true);
    clearFeedback();
    try {
      await api(method, path, body);
      refresh();
      setNotice(success);
      return true;
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Не удалось изменить назначение прокси");
      return false;
    } finally {
      setBusy(false);
    }
  };

  return {
    settings,
    loading,
    busy,
    error,
    notice,
    needsImport,
    disabled,
    editorDisabled: disabled || needsImport,
    clearFeedback,
    refresh,
    save: (id: number, body: ProxyInput) =>
      write("PUT", `/data/proxies/${id}`, body, "Назначение прокси сохранено."),
    remove: (id: number) =>
      write("DELETE", `/data/proxies/${id}`, undefined, "Назначение прокси удалено."),
    importFile: () =>
      write("POST", "/data/proxies/import", undefined, "Назначения из файла импортированы."),
  };
}

export type ProxyManager = ReturnType<typeof useProxySettings>;

type GuestSettings = ProxySettings & {
  enabled: boolean;
  canDisable: boolean;
  version: number;
};

/** Guest slots are independent of chat accounts. Each edit returns a complete snapshot. */
export function useGuestProxySettings(version: number | undefined, locked: boolean, count: number) {
  const [settings, setSettings] = useState<GuestSettings | null>(null);
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const supported = API_ENABLED && version !== undefined;
  const needsRead =
    supported && (!settings || settings.version < version || (settings.running && !locked));

  useEffect(() => {
    if (version === undefined || !needsRead || busy) return;
    let active = true;
    const request = new AbortController();
    const timeout = setTimeout(() => request.abort(), 8_000);
    api<GuestSettings>("GET", "/playback/proxies", undefined, { signal: request.signal })
      .then((next) => {
        if (!active) return;
        if (!next || !Number.isSafeInteger(next.version) || next.version < version) {
          throw new Error("Не удалось получить свежие назначения прокси.");
        }
        setSettings(next);
        setNotice("");
        setError("");
      })
      .catch((reason: unknown) => {
        if (!active) return;
        setSettings(null);
        setNotice("");
        setError(
          request.signal.aborted
            ? "Сервер не ответил. Обнови назначения прокси."
            : reason instanceof Error
              ? reason.message
              : "Не удалось загрузить прокси гостей",
        );
      })
      .finally(() => clearTimeout(timeout));
    return () => {
      active = false;
      clearTimeout(timeout);
      request.abort();
    };
  }, [needsRead, busy, revision, version]);

  const clearFeedback = () => {
    setError("");
    setNotice("");
  };
  const refresh = () => {
    clearFeedback();
    setSettings(null);
    setRevision((value) => value + 1);
  };
  const editorDisabled = !supported || !settings || needsRead || busy || locked;

  const write = async (
    method: "PUT" | "DELETE",
    slot: number | "mode",
    body: ProxyInput | { enabled: boolean } | undefined,
    success: string,
  ) => {
    if (editorDisabled || !settings) return false;
    setBusy(true);
    clearFeedback();
    const request = new AbortController();
    const timeout = setTimeout(() => request.abort(), 15_000);
    try {
      const next = await api<GuestSettings>(method, `/playback/proxies/${slot}`, body, {
        signal: request.signal,
        headers: { "if-match": `"${settings.version}"` },
      });
      setSettings(next);
      setNotice(success);
      return next;
    } catch (reason) {
      const status = reason instanceof Error && "status" in reason ? reason.status : null;
      if (request.signal.aborted || status === 0 || status === 412 || status === 503) refresh();
      setError(
        request.signal.aborted
          ? "Нет подтверждения сохранения. Проверь назначения прокси."
          : reason instanceof Error
            ? reason.message
            : "Не удалось изменить прокси гостя",
      );
      return false;
    } finally {
      clearTimeout(timeout);
      setBusy(false);
    }
  };

  const bySlot = new Map(settings?.items.map((item) => [item.botId, item]));
  const slots = Array.from({ length: count }, (_, index) => index + 1);
  const unassigned = slots.filter((slot) => !bySlot.get(slot)?.server);
  const total = bySlot.size;
  const allAssigned =
    total > 0 &&
    settings?.items.every(
      ({ botId, server }) =>
        Number.isSafeInteger(botId) && botId >= 1 && botId <= total && !!server,
    ) === true;
  return {
    supported,
    settings,
    bySlot,
    slots,
    unassigned,
    total,
    allAssigned,
    busy,
    error,
    notice,
    refresh,
    clearFeedback,
    editorDisabled,
    loading: needsRead && !error,
    blocksStart:
      supported && (editorDisabled || (settings?.enabled === true && unassigned.length > 0)),
    save: async (id: number, body: ProxyInput) =>
      !!(await write("PUT", id, body, `Прокси для гостя №${id} сохранён.`)),
    remove: async (id: number) =>
      !!(await write("DELETE", id, undefined, `Назначение для гостя №${id} удалено.`)),
    toggle: (enabled: boolean) => write("PUT", "mode", { enabled }, ""),
  };
}

export type GuestProxyManager = ReturnType<typeof useGuestProxySettings>;
