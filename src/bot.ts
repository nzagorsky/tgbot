import { ServiceError } from "./http.ts";
import type { Settings } from "./settings.ts";
import type { History, Pending, Store } from "./store.ts";
import { cleanText, type Identity, type Observation } from "./telegram.ts";

interface Models {
  decide(
    settings: Settings,
    bot: Identity,
    message: string,
    signal: AbortSignal,
  ): Promise<boolean>;
  generate(
    settings: Settings,
    bot: Identity,
    context: string,
    signal: AbortSignal,
  ): Promise<string>;
}

interface Messenger {
  typing(message: Observation, signal: AbortSignal): Promise<void>;
  send(
    message: Observation,
    text: string,
    signal: AbortSignal,
  ): Promise<{ id: number; date: number }>;
}

function addressed(
  item: Observation,
  settings: Settings,
  bot: Identity,
): boolean {
  if (
    item.kind === "private" ||
    item.replyTo === bot.id ||
    item.mentions.includes(String(bot.id)) ||
    (bot.username && item.mentions.includes(`@${bot.username.toLowerCase()}`))
  )
    return true;
  const directNames = [settings.name, bot.username && `@${bot.username}`]
    .filter(Boolean)
    .map((name) => String(name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const matcher = new RegExp(
    `(?<![\\p{L}\\p{N}_@])(?:${directNames.join("|")})(?![\\p{L}\\p{N}_])`,
    "iu",
  );
  return matcher.test(item.text ?? "");
}

function conversationContext(history: History[], budget: number): string {
  const entries: string[] = [];
  let remaining = budget - 2;
  for (const item of history.toReversed()) {
    let entry = JSON.stringify(item);
    if (!entries.length && entry.length > remaining) {
      const metadata = {
        ...item,
        author: item.author?.slice(0, 60) ?? null,
        text: "",
      };
      // Every UTF-16 code unit takes at most six characters after JSON escaping.
      metadata.text = item.text.slice(
        0,
        Math.max(
          0,
          Math.floor((remaining - JSON.stringify(metadata).length) / 6),
        ),
      );
      entry = JSON.stringify(metadata);
    }
    if (entry.length > remaining) break;
    entries.push(entry);
    remaining -= entry.length + 1;
  }
  return `[${entries.reverse().join(",")}]`;
}

export class Companion {
  private readonly workers = new Map<
    number,
    { dirty: boolean; done: Promise<void> }
  >();
  private readonly telegramBackoff = new Map<number, number>();

  constructor(
    private readonly store: Store,
    private readonly bot: Identity,
    private readonly models: Models,
    private readonly messenger: Messenger,
    private readonly signal: AbortSignal = new AbortController().signal,
    private readonly report: (event: string) => void = () => {},
    private readonly fatal: () => void = () => {},
  ) {}

  async receive(update: unknown) {
    const chat = await this.store.ingest(update);
    if (chat !== undefined) this.schedule(chat);
  }

  async restore() {
    for (const chat of await this.store.pendingChats()) this.schedule(chat);
  }

  private schedule(chat: number) {
    if (this.signal.aborted) return;
    const running = this.workers.get(chat);
    if (running) {
      running.dirty = true;
      return;
    }
    const worker = { dirty: true, done: Promise.resolve() };
    worker.done = this.run(chat, worker).catch(() => {
      this.report("Conversation storage unavailable");
      this.fatal();
    });
    this.workers.set(chat, worker);
  }

  private async run(chat: number, worker: { dirty: boolean }) {
    try {
      while (!this.signal.aborted) {
        worker.dirty = false;
        const item = await this.store.next(chat);
        if (this.signal.aborted) return;
        if (item) await this.handle(item);
        else if (!worker.dirty) return;
      }
    } finally {
      this.workers.delete(chat);
    }
  }

  async drain() {
    await Promise.all([...this.workers.values()].map(({ done }) => done));
  }

  private async handle(item: Pending) {
    if (
      item.author?.id === this.bot.id ||
      /^\s*\/[a-z0-9_]+(?:@\w+)?(?=\s|$)/i.test(item.text ?? "")
    ) {
      await this.store.finish(item);
      return;
    }
    const settings = await this.store.settings();
    const direct = addressed(item, settings, this.bot);
    const {
      kind,
      text,
      author,
      senderChat,
      date,
      id,
      replyTo,
      replyMessage,
      mentions,
    } = item;
    const accepted = await this.models
      .decide(
        settings,
        this.bot,
        JSON.stringify({
          kind,
          text,
          author,
          senderChat,
          date,
          id,
          replyTo,
          replyMessage,
          mentions,
          directlyAddressed: direct,
        }),
        this.signal,
      )
      .catch(() => {
        if (!this.signal.aborted)
          this.report("Participation model unavailable");
        return false;
      });
    if (this.signal.aborted) return;
    const spontaneous =
      !direct &&
      accepted &&
      Date.now() - (await this.store.lastSpontaneous(item.chat)) >=
        settings.cooldownSeconds * 1000;
    if (
      (!direct && !spontaneous) ||
      (this.telegramBackoff.get(item.chat) ?? 0) > Date.now()
    ) {
      await this.store.finish(item);
      return;
    }
    this.telegramBackoff.delete(item.chat);

    const history = await this.store.history(
      item.chat,
      item.sequence,
      settings.contextMessages,
      item.topic,
    );
    const context = conversationContext(history, settings.contextCharacters);
    const typing = new AbortController();
    const typingSignal = AbortSignal.any([typing.signal, this.signal]);
    let typingPending = false;
    const type = () => {
      if (typingPending || typingSignal.aborted) return;
      typingPending = true;
      void this.messenger
        .typing(item, typingSignal)
        .catch(() => {})
        .finally(() => {
          typingPending = false;
        });
    };
    type();
    const timer = setInterval(type, 4000);
    let parts: string[] | null = null;
    try {
      const generated = cleanText(
        await this.models.generate(settings, this.bot, context, this.signal),
      ).trim();
      if (!generated || generated.length > 16384)
        throw new Error("Invalid reply length");
      parts = generated.match(/[\s\S]{1,4096}/gu);
    } catch {
      if (!this.signal.aborted) this.report("Conversation model unavailable");
    } finally {
      clearInterval(timer);
      typing.abort();
    }
    if (this.signal.aborted) return;
    const replies = [];
    if (parts) {
      // Let sends already in progress finish so confirmed chunks can be committed.
      const delivery = AbortSignal.timeout(10000);
      try {
        for (const text of parts) {
          delivery.throwIfAborted();
          const sent = await this.messenger.send(item, text, delivery);
          replies.push({ ...sent, text, author: this.bot });
        }
      } catch (error) {
        if (error instanceof ServiceError && error.status === 429) {
          this.telegramBackoff.set(
            item.chat,
            Date.now() + Math.min(3600000, error.retryMs || 30000),
          );
        }
        this.report("Telegram reply could not be confirmed");
      }
    }
    await this.store.finish(
      item,
      replies,
      spontaneous && replies.length ? Date.now() : undefined,
    );
  }
}
