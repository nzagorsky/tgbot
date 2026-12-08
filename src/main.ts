import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { adminServer } from "./admin.ts";
import { Companion } from "./bot.ts";
import { ServiceError } from "./http.ts";
import { OpenRouter } from "./llm.ts";
import { Store } from "./store.ts";
import { poll, Telegram } from "./telegram.ts";

function env(name: string) {
  const value = process.env[name];
  if (!value) {
    console.error(`Required environment variable missing: ${name}`);
    throw new Error("Configuration incomplete");
  }
  return value;
}

async function main() {
  const enabled = process.env.POLLING_ENABLED ?? "true";
  if (enabled !== "true" && enabled !== "false")
    throw new Error("Invalid polling setting");
  const telegram =
    enabled === "true" ? new Telegram(env("TELEGRAM_BOT_TOKEN")) : undefined;
  const router = telegram
    ? new OpenRouter(env("OPENROUTER_API_KEY"), env("SEARXNG_URL"))
    : undefined;
  const port = Number(process.env.ADMIN_PORT ?? 8080);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error("Invalid admin port");

  const stop = new AbortController();
  const { signal } = stop;
  process.once("SIGTERM", () => stop.abort());
  process.once("SIGINT", () => stop.abort());
  const db = new Store(process.env.PGHOST ? undefined : env("DATABASE_URL"));
  const server = adminServer(db);
  let work: Companion | undefined;
  try {
    await db.initialize();
    const ready = once(server, "listening");
    server.listen(port, process.env.ADMIN_HOST ?? "127.0.0.1");
    await ready;
    console.info("Companion admin server ready");

    if (!telegram || !router) {
      if (!signal.aborted) await once(signal, "abort");
      return;
    }
    let bot: Awaited<ReturnType<Telegram["identify"]>> | undefined;
    while (!signal.aborted && !bot) {
      try {
        bot = await telegram.identify(signal);
      } catch (error) {
        if (signal.aborted) return;
        console.error("Telegram identity unavailable; retrying");
        const retry = error instanceof ServiceError ? error.retryMs : 0;
        await delay(Math.min(3600000, Math.max(retry, 15000)), undefined, {
          signal,
        }).catch(() => {});
      }
    }
    if (!bot || signal.aborted) return;
    work = new Companion(
      db,
      bot,
      router,
      telegram,
      signal,
      console.error,
      () => {
        process.exitCode = 1;
        stop.abort();
      },
    );
    await work.restore();
    const companion = work;
    await poll(
      telegram,
      (update) => companion.receive(update),
      signal,
      (event) => console.info(event),
    );
  } finally {
    stop.abort();
    const closed = new Promise<void>((resolve) =>
      server.close(() => resolve()),
    );
    server.closeAllConnections();
    await Promise.all([closed, work?.drain()]);
    await db.close();
  }
}

main().catch(() => {
  console.error("Companion stopped due to a startup or storage error");
  process.exitCode = 1;
});
