import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { playbackPage } from "../src/local/playback-page.js";

test("page includes an original two-column stream layout and selectable HLS renditions", () => {
  const page = playbackPage();
  assert.match(page, /<video id="stream"[^>]*controls/);
  assert.match(page, /<select id="quality"/);
  assert.match(page, /<option value="360p">360p/);
  assert.match(page, /<option value="720p">720p/);
  assert.match(page, /hls\.loadSource\('\/live\.m3u8'\)/);
  assert.match(page, /hls\.levels\.findIndex/);
  assert.match(page, /querySelector|document\.getElementById/);
  assert.doesNotMatch(page, /https?:\/\//);
  assert.doesNotMatch(page, /\.innerHTML\s*=/);
  const scripts = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.equal(scripts.length, 1);
  assert.doesNotThrow(() => new vm.Script(scripts[0][1]));
});

test("presence reports actual media progress and pauses instead of invented counters", () => {
  const page = playbackPage();
  const source = page.slice(
    page.indexOf("function presencePayload() {"),
    page.indexOf("\nasync function heartbeat()"),
  );
  const video = {
    currentTime: 12.75,
    paused: false,
    ended: false,
    readyState: 4,
    getVideoPlaybackQuality: () => ({ totalVideoFrames: 390, droppedVideoFrames: 12 }),
  };
  const context = vm.createContext({ video });
  new vm.Script(source).runInContext(context);
  const payload = () =>
    JSON.parse(new vm.Script("JSON.stringify(presencePayload())").runInContext(context));
  assert.deepEqual(payload(), { position: 12.75, frames: 378, playing: true });
  video.paused = true;
  assert.equal(payload().playing, false);
  video.paused = false;
  video.readyState = 1;
  assert.equal(payload().playing, false);
  assert.match(page, /pagehide[\s\S]*method: 'DELETE'[\s\S]*keepalive: true/);
});

test("chat keeps stable message nodes and renders untrusted names/text as plain text", () => {
  class Element {
    textContent = "";
    className = "";
    dataset: Record<string, string> = {};
    hidden = false;
    children: Element[] = [];
    parent?: Element;
    scrollHeight = 0;
    scrollTop = 0;
    clientHeight = 100;
    append(...elements: Element[]) {
      for (const element of elements) {
        element.remove();
        element.parent = this;
        this.children.push(element);
      }
    }
    remove() {
      if (this.parent) {
        this.parent.children = this.parent.children.filter((element) => element !== this);
        this.parent = undefined;
      }
    }
  }
  const page = playbackPage();
  const source = page.slice(
    page.indexOf("function renderMessages(messages) {"),
    page.indexOf("\nasync function pollState()"),
  );
  const list = new Element(),
    empty = new Element();
  const context = vm.createContext({
    document: { createElement: () => new Element() },
    rows: new Map(),
    el: (id: string) => (id === "chat-list" ? list : empty),
    userScrolled: false,
  });
  new vm.Script(source).runInContext(context);
  const render = (messages: unknown[]) => {
    context.messages = messages;
    new vm.Script("renderMessages(messages)").runInContext(context);
  };
  render([
    {
      id: 1,
      name: "<b>user</b>",
      text: '<img src=x onerror="alert(1)">',
      at: "2026-12-27T10:00:00Z",
    },
  ]);
  const first = list.children[0];
  assert.equal(first.children[0].children[0].textContent, "<b>user</b>");
  assert.equal(first.children[1].textContent, '<img src=x onerror="alert(1)">');
  assert.equal(first.dataset.messageId, "1");
  assert.equal(empty.hidden, true);
  render([
    { id: 1, name: "name", text: "updated", at: "2026-12-27T10:00:00Z" },
    { id: 2, name: "next", text: "second", at: "invalid" },
  ]);
  assert.equal(list.children[0], first);
  assert.equal(first.children[1].textContent, "updated");
  assert.equal(list.children[1].children[0].children[1].textContent, "");
  render([]);
  assert.equal(list.children.length, 0);
  assert.equal(empty.hidden, false);
});
