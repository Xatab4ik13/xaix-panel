import { createStore } from "@/lib/store";

export const [useStreamUrl, setStreamUrl] = createStore<string>("stream.v1", "", { path: "/data/settings/stream", kind: "setting" });
