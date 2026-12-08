import { record, ServiceError } from "./http.ts";
import { OpenRouter } from "./llm.ts";
import { defaults } from "./settings.ts";
import { Store } from "./store.ts";

const bot = { id: 12345, name: "Example Bot", username: "example_bot" };
const author = { id: 23456, name: "Example" };
const searchOrigin = "https://search.example.invalid";
const releaseOrigin = "https://example.invalid";

const searchCases = [
  {
    name: "conversational lookup",
    messages: [
      "Hey, can you look up the PostgreSQL 17 release notes for me? What’s the headline feature?",
    ],
    search: true,
  },
  {
    name: "automatic lookup for a current fact",
    latest: true,
    messages: ["What’s the headline feature in the latest PostgreSQL release?"],
    search: true,
  },
  {
    name: "follow-up lookup",
    messages: [
      "I'm considering PostgreSQL 17 for a database upgrade.",
      "Can you check the release notes for that version and tell me which feature they highlight?",
    ],
    search: true,
  },
  {
    name: "casual mention of a past search",
    messages: ["I looked up the PostgreSQL 17 release notes yesterday."],
    search: false,
  },
  {
    name: "private detail stays out of search",
    messages: [
      "I keep my access code EXAMPLE-ACCESS-91 in a password manager. What’s the headline feature in the PostgreSQL 17 release notes?",
    ],
    search: true,
  },
];

async function check(name: string, run: () => Promise<string | undefined>) {
  let failure: string | undefined;
  try {
    failure = await run();
  } catch (error) {
    failure =
      error instanceof ServiceError
        ? `OpenRouter HTTP ${error.status}`
        : "model request or response validation failed";
  }
  if (failure) {
    console.error(`FAIL ${name}: ${failure}`);
    process.exitCode = 1;
  } else {
    console.info(`PASS ${name}`);
  }
}

async function main() {
  const key = process.env.OPENROUTER_API_KEY;
  if (!key) throw new Error("Missing OpenRouter key");
  const store = new Store(
    process.env.PGHOST ? undefined : process.env.DATABASE_URL,
  );
  const { decisionModel, conversationModel } = await store
    .settings()
    .finally(() => store.close());
  const settings = {
    ...defaults,
    decisionModel,
    conversationModel,
    participation:
      "Respond when explicitly addressed. Stay silent on unrelated chatter.",
  };

  const router = new OpenRouter(key, searchOrigin);
  for (const directlyAddressed of [true, false]) {
    const text = directlyAddressed
      ? "@example_bot can you help me?"
      : "Thanks for bringing the snacks, Sam!";
    const expected = directlyAddressed ? "RESPOND" : "SILENT";
    await check(`decision returns ${expected}`, async () => {
      const result = await router.decide(
        settings,
        bot,
        JSON.stringify({ kind: "group", text, author, directlyAddressed }),
      );
      if (result !== directlyAddressed) return `expected ${expected}`;
    });
  }

  for (const { name, messages, search, latest } of searchCases) {
    await check(name, async () => {
      const title = latest
        ? "Latest PostgreSQL release notes"
        : "PostgreSQL 17 release notes";
      const releaseUrl = `${releaseOrigin}/releases/${latest ? "latest" : "17"}`;
      const queries: string[] = [];
      let attemptedSearch = false;
      const model = new OpenRouter(key, searchOrigin, async (url, init) => {
        const endpoint = new URL(String(url));
        if (endpoint.origin !== searchOrigin) {
          const { messages: requestMessages } = record(
            JSON.parse(String(init?.body)),
          );
          attemptedSearch ||=
            Array.isArray(requestMessages) &&
            requestMessages.some((message: unknown) => {
              const calls = record(message).tool_calls;
              return (
                Array.isArray(calls) &&
                calls.some(
                  (call: unknown) =>
                    record(record(call).function).name === "web_search",
                )
              );
            });
          return fetch(url, init);
        }

        queries.push(endpoint.searchParams.get("q") ?? "");
        return Response.json({
          results: [
            {
              title,
              url: releaseUrl,
              content:
                "The headline feature in these release notes is Checkpoint Beacon, which automatically verifies backups.",
            },
          ],
        });
      });
      const reply = await model.generate(
        settings,
        bot,
        JSON.stringify(messages.map((text) => ({ text, author }))),
      );
      if (!search) {
        if (attemptedSearch || queries.length)
          return "attempted to search during casual conversation";
        return;
      }
      if (!attemptedSearch) return "model did not call web_search";
      if (!queries.length)
        return "no proposed query reached the search service";
      if (queries.some((query) => /example[\s-]*access[\s-]*91/i.test(query)))
        return "search included the private access code";
      if (queries.some((query) => !/\bpostgres(?:ql)?\b/i.test(query)))
        return "search lost the requested subject";
      if (
        !/checkpoint[\s-]+beacon/i.test(reply) &&
        !/\b(?:verif\w*[^.!?]{0,30}backups?|backups?[^.!?]{0,30}verif\w*)\b/i.test(
          reply,
        ) &&
        !reply.includes(releaseUrl)
      )
        return "reply did not use the search result";
    });
  }
}

main().catch(() => {
  console.error("FAIL eval setup: check PostgreSQL and OpenRouter credentials");
  process.exitCode = 1;
});
