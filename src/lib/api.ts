import { useSyncExternalStore } from "react";

export const API_URL: string = ((import.meta.env['VITE_API_URL'] as string | undefined) ?? "").replace(/\/$/, "");
export const API_ENABLED = API_URL !== "";

export const CLIENT_ID = Math.random().toString(36).slice(2);

const TOKEN = "auth.token";
export const getToken = () => (typeof window === "undefined" ? null : localStorage.getItem(TOKEN));
export const setToken = (t: string | null) => { if (t) localStorage.setItem(TOKEN, t); else localStorage.removeItem(TOKEN); };

export class ApiError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

const unauthorized = new Set<() => void>();
export const onUnauthorized = (f: () => void) => { unauthorized.add(f); return () => { unauthorized.delete(f); }; };

export type ApiOptions = { signal?: AbortSignal; keepalive?: boolean; headers?: { "if-match": string } };

export async function api<T = unknown>(method: string, path: string, body?: unknown, options: ApiOptions = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(API_URL + path, {
      method,
      ...options,
      headers: { ...options.headers, ...(body === undefined ? {} : { "content-type": "application/json" }), "x-client-id": CLIENT_ID, ...(getToken() ? { authorization: `Bearer ${getToken()}` } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch (error) {
    if (options.signal?.aborted) throw error;
    throw new ApiError(0, "Нет связи с сервером");
  }
  const json = await res.json().catch(() => null) as { error?: string } | null;
  if (res.status === 401 && path !== "/auth/login") { setToken(null); unauthorized.forEach((f) => f()); }
  if (!res.ok) throw new ApiError(res.status, json?.error ?? "Ошибка сервера");
  return json as T;
}

let saveError: string | null = null;
const subs = new Set<() => void>();
export function setSaveError(e: string | null) { if (e !== saveError) { saveError = e; subs.forEach((f) => f()); } }
export const useSaveError = () => useSyncExternalStore((f) => { subs.add(f); return () => { subs.delete(f); }; }, () => saveError, () => null);
