# Telegram AI Companion

A self-hosted Node.js 24 bot for private and group chats. It long-polls Telegram, records observed messages in PostgreSQL, and considers when to join in. Replies use a separate OpenRouter model and arrive as complete text.

## Local development and operation with Podman

Compose runs both the companion and PostgreSQL locally. Production runs the companion on Kubernetes with a persistent PostgreSQL service.

1. On macOS, start a Podman machine in Podman Desktop. Put `podman` and `podman-compose` 1.6 or later on your `PATH`, then run `podman info` to check the connection. For the official macOS installer, the Podman CLI is in `/opt/podman/bin`.
2. Create a bot with [@BotFather](https://t.me/BotFather). For group history, disable privacy mode via `/setprivacy` and remove and re-add the bot to existing groups. Telegram controls what the bot can receive and can expire undelivered updates. Clear any previous webhook with Telegram's `deleteWebhook`, keeping pending updates. See [Telegram bot features](https://core.telegram.org/bots/features#privacy-mode) and the [Bot API](https://core.telegram.org/bots/api#getupdates).
3. Supply these values through your secret manager or an ignored local `.env` with owner-only permissions.

   | Variable | Value |
   | --- | --- |
   | `TELEGRAM_BOT_TOKEN` | BotFather token |
   | `OPENROUTER_API_KEY` | OpenRouter API key |
   | `POSTGRES_PASSWORD` | Password for the bundled PostgreSQL user |
   | `SEARXNG_URL` | HTTPS origin of your SearXNG service |
   | `ADMIN_PORT` | Optional host port, defaults to 8080 |

4. Run `make run` to build and start the stack in the background and wait for both services to be healthy. Open [localhost:8080](http://localhost:8080/) to configure both model IDs, identity, prompts, cooldown, and context. Changes apply to subsequent turns. Use a conversation model and provider that support native function calling. The Compose port is published on host loopback. Keep the Podman network private and use SSH port forwarding for remote administration.

## Search, context and retention

- The SearXNG instance must be reachable from the bot at `SEARXNG_URL` with trusted HTTPS and JSON enabled in `settings.yml` under `search.formats` (include `json`). Ask a question naturally, such as “What changed in the latest PostgreSQL release?” The bot ignores slash commands. The conversation model can search for current public information when it helps answer a message. The participation model screens proposed queries, and it can miss sensitive details. SearXNG and its upstream engines may receive approved queries. The calculator and timezone tools run locally. See the [SearXNG Search API](https://docs.searxng.org/dev/search_api.html).
- PostgreSQL keeps observed text, captions, message metadata, edits, participant identities, and confirmed bot replies indefinitely. Media files are outside the text-only scope. Keep backups and access private. Context is scoped to the chat and forum topic and capped by a message count and a serialized character budget. When choosing a model, leave room for the system prompt, tool traffic and output in its context window.
- OpenRouter and the routed providers receive Telegram names, IDs, text, and administrator-authored prompts as needed for classification and generation. Keep credentials and private records out of the editable prompts and public search queries. Inform participants and confirm that provider processing, retention, and regional policies meet your requirements. See [OpenRouter data collection](https://openrouter.ai/docs/guides/privacy/data-collection).
- A Telegram send and its PostgreSQL commit are separate operations. An abrupt stop or ambiguous network failure around a send can leave an unrecorded reply or cause a duplicate after restart. Telegram delivery limits and provider availability can also affect replies.

## Development and verification

Run the checks with Podman Compose against disposable PostgreSQL and synthetic HTTP fixtures.

```sh
make test
```

The check service runs format verification, lint, strict type checking, build, and tests. For an admin-only local instance, set `POLLING_ENABLED=false` before starting Compose. PostgreSQL still runs and settings still persist, with Telegram and OpenRouter disabled.

After changing models, run the live smoke test from a deployed Compose stack with service credentials configured.

```sh
make smoke
```

The script reads the configured model IDs from PostgreSQL, checks Telegram bot identity, sends synthetic decision and calculator prompts to OpenRouter, and makes a public test query to SearXNG. It exits nonzero on any failed check and does not send Telegram messages or modify stored settings.

Run the model eval against the current decision and conversation models.

```sh
make eval
```

The eval runs in a temporary companion container and reads both model IDs from the running Compose database. It sends synthetic inputs to OpenRouter and uses fixed search results. It checks that the bot searches for timely facts and follow-ups, keeps private details out of queries, and skips search during casual conversation. A failed case exits nonzero. Live model responses can vary between runs. Use `make test` for checks that don't depend on OpenRouter.

## Production on Kubernetes

Use an in-cluster or managed PostgreSQL 17 service with a dedicated database per bot token and a non-superuser role that can create tables. Use TLS for remote connections. Provision a Kubernetes Secret with the keys `DATABASE_URL`, `TELEGRAM_BOT_TOKEN`, `OPENROUTER_API_KEY`, and `SEARXNG_URL`. Build and publish the application image to a registry your cluster can pull from.

```sh
helm lint helm/companion
helm template companion helm/companion
helm upgrade --install companion helm/companion \
  --set-string image=REGISTRY/telegram-companion:0.1.0 \
  --set-string existingSecret=telegram-companion
kubectl port-forward deployment/companion 8080:8080
```

The chart runs one replica with a recreate strategy. Use separate bot tokens for local and production, or stop local polling before starting Kubernetes with the same token. The admin listener is local to the pod and is reached through port forwarding. Conversation history and settings live in PostgreSQL across application restarts.
