import assert from "node:assert/strict";
import { test } from "node:test";
import { Companion } from "../src/bot.ts";
import { Telegram, poll } from "../src/telegram.ts";
import { database } from "./database.ts";

const bot = { id: 99, name: "Companion", username: "helper_bot" };
function update(id: number, chat: number, text: string, type = "group") {
  return {
    update_id: id,
    message: {
      message_id: id,
      date: 1,
      text,
      chat: { id: chat, type },
      from: { id: 1, first_name: "Ada" },
    },
  };
}

test("persists observations, settings, bot replies and deduplication across restarts", async (t) => {
  const connect = await database(t);
  let store = await connect();
  await store.saveSettings({ ...(await store.settings()), name: "Orbit" });
  await store.ingest(update(1, 10, "old message"));
  await store.ingest(update(2, 20, "isolated"));
  await store.ingest(update(3, 10, "@helper_bot hello"));
  await store.close();
  store = await connect();
  const pending = await store.pendingChats();
  assert.deepEqual(pending, [10, 20]);
  const first = await store.next(10);
  assert.ok(first);
  await store.finish(first);
  const second = await store.next(10);
  assert.ok(second);
  await store.finish(
    second,
    [{ id: 100, text: "hello back", author: bot, date: 2 }],
    900,
  );
  await store.close();
  store = await connect();
  assert.equal((await store.settings()).name, "Orbit");
  assert.equal(await store.ingest(update(3, 10, "duplicate")), undefined);
  assert.equal(await store.lastSpontaneous(10), 900);
  assert.deepEqual(
    (await store.history(10, null, 10)).map((item) => item.text),
    ["old message", "@helper_bot hello", "hello back"],
  );
  assert.deepEqual(
    (await store.history(20, null, 10)).map((item) => item.text),
    ["isolated"],
  );
  assert.deepEqual(await store.pendingChats(), [20]);
});

test(
  "keeps polling during generation, runs chats concurrently and orders each chat",
  { timeout: 5000 },
  async (t) => {
    const store = await (await database(t))();
    const held = Promise.withResolvers<void>();
    const firstStarted = Promise.withResolvers<void>();
    const otherSent = Promise.withResolvers<void>();
    const stopped = new AbortController();
    const sent: string[] = [];
    const contexts: { text: string; outgoing: boolean }[][] = [];
    const work = new Companion(
      store,
      bot,
      {
        decide: async () => false,
        generate: async (_settings, _bot, context) => {
          const records = JSON.parse(context);
          contexts.push(records);
          const text = records.at(-1).text;
          if (text === "first") {
            firstStarted.resolve();
            await held.promise;
          }
          return `${text} reply`;
        },
      },
      {
        typing: async () => {},
        send: async (_chat, value) => {
          sent.push(value);
          if (value === "other reply") otherSent.resolve();
          return { id: 100 + sent.length, date: 2 };
        },
      },
    );
    let polls = 0;
    const telegram = new Telegram("dummy-token", async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      polls++;
      if (polls === 1)
        return Response.json({
          ok: true,
          result: [update(1, 10, "first", "private")],
        });
      assert.equal(body.offset, 2);
      await firstStarted.promise;
      stopped.abort();
      return Response.json({
        ok: true,
        result: [
          update(3, 20, "other", "private"),
          update(2, 10, "second", "private"),
        ],
      });
    });
    try {
      await poll(telegram, (item) => work.receive(item), stopped.signal);
      await otherSent.promise;
      assert.deepEqual(sent, ["other reply"]);
      assert.deepEqual(
        contexts.map((records) => records.at(-1)?.text),
        ["first", "other"],
      );
    } finally {
      held.resolve();
      await work.drain();
    }
    assert.deepEqual(sent, ["other reply", "first reply", "second reply"]);
    assert.deepEqual(
      contexts[2]?.map(({ text, outgoing }) => [text, outgoing]),
      [
        ["first", false],
        ["first reply", true],
        ["second", false],
      ],
    );
  },
);

test("cooldown suppresses spontaneous replies but allows direct replies and live settings", async (t) => {
  const store = await (await database(t))();
  const decisions: boolean[] = [true, true, false, true];
  const sent: string[] = [];
  let typed = 0;
  const work = new Companion(
    store,
    bot,
    {
      decide: async () => decisions.shift() ?? false,
      generate: async (settings) => {
        assert.equal(typed, sent.length + 1);
        return settings.name;
      },
    },
    {
      typing: async () => {
        typed++;
      },
      send: async (_chat, value) => {
        sent.push(value);
        return { id: 100 + sent.length, date: 2 };
      },
    },
  );
  await work.receive(update(1, 10, "join in"));
  await work.receive(update(2, 10, "another aside"));
  await work.receive(update(3, 10, "hey @helper_bot"));
  await work.drain();
  assert.deepEqual(sent, ["Companion", "Companion"]);
  await store.saveSettings({
    ...(await store.settings()),
    cooldownSeconds: 0,
    name: "Orbit",
  });
  await work.receive(update(4, 10, "one more aside"));
  await work.drain();
  assert.deepEqual(sent, ["Companion", "Companion", "Orbit"]);
});

