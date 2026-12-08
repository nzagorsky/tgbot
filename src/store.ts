import { Pool, type PoolConfig } from "pg";
import { id, record } from "./http.ts";
import { defaults, type Settings } from "./settings.ts";
import { type Identity, type Observation, observe } from "./telegram.ts";

export interface Pending extends Observation {
  sequence: string;
}

interface Reply {
  id: number;
  date: number;
  author: Identity;
  text: string;
}

export interface History {
  author: string | null;
  userId: number | null;
  text: string;
  date: number;
  replyTo: number | null;
  messageId: number;
  edited: boolean;
  outgoing: boolean;
}

export class Store {
  private readonly db: Pool;
  private closing?: Promise<void>;

  constructor(connectionString: string | undefined, options: PoolConfig = {}) {
    this.db = new Pool({
      connectionString,
      connectionTimeoutMillis: 5000,
      statement_timeout: 5000,
      ...options,
    });
    this.db.on("error", () => console.error("Idle PostgreSQL connection lost"));
  }

  async initialize() {
    await this.db.query(`
      CREATE TABLE IF NOT EXISTS settings (singleton BOOLEAN PRIMARY KEY CHECK (singleton), body JSONB NOT NULL);
      CREATE TABLE IF NOT EXISTS messages (
        sequence BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, chat BIGINT NOT NULL, topic BIGINT NOT NULL,
        update_id BIGINT UNIQUE, anchor BIGINT, pending BOOLEAN NOT NULL, observation JSONB NOT NULL
      );
      CREATE INDEX IF NOT EXISTS history ON messages(chat, topic, coalesce(anchor, sequence) DESC, sequence DESC);
      CREATE INDEX IF NOT EXISTS pending ON messages(chat, sequence) WHERE pending;
      CREATE TABLE IF NOT EXISTS spontaneous (chat BIGINT PRIMARY KEY, time BIGINT NOT NULL);
    `);
  }

  close() {
    this.closing ??= this.db.end();
    return this.closing;
  }

  async settings(): Promise<Settings> {
    const { rows } = await this.db.query<{ body: Settings }>(
      "SELECT body FROM settings",
    );
    return { ...defaults, ...rows[0]?.body };
  }

  async saveSettings(settings: Settings) {
    await this.db.query(
      `
      INSERT INTO settings VALUES (true, $1)
      ON CONFLICT (singleton) DO UPDATE SET body = excluded.body
    `,
      [settings],
    );
  }

  async ingest(update: unknown) {
    const updateId = record(update).update_id;
    const message = observe(update);
    if (!id(updateId) || !message) return;
    const pending =
      Boolean(message.text?.trim()) &&
      !message.fromBot &&
      !message.edited &&
      ["private", "group", "supergroup"].includes(message.kind);
    const { rowCount } = await this.db.query(
      `
      INSERT INTO messages (chat, topic, update_id, pending, observation) VALUES ($1, $2, $3, $4, $5)
      ON CONFLICT (update_id) DO NOTHING
    `,
      [message.chat, message.topic, updateId, pending, message],
    );
    if (rowCount && pending) return message.chat;
  }

  async pendingChats(): Promise<number[]> {
    const { rows } = await this.db.query<{ chat: string }>(
      "SELECT DISTINCT chat FROM messages WHERE pending ORDER BY chat",
    );
    return rows.map((row) => Number(row.chat));
  }

  async next(chat: number): Promise<Pending | undefined> {
    const {
      rows: [row],
    } = await this.db.query<{ sequence: string; observation: Observation }>(
      "SELECT sequence, observation FROM messages WHERE pending AND chat = $1 ORDER BY sequence LIMIT 1",
      [chat],
    );
    if (row) return { ...row.observation, sequence: row.sequence };
  }

  async finish(item: Pending, replies: Reply[] = [], spontaneousAt?: number) {
    const complete =
      "UPDATE messages SET pending = false WHERE sequence = $1 AND pending";
    if (!replies.length) {
      await this.db.query(complete, [item.sequence]);
      return;
    }
    const client = await this.db.connect();
    let broken = false;
    try {
      await client.query("BEGIN");
      const result = await client.query(complete, [item.sequence]);
      if (result.rowCount) {
        for (const reply of replies) {
          const message: Observation = {
            chat: item.chat,
            kind: item.kind,
            topic: item.topic,
            id: reply.id,
            date: reply.date,
            author: reply.author,
            senderChat: null,
            text: reply.text,
            replyTo: item.author?.id ?? null,
            replyMessage: item.id,
            mentions: [],
            fromBot: true,
            edited: false,
          };
          await client.query(
            "INSERT INTO messages (chat, topic, anchor, pending, observation) VALUES ($1, $2, $3, false, $4)",
            [item.chat, item.topic, item.sequence, message],
          );
        }
        if (spontaneousAt !== undefined) {
          await client.query(
            "INSERT INTO spontaneous VALUES ($1, $2) ON CONFLICT (chat) DO UPDATE SET time = excluded.time",
            [item.chat, spontaneousAt],
          );
        }
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {
        broken = true;
      });
      throw error;
    } finally {
      client.release(broken);
    }
  }

  async lastSpontaneous(chat: number) {
    const {
      rows: [row],
    } = await this.db.query<{ time: string }>(
      "SELECT time FROM spontaneous WHERE chat = $1",
      [chat],
    );
    return row ? Number(row.time) : -Infinity;
  }

  async history(
    chat: number,
    through: string | null,
    limit: number,
    topic = 0,
  ): Promise<History[]> {
    const { rows } = await this.db.query<History>(
      `
      SELECT coalesce(observation #>> '{author,name}', observation #>> '{senderChat,name}') AS author, (observation #> '{author,id}')::float8 AS "userId",
             observation ->> 'text' AS text, (observation -> 'date')::float8 AS date,
             (observation ->> 'replyMessage')::float8 AS "replyTo", (observation -> 'id')::float8 AS "messageId",
             (observation -> 'edited')::boolean AS edited, anchor IS NOT NULL AS outgoing
      FROM messages
      WHERE chat = $1 AND topic = $2 AND coalesce(anchor, sequence) <= coalesce($3, 9223372036854775807)
        AND observation ->> 'text' IS NOT NULL
      ORDER BY coalesce(anchor, sequence) DESC, sequence DESC LIMIT $4
    `,
      [chat, topic, through, limit],
    );
    return rows.reverse();
  }
}
