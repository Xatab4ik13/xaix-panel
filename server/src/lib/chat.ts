import { hhmmss, publish, type ChatMessage } from "./events.js";

/** Последние сообщения чата стрима (в памяти). Заполняет менеджер ботов, когда читает чат. */
const MAX = 300;
const buf: ChatMessage[] = [];
let seq = 0;

export function pushChat(u: string, m: string, bot: boolean): ChatMessage {
  const msg: ChatMessage = { id: ++seq, t: hhmmss(new Date()), u, m, bot };
  buf.push(msg);
  if (buf.length > MAX) buf.shift();
  publish({ type: "chat", message: msg });
  return msg;
}

export const recentChat = () => [...buf];
