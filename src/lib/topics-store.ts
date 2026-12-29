import { createStore } from "./store";

export type Wave = "small" | "std" | "big";
export type Sub = { id: number; code: string; messages: string[] };
export type Topic = { id: number; code: string; label: string; color: string; wave: Wave; pinned: boolean; subs: Sub[] };

export const COLORS = ["bg-topic-hype", "bg-topic-react", "bg-topic-question", "bg-topic-compliment", "bg-topic-trolling"];

let uid = 100;
const sub = (code: string, messages: string[]): Sub => ({ id: ++uid, code, messages });

const INITIAL: Topic[] = [
  { id: 1, code: "HYPE", label: "Поддержка, удачный момент", color: COLORS[0]!, wave: "std", pinned: true, subs: [
    sub("W", ["W", "W W W", "вот это W", "заслуженно"]),
    sub("CLUTCH", ["клатч чистый", "как он это вытащил", "нервы стальные", "1 в 3, красиво"]),
    sub("GG", ["gg", "gg wp", "хорошая катка"]),
  ] },
  { id: 2, code: "REACT", label: "Реакция на происходящее", color: COLORS[1]!, wave: "std", pinned: true, subs: [
    sub("FAIL", ["ну бывает", "это было больно", "ауч"]),
    sub("CRINGE", ["я это не видел", "кринж", "давай забудем"]),
  ] },
  { id: 3, code: "QUESTION", label: "Вопросы стримеру", color: COLORS[2]!, wave: "small", pinned: false, subs: [
    sub("СЕТАП", ["какая мышка?", "сколько герц монитор?", "какие наушники?"]),
    sub("ИГРА", ["какой ранг сейчас?", "сколько часов в игре?"]),
  ] },
  { id: 4, code: "COMPLIMENT", label: "Комплименты", color: COLORS[3]!, wave: "small", pinned: false, subs: [sub("SUPPORT", ["ты лучший", "спасибо за стрим", "держись, всё получится"])] },
  { id: 5, code: "TROLLING", label: "Шутки и подколы", color: COLORS[4]!, wave: "big", pinned: false, subs: [sub("ПОДКОЛ", ["опять прицел в потолок", "это тактика такая?"])] },
];

export const [useTopics, setTopics] = createStore<Topic[]>("topics.v1", INITIAL, { path: "/data/topics", kind: "list" });

export const sortTopics = (l: Topic[]) => [...l.filter((t) => t.pinned), ...l.filter((t) => !t.pinned)];
