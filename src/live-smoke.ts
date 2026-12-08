import { record, ServiceError } from "./http.ts";
import { OpenRouter } from "./llm.ts";
import { defaults } from "./settings.ts";
import { Store } from "./store.ts";
import { Telegram } from "./telegram.ts";
import { toolResult } from "./tools.ts";

function env(name: string) {
  const value = process.env[name];
  if (!value) throw new Error("Missing service configuration");
  return value;
}

async function check(label: string, run: () => Promise<boolean>) {
  try {
    if (await run()) {
      console.info(`PASS ${label}`);
      return;
    }
    console.error(`FAIL ${label}: unexpected result`);
  } catch (error) {
    const detail =
      error instanceof ServiceError ? `HTTP ${error.status}` : "request failed";
    console.error(`FAIL ${label}: ${detail}`);
  }
  process.exitCode = 1;
}

async function main() {
  const telegram = new Telegram(env("TELEGRAM_BOT_TOKEN"));
  const searchOrigin = env("SEARXNG_URL");
  const store = new Store(process.env.PGHOST ? undefined : env("DATABASE_URL"));
  const stored = await store.settings().finally(() => store.close());
  console.info("PASS PostgreSQL settings read");
  const settings = {
    ...defaults,
    decisionModel: stored.decisionModel,
    conversationModel: stored.conversationModel,
    participation:
      "Respond when explicitly addressed. Stay silent on unrelated chatter.",
  };
  const bot = { id: 12345, name: "Example Bot", username: "example_bot" };
  const message = {
    kind: "message",
    author: { id: 23456, name: "Example" },
  };
  let calculatorResultSent = false;
  const router = new OpenRouter(
    env("OPENROUTER_API_KEY"),
    searchOrigin,
    async (url, init) => {
      const { messages } = record(JSON.parse(String(init?.body)));
      calculatorResultSent ||=
        Array.isArray(messages) &&
        messages.some((value: unknown) => {
          const { role, content } = record(value);
          return role === "tool" && content === "493";
        });
      return fetch(url, init);
    },
  );
  const query = "PostgreSQL documentation";
  await Promise.all([
    check("Telegram bot identity", async () => {
      const identity = await telegram.identify(AbortSignal.timeout(10000));
      return identity.id > 0;
    }),
    check("Decision model returns RESPOND when addressed", () =>
      router.decide(
        settings,
        bot,
        JSON.stringify({
          ...message,
          text: "@example_bot can you help me?",
          directlyAddressed: true,
        }),
      ),
    ),
    check(
      "Decision model returns SILENT for unrelated chatter",
      async () =>
        !(await router.decide(
          settings,
          bot,
          JSON.stringify({
            ...message,
            text: "Thanks for bringing the snacks, Sam!",
            directlyAddressed: false,
          }),
        )),
    ),
    check(
      "Conversation model completes the calculator round trip",
      async () => {
        const reply = await router.generate(
          settings,
          bot,
          JSON.stringify([
            {
              ...message,
              text: "@example_bot use the calculator to compute 17 * 29.",
            },
          ]),
        );
        return calculatorResultSent && /\b493\b/.test(reply);
      },
    ),
    check("SearXNG returns public search results", async () => {
      const response: unknown = JSON.parse(
        await toolResult(
          "web_search",
          JSON.stringify({ query }),
          fetch,
          undefined,
          {
            endpoint: new URL("/search", searchOrigin),
            query,
          },
        ),
      );
      return Array.isArray(response) && response.length > 0;
    }),
  ]);
}

main().catch(() => {
  console.error(
    "FAIL live smoke setup: check service configuration and PostgreSQL",
  );
  process.exitCode = 1;
});
