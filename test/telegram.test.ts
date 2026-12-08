import assert from "node:assert/strict";
import { test } from "node:test";
import { jsonRequest } from "../src/http.ts";
import { observe, Telegram } from "../src/telegram.ts";

test("uses Telegram's actual HTTP 429 delay and sends a complete reply in its topic", async () => {
  const synthetic = new Telegram("dummy-token", async (url, init) => {
    assert.equal(init?.redirect, "error");
    const target = new URL(String(url));
    assert.equal(target.origin, "https://api.telegram.org");
    const body = JSON.parse(String(init?.body));
    switch (target.pathname) {
      case "/botdummy-token/getMe":
        return Response.json({
          ok: true,
          result: { id: 99, first_name: "Companion" },
        });
      case "/botdummy-token/getUpdates":
        return Response.json(
          { ok: false, error_code: 429, parameters: { retry_after: 123 } },
          { status: 429 },
        );
      case "/botdummy-token/sendChatAction":
        assert.deepEqual(body, {
          chat_id: -10,
          message_thread_id: 8,
          action: "typing",
        });
        return Response.json({ ok: true, result: true });
      case "/botdummy-token/sendMessage":
        assert.equal(body.chat_id, -10);
        assert.equal(body.message_thread_id, 8);
        assert.equal(body.reply_parameters.message_id, 5);
        assert.equal(body.text, "A complete\nresponse.");
        return Response.json({ ok: true, result: { message_id: 6, date: 20 } });
      default:
        throw new Error("Unexpected Telegram request");
    }
  });
  const { signal } = new AbortController();
  assert.equal((await synthetic.identify(signal)).id, 99);
  await assert.rejects(synthetic.updates(undefined, signal), {
    retryMs: 123000,
  });
  const message = observe({
    message: {
      chat: { id: -10, type: "supergroup" },
      date: 10,
      message_id: 5,
      is_topic_message: true,
      message_thread_id: 8,
    },
  });
  assert.ok(message);
  await synthetic.typing(message, signal);
  assert.deepEqual(
    await synthetic.send(message, "A complete\nresponse.", signal),
    { id: 6, date: 20 },
  );
});

test("HTTP deadline aborts a stalled request", async () => {
  const keepAlive = setInterval(() => {}, 100);
  try {
    const request = jsonRequest(
      async (_url, options) => {
        const signal = options?.signal;
        assert.ok(signal);
        return new Promise((_resolve, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason)),
        );
      },
      "https://synthetic.invalid",
      {},
      10,
    );
    await assert.rejects(request, { name: "TimeoutError" });
  } finally {
    clearInterval(keepAlive);
  }
});
