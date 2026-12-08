import assert from "node:assert/strict";
import { test } from "node:test";
import { OpenRouter } from "../src/llm.ts";
import { defaults } from "../src/settings.ts";
import { calculator, toolResult } from "../src/tools.ts";

const settings = {
  ...defaults,
  decisionModel: "example/decision",
  conversationModel: "example/conversation",
};

const searchOrigin = "https://search.example.invalid";
const endpoint = new URL("/search", searchOrigin);

const bot = { id: 99, name: "Companion", username: "helper_bot" };
const completion = (message: object, finish_reason = "stop") =>
  Response.json({ choices: [{ message, finish_reason }] });
const call = (name: string, args: object) => ({
  id: "call-1",
  type: "function",
  function: { name, arguments: JSON.stringify(args) },
});

test("separate models and bounded native tool calls with correlated results", async () => {
  const requests: string[] = [];
  const router = new OpenRouter(
    "dummy-key",
    searchOrigin,
    async (url, init) => {
      assert.equal(
        String(url),
        "https://openrouter.ai/api/v1/chat/completions",
      );
      assert.equal(
        new Headers(init?.headers).get("authorization"),
        "Bearer dummy-key",
      );
      assert.equal(init?.redirect, "error");
      const body = JSON.parse(String(init?.body));
      requests.push(body.model);
      assert.equal(body.stream, false);
      if (requests.length === 1) {
        assert.equal(body.tools, undefined);
        assert.deepEqual(body.reasoning, { effort: "low" });
        assert.equal(body.max_tokens, 256);
        return completion({ content: "RESPOND" });
      }
      if (requests.length === 2) {
        assert.equal(body.tools.length, 3);
        assert.deepEqual(body.provider, { require_parameters: true });
        assert.equal(body.parallel_tool_calls, undefined);
        assert.equal(body.messages[1].content, "[]");
        return completion(
          {
            content: null,
            tool_calls: [call("calculator", { expression: "2+3*4" })],
          },
          "tool_calls",
        );
      }
      assert.deepEqual(body.messages.at(-1), {
        role: "tool",
        tool_call_id: "call-1",
        content: "14",
      });
      return completion({ content: "The answer is 14.", tool_calls: [] });
    },
  );
  assert.equal(await router.decide(settings, bot, '{"text":"hi"}'), true);
  assert.equal(await router.generate(settings, bot, "[]"), "The answer is 14.");
  assert.deepEqual(requests, [
    settings.decisionModel,
    settings.conversationModel,
    settings.conversationModel,
  ]);

  let rounds = 0;
  const looping = new OpenRouter("dummy-key", searchOrigin, async () => {
    rounds++;
    return completion(
      { tool_calls: [call("calculator", { expression: "1" })] },
      "tool_calls",
    );
  });
  await assert.rejects(looping.generate(settings, bot, "[]"));
  assert.equal(rounds, 4);
});

test("handles rate limits, malformed responses and aborts", async () => {
  let requests = 0;
  const limited = new OpenRouter(
    "dummy-key",
    searchOrigin,
    async (_url, init) => {
      requests++;
      if (JSON.parse(String(init?.body)).model === settings.conversationModel)
        return completion({ content: "Still available" });
      return new Response(null, {
        status: 429,
        headers: { "Retry-After": "2" },
      });
    },
  );
  await assert.rejects(limited.decide(settings, bot, "{}"), { retryMs: 2000 });
  await assert.rejects(limited.decide(settings, bot, "{}"), { status: 429 });
  assert.equal(await limited.generate(settings, bot, "[]"), "Still available");
  assert.equal(requests, 2);
  const broken = new OpenRouter("dummy-key", searchOrigin, async () =>
    completion({ content: "uncertain" }),
  );
  await assert.rejects(broken.decide(settings, bot, "{}"));
  const truncated = new OpenRouter("dummy-key", searchOrigin, async () =>
    completion({ content: "incomplete" }, "length"),
  );
  await assert.rejects(truncated.generate(settings, bot, "[]"));
  const hung = new OpenRouter("dummy-key", searchOrigin, async (_url, init) => {
    assert.ok(init?.signal);
    return new Promise((_resolve, reject) =>
      init.signal?.addEventListener("abort", () => reject(init.signal?.reason)),
    );
  });
  const stop = new AbortController();
  const pending = hung.generate(settings, bot, "[]", stop.signal);
  stop.abort();
  await assert.rejects(pending);
});

