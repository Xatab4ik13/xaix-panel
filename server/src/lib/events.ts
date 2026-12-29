import { EventEmitter } from "node:events";

/**
 * Шина событий для живого пульта.
 * changed — раздел изменён (пульты перечитывают его), log — новая запись журнала, chat — сообщение чата.
 */
export type LiveEvent =
  | { type: "changed"; section: string; origin?: string }
  | { type: "log"; entry: LogEntry }
  | { type: "chat"; message: ChatMessage }
  | { type: "scene"; text: string }
  | { type: "control"; running: boolean; paused: boolean; codes: { id: number; name: string }[] };

export type LogKind = "conn" | "wave" | "msg" | "error" | "mod";
export type LogEntry = { id: number; t: string; kind: LogKind; who: string; m: string };
export type ChatMessage = { id: number; t: string; u: string; m: string; bot: boolean };

const bus = new EventEmitter();
bus.setMaxListeners(0);

export const publish = (e: LiveEvent) => bus.emit("event", e);
export const subscribe = (f: (e: LiveEvent) => void) => { bus.on("event", f); return () => { bus.off("event", f); }; };

export const hhmmss = (d: Date) => d.toTimeString().slice(0, 8);
