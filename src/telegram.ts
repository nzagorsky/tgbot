import { setTimeout as delay } from "node:timers/promises";
import { id, jsonRequest, record, ServiceError } from "./http.ts";

export interface Identity {
  id: number;
  name: string;
  username?: string;
}

export interface Observation {
  chat: number;
  topic: number;
  kind: string;
  id: number;
  date: number;
  text: string | null;
  author: Identity | null;
  senderChat: Identity | null;
  replyTo: number | null;
  replyMessage: number | null;
  mentions: string[];
  fromBot: boolean;
  edited: boolean;
}

export function cleanText(value: string): string {
  return value.toWellFormed().replaceAll(String.fromCharCode(0), "");
}

export function observe(update: unknown): Observation | undefined {
  const data = record(update);
  const fields = [
    "message",
    "edited_message",
    "channel_post",
    "edited_channel_post",
  ] as const;
  const field = fields.find((key) => data[key] !== undefined);
  if (!field) return;
  const message = record(data[field]);
  const chat = record(message.chat);
  if (
    !id(chat.id) ||
    !id(message.message_id) ||
    !id(message.date) ||
    typeof chat.type !== "string"
  )
    return;
  const from = record(message.from);
  const sender = record(message.sender_chat);
  const reply = record(message.reply_to_message);
  const replyUser = record(reply.from).id;
  const text =
    typeof message.text === "string"
      ? message.text
      : typeof message.caption === "string"
        ? message.caption
        : null;
  const entities =
    message.text !== undefined ? message.entities : message.caption_entities;
  const mentions = [];
  for (const entity of Array.isArray(entities) ? entities : []) {
    const { type, offset, length, user } = record(entity);
    if (type === "text_mention" && id(record(user).id))
      mentions.push(String(record(user).id));
    if (
      type === "mention" &&
      text &&
      id(offset) &&
      id(length) &&
      offset >= 0 &&
      length > 0
    ) {
      const handle = text.slice(offset, offset + length).match(/@[\w]+$/u)?.[0];
      if (handle) mentions.push(handle.toLowerCase());
    }
  }
  return {
    chat: chat.id,
    topic:
      message.is_topic_message === true && id(message.message_thread_id)
        ? message.message_thread_id
        : 0,
    kind: chat.type,
    id: message.message_id,
    date: message.date,
    text: text === null ? null : cleanText(text),
    author: id(from.id) && !id(sender.id) ? identity(from) : null,
    senderChat: id(sender.id)
      ? {
          id: sender.id,
          name: cleanText(String(sender.title ?? "Anonymous sender")),
        }
      : null,
    replyTo: id(replyUser) ? replyUser : null,
    replyMessage: id(reply.message_id) ? reply.message_id : null,
    mentions,
    fromBot:
      (from.is_bot === true && !id(sender.id)) ||
      message.is_automatic_forward === true,
    edited: field.startsWith("edited_"),
  };
}

function identity(value: Record<string, unknown>): Identity {
  if (!id(value.id)) throw new Error("Invalid Telegram identity");
  const name = [value.first_name, value.last_name]
    .filter((part) => typeof part === "string")
    .join(" ");
  const username =
    typeof value.username === "string" ? value.username : undefined;
  return {
    id: value.id,
    name: cleanText(name || username || "Unknown participant"),
    username: username && cleanText(username),
  };
}

export class Telegram {
  constructor(
    private readonly token: string,
    private readonly fetcher: typeof fetch = fetch,
  ) {
    if (!/^[\w:-]+$/.test(token)) throw new Error("Invalid Telegram token");
  }

  private async request(
    method: string,
    body: object,
    timeout: number,
    signal?: AbortSignal,
  ) {
    const url = `https://api.telegram.org/bot${this.token}/${method}`;
    const response = record(
      await jsonRequest(
        this.fetcher,
        url,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
        timeout,
        signal,
        method === "getUpdates" ? 32 * 1024 * 1024 : undefined,
      ),
    );
    if (response.ok !== true) {
      const retry = record(response.parameters).retry_after;
      throw new ServiceError(
        id(response.error_code) ? response.error_code : 502,
        id(retry) && retry > 0 ? retry * 1000 : 0,
      );
    }
    return response.result;
  }

  async identify(signal: AbortSignal) {
    return identity(record(await this.request("getMe", {}, 10000, signal)));
  }

  async updates(offset: number | undefined, signal: AbortSignal) {
    const result = await this.request(
      "getUpdates",
      {
        offset,
        timeout: 25,
        allowed_updates: [
          "message",
          "edited_message",
          "channel_post",
          "edited_channel_post",
        ],
      },
      35000,
      signal,
    );
    if (
      !Array.isArray(result) ||
      !result.every((item) => id(record(item).update_id))
    ) {
      throw new Error("Invalid Telegram updates");
    }
    return (result as (Record<string, unknown> & { update_id: number })[]).sort(
      (left, right) => left.update_id - right.update_id,
    );
  }

  async typing(item: Observation, signal: AbortSignal) {
    await this.request(
      "sendChatAction",
      {
        chat_id: item.chat,
        message_thread_id: item.topic || undefined,
        action: "typing",
      },
      4000,
      signal,
    );
  }

  async send(item: Observation, text: string, signal: AbortSignal) {
    const sent = record(
      await this.request(
        "sendMessage",
        {
          chat_id: item.chat,
          message_thread_id: item.topic || undefined,
          text,
          link_preview_options: { is_disabled: true },
          reply_parameters: {
            message_id: item.id,
            allow_sending_without_reply: true,
          },
        },
        10000,
        signal,
      ),
    );
    if (!id(sent.message_id) || !id(sent.date))
      throw new Error("Invalid Telegram message");
    return { id: sent.message_id, date: sent.date };
  }
}

export async function poll(
  telegram: Telegram,
  receive: (update: unknown) => Promise<void>,
  signal: AbortSignal,
  report: (event: string) => void = () => {},
) {
  let offset: number | undefined;
  let backoff = 1000;
  let ready = false;
  while (!signal.aborted) {
    let updates: Awaited<ReturnType<Telegram["updates"]>>;
    try {
      updates = await telegram.updates(offset, signal);
    } catch (error) {
      if (signal.aborted) return;
      report("Telegram polling unavailable; retrying");
      offset = undefined;
      const retry =
        error instanceof ServiceError && error.status === 429
          ? error.retryMs || 30000
          : 0;
      await delay(Math.min(3600000, Math.max(retry, backoff)), undefined, {
        signal,
      }).catch(() => {});
      backoff = Math.min(60000, backoff * 2);
      continue;
    }
    backoff = 1000;
    if (!ready) {
      report("Telegram long polling ready");
      ready = true;
    }
    // An empty poll has acknowledged the previous offset. New IDs can restart lower after inactivity.
    if (!updates.length) offset = undefined;
    for (const update of updates) {
      await receive(update);
      offset = update.update_id + 1;
    }
  }
}