test("SearXNG has a fixed endpoint, bounded results and no auth; tools validate arguments", async () => {
  const result = await toolResult(
    "web_search",
    JSON.stringify({ query: "hello&format=html" }),
    async (url, init) => {
      const target = new URL(String(url));
      assert.equal(
        target.origin + target.pathname,
        "https://search.example.invalid/search",
      );
      assert.equal(target.searchParams.get("q"), "hello&format=html");
      assert.equal(target.searchParams.get("format"), "json");
      assert.equal(init?.redirect, "error");
      assert.equal(init?.headers, undefined);
      return Response.json({
        results: Array.from({ length: 10 }, () => ({
          title: "Example",
          url: "https://example.com",
          content: "Snippet",
        })),
      });
    },
    undefined,
    { endpoint, query: "hello&format=html" },
  );
  assert.equal(JSON.parse(result).length, 5);
  assert.match(
    await toolResult("current_time", '{"timezone":"America/New_York"}'),
    /America\/New_York/,
  );
  assert.match(
    await toolResult("current_time", '{"timezone":"Bad/Zone"}'),
    /error/i,
  );
  let searchCalls = 0;
  const search = async () => {
    searchCalls++;
    return Response.json({ nope: [] });
  };
  assert.match(
    await toolResult(
      "web_search",
      '{"query":"private text"}',
      search,
      undefined,
      { endpoint, query: "approved" },
    ),
    /error/i,
  );
  assert.equal(searchCalls, 0);
  assert.match(
    await toolResult("web_search", '{"query":"approved"}', search, undefined, {
      endpoint,
      query: "approved",
    }),
    /error/i,
  );
  assert.equal(searchCalls, 1);
  assert.match(await toolResult("shell", '{"command":"echo hi"}'), /error/i);
  assert.equal(calculator("-(2 + 3) / .5"), -10);
  for (const input of ["1/0", "process.exit()", "1;2", "2(3)", "1 2"]) {
    assert.throws(() => calculator(input));
  }
});

test("rejects invalid SearXNG origins", async () => {
  for (const origin of [
    "http://search.example.invalid",
    "https://user@search.example.invalid",
    "https://search.example.invalid/other",
  ]) {
    assert.throws(() => new OpenRouter("dummy-key", origin), /HTTPS origin/);
  }
});

test("search checks each proposed query and bounds outbound requests per reply", async () => {
  const context = JSON.stringify([
    { text: "What changed in the latest PostgreSQL release?" },
  ]);
  const proposals = [
    "private team access code",
    "PostgreSQL release notes",
    "PostgreSQL release date",
  ];
  const checked: string[] = [];
  const searched: string[] = [];
  let round = 0;
  const router = new OpenRouter(
    "dummy-key",
    searchOrigin,
    async (url, init) => {
      const target = new URL(String(url));
      if (target.origin === searchOrigin) {
        assert.equal(target.pathname, "/search");
        assert.equal(init?.headers, undefined);
        searched.push(target.searchParams.get("q") ?? "");
        return Response.json({ results: [] });
      }
      assert.equal(
        String(url),
        "https://openrouter.ai/api/v1/chat/completions",
      );
      const body = JSON.parse(String(init?.body));
      assert.doesNotMatch(String(init?.body), /search\.example\.invalid/);
      if (body.model === settings.decisionModel) {
        assert.equal(body.tools, undefined);
        assert.deepEqual(body.reasoning, { effort: "low" });
        assert.equal(body.max_tokens, 256);
        const { query, conversation } = JSON.parse(body.messages[1].content);
        assert.deepEqual(conversation, JSON.parse(context));
        checked.push(query);
        return completion({
          content: query === proposals[0] ? "REJECT" : "ALLOW",
        });
      }
      if (round === 0) {
        round++;
        return completion(
          {
            tool_calls: proposals.map((query, index) => ({
              ...call("web_search", { query }),
              id: `search-${index}`,
            })),
          },
          "tool_calls",
        );
      }
      if (round === 1) {
        round++;
        assert.match(body.messages.at(-3).content, /error/);
        return completion(
          {
            tool_calls: [call("web_search", { query: "PostgreSQL changes" })],
          },
          "tool_calls",
        );
      }
      assert.match(body.messages.at(-1).content, /error/);
      return completion({ content: "No release details found." });
    },
  );
  assert.equal(
    await router.generate(settings, bot, context),
    "No release details found.",
  );
  assert.deepEqual(checked, proposals);
  assert.deepEqual(searched, proposals.slice(1));
});

test("search approval fails closed on model errors and ambiguous approval", async () => {
  for (const approval of [
    () => new Response(null, { status: 500 }),
    () => completion({ content: "ALLOW if the user confirms." }),
  ]) {
    let approvalRequested = false;
    let searchRequests = 0;
    const router = new OpenRouter(
      "dummy-key",
      searchOrigin,
      async (url, init) => {
        if (new URL(String(url)).origin === searchOrigin) searchRequests++;
        assert.equal(
          String(url),
          "https://openrouter.ai/api/v1/chat/completions",
        );
        const body = JSON.parse(String(init?.body));
        if (body.model === settings.decisionModel) {
          approvalRequested = true;
          return approval();
        }
        if (approvalRequested) {
          assert.match(body.messages.at(-1).content, /error/);
          return completion({ content: "I couldn't verify that." });
        }
        return completion(
          { tool_calls: [call("web_search", { query: "PostgreSQL release" })] },
          "tool_calls",
        );
      },
    );
    assert.equal(
      await router.generate(
        settings,
        bot,
        '[{"text":"What is the latest PostgreSQL release?"}]',
      ),
      "I couldn't verify that.",
    );
    assert.equal(approvalRequested, true);
    assert.equal(searchRequests, 0);
  }
});