test("a failed generation keeps history and allows the next message through", async (t) => {
  const store = await (await database(t))();
  let attempts = 0;
  let sent = 0;
  const work = new Companion(
    store,
    bot,
    {
      decide: async () => {
        throw new Error("unavailable");
      },
      generate: async () => {
        if (++attempts === 1) throw new Error("unavailable");
        return "recovered";
      },
    },
    {
      typing: async () => {
        throw new Error("unavailable");
      },
      send: async () => ({ id: 100 + ++sent, date: 2 }),
    },
  );
  await work.receive(update(1, 10, "first", "private"));
  await work.receive(update(2, 10, "second", "private"));
  await work.drain();
  assert.equal(sent, 1);
  assert.equal((await store.history(10, null, 10)).length, 3);
  assert.deepEqual(await store.pendingChats(), []);
});

test("restores pending work with bounded context and retains the complete history", async (t) => {
  const connect = await database(t);
  const before = await connect();
  const long = "new message ".repeat(200).trim();
  await before.saveSettings({
    ...(await before.settings()),
    contextMessages: 2,
    contextCharacters: 512,
  });
  await before.ingest(update(1, -10, "first retained message", "supergroup"));
  await before.ingest(update(2, -10, "second retained message", "supergroup"));
  await before.ingest({
    ...update(3, -10, "other topic", "supergroup"),
    message: {
      ...update(3, -10, "other topic", "supergroup").message,
      is_topic_message: true,
      message_thread_id: 5,
    },
  });
  await before.ingest(update(4, -10, long, "supergroup"));
  await before.ingest(update(5, -10, "recent short trigger", "supergroup"));
  await before.close();

  const after = await connect();
  const contexts: string[] = [];
  const work = new Companion(
    after,
    bot,
    {
      decide: async (_settings, _bot, message) => JSON.parse(message).id >= 4,
      generate: async (_settings, _bot, context) => {
        contexts.push(context);
        return "restored reply";
      },
    },
    {
      typing: async () => {},
      send: async (item) => ({ id: 100 + item.id, date: 2 }),
    },
  );
  await work.restore();
  await work.drain();
  assert.equal(contexts.length, 1);
  const context = contexts[0] ?? "";
  assert.ok(context.length <= 512);
  assert.match(JSON.parse(context).at(-1).text, /^new message/);
  const history = await after.history(-10, null, 10);
  assert.deepEqual(
    history.map(({ text }) => text),
    [
      "first retained message",
      "second retained message",
      long,
      "restored reply",
      "recent short trigger",
    ],
  );
  assert.deepEqual(
    (await after.history(-10, null, 10, 5)).map(({ text }) => text),
    ["other topic"],
  );

  await after.saveSettings({ ...(await after.settings()), cooldownSeconds: 0 });
  await work.receive(update(6, -10, "new short trigger", "supergroup"));
  await work.drain();
  assert.deepEqual(
    JSON.parse(contexts[1] ?? "[]").map(({ text }: { text: string }) => text),
    ["recent short trigger", "new short trigger"],
  );
});

test("handles an anonymous administrator's reply, splits long replies and persists confirmed chunks", async (t) => {
  const store = await (await database(t))();
  const long = "🛰".repeat(4097);
  const sent: string[] = [];
  const work = new Companion(
    store,
    bot,
    {
      decide: async () => false,
      generate: async () => long,
    },
    {
      typing: async () => {},
      send: async (_item, text) => {
        sent.push(text);
        return { id: 200 + sent.length, date: 2 };
      },
    },
  );
  const message = update(1, -10, "what do you think?", "supergroup");
  await work.receive({
    ...message,
    message: {
      ...message.message,
      from: { id: 111, is_bot: true, first_name: "GroupAnonymousBot" },
      sender_chat: { id: -10, title: "Synthetic Group" },
      reply_to_message: { from: { id: bot.id }, message_id: 100 },
    },
  });
  await work.drain();
  assert.deepEqual(
    sent.map((chunk) => [...chunk].length),
    [4096, 1],
  );
  const history = await store.history(-10, null, 10);
  assert.equal(history[0]?.author, "Synthetic Group");
  assert.equal(
    history
      .filter(({ outgoing }) => outgoing)
      .map(({ text }) => text)
      .join(""),
    long,
  );
});

test("stores slash commands without responding and keeps normal mentions", async (t) => {
  const store = await (await database(t))();
  const decisions: object[] = [];
  const replies: string[] = [];
  const work = new Companion(
    store,
    bot,
    {
      decide: async (_settings, _bot, message) => {
        decisions.push(JSON.parse(message));
        return false;
      },
      generate: async (_settings, _bot, context) => {
        replies.push(JSON.parse(context).at(-1).text);
        return "synthetic reply";
      },
    },
    {
      typing: async () => {},
      send: async (message) => ({ id: 100 + message.id, date: 2 }),
    },
  );
  await work.receive(update(1, 10, "/search@helper_bot public archives"));
  await work.receive(update(2, 10, "/start", "private"));
  await work.receive(
    update(3, 10, "What changed in the latest PostgreSQL release?", "private"),
  );
  await work.receive(
    update(4, 10, "@helper_bot What changed in the latest PostgreSQL release?"),
  );
  await work.drain();
  assert.equal(decisions.length, 2);
  assert.deepEqual(replies, [
    "What changed in the latest PostgreSQL release?",
    "@helper_bot What changed in the latest PostgreSQL release?",
  ]);
  const history = await store.history(10, null, 10);
  assert.ok(history.some(({ text }) => text === "/start"));
  assert.ok(
    history.some(({ text }) => text === "/search@helper_bot public archives"),
  );
});
