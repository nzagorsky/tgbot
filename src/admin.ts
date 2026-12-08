import { createServer, type ServerResponse } from "node:http";
import { parseSettings, type Settings } from "./settings.ts";
import type { Store } from "./store.ts";

const fields = [
  ["decisionModel", "Decision model", { max: 150 }],
  ["conversationModel", "Conversation model", { max: 150 }],
  ["name", "Bot name", { max: 80 }],
  ["personality", "Personality", { max: 2000 }],
  ["systemPrompt", "System prompt", { max: 4000 }],
  ["participation", "Participation instructions", { max: 2000 }],
  ["cooldownSeconds", "Spontaneous cooldown (seconds)", { min: 0, max: 86400 }],
  ["contextMessages", "Context limit (messages)", { min: 1, max: 200 }],
  [
    "contextCharacters",
    "Context limit (characters)",
    { min: 512, max: 100000 },
  ],
] as const satisfies ReadonlyArray<
  readonly [keyof Settings, string, { min?: number; max: number }]
>;

function escapeHtml(value: string | number) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function form(settings: Settings, status: string) {
  const inputs = fields
    .map(([key, label, limits]) => {
      const value = escapeHtml(settings[key]);
      let input: string;
      if ("min" in limits) {
        input = `<input name="${key}" type="number" min="${limits.min}" max="${limits.max}" value="${value}" required>`;
      } else if (limits.max > 150) {
        input = `<textarea name="${key}" rows="3" maxlength="${limits.max}" required>${value}</textarea>`;
      } else {
        input = `<input name="${key}" maxlength="${limits.max}" value="${value}" required>`;
      }
      return `<label>${label}${input}</label>`;
    })
    .join("");
  return `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Companion settings</title>
<style>
:root { color-scheme: light dark; font: 16px system-ui; }
body { max-width: 40rem; margin: 2rem auto; padding: 0 1rem 2rem; }
form, label { display: grid; gap: .4rem; }
form { gap: 1rem; }
input, textarea, button { box-sizing: border-box; font: inherit; padding: .55rem; }
textarea { resize: vertical; }
button { justify-self: start; }
</style>
<main>
<h1>Companion settings</h1>
${status ? `<p role="status">${status}</p>` : ""}
<form method="post" action="/">${inputs}<button>Save settings</button></form>
</main>
</html>`;
}

function page(
  res: ServerResponse,
  statusCode: number,
  settings: Settings,
  status = "",
) {
  res.writeHead(statusCode, { "Content-Type": "text/html; charset=utf-8" });
  res.end(form(settings, status));
}

export function adminServer(store: Store) {
  return createServer(
    {
      requestTimeout: 5000,
      headersTimeout: 5000,
      connectionsCheckingInterval: 1000,
    },
    async (req, res) => {
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader(
        "Content-Security-Policy",
        "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      );
      try {
        if (req.url === "/health" && req.method === "GET") {
          await store.settings();
          res.writeHead(200).end();
          return;
        }
        const host = req.headers.host ?? "";
        if (!/^(localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i.test(host)) {
          res.writeHead(403).end();
          return;
        }
        if (req.url !== "/" && req.url !== "/?saved=1") {
          res.writeHead(404).end();
          return;
        }
        if (req.method === "GET") {
          page(
            res,
            200,
            await store.settings(),
            req.url.endsWith("?saved=1") ? "Settings saved." : "",
          );
          return;
        }
        if (req.method !== "POST" || req.url !== "/") {
          res.writeHead(405, { Allow: "GET, POST" }).end();
          return;
        }
        if (req.headers.origin !== `http://${host}`) {
          res.writeHead(403).end();
          return;
        }
        if (
          req.headers["content-type"]?.split(";")[0] !==
          "application/x-www-form-urlencoded"
        ) {
          res.writeHead(415).end();
          return;
        }
        const chunks: Buffer[] = [];
        let bytes = 0;
        for await (const chunk of req) {
          bytes += chunk.length;
          if (bytes > 128 * 1024) {
            res.writeHead(413, { Connection: "close" }).end();
            return;
          }
          chunks.push(chunk);
        }
        let settings: Settings;
        try {
          const fields = new URLSearchParams(
            Buffer.concat(chunks).toString("utf8"),
          );
          settings = parseSettings(Object.fromEntries(fields));
        } catch {
          page(
            res,
            400,
            await store.settings(),
            "Check model IDs, required fields and numeric limits.",
          );
          return;
        }
        await store.saveSettings(settings);
        res.writeHead(303, { Location: "/?saved=1" }).end();
      } catch {
        if (!res.headersSent) res.writeHead(503);
        res.end();
      }
    },
  );
}
