import assert from "node:assert/strict";
import { test } from "node:test";
import { adminServer } from "../src/admin.ts";
import { defaults } from "../src/settings.ts";
import { database } from "./database.ts";

test("admin validates global settings, escapes HTML and rejects off-origin writes", async (t) => {
  const store = await (await database(t))();
  const server = adminServer(store);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;
  const values = new URLSearchParams(
    Object.entries({ ...defaults, name: "<script>synthetic</script>" }).map(
      ([key, value]) => [key, String(value)],
    ),
  );
  const write = (source: string) =>
    fetch(origin, {
      method: "POST",
      headers: { Origin: source },
      body: values,
      redirect: "manual",
    });

  assert.equal((await fetch(`${origin}/health`)).status, 200);
  assert.equal((await write("https://external.example")).status, 403);
  assert.equal((await store.settings()).name, defaults.name);
  assert.equal((await write(origin)).status, 303);
  assert.equal((await store.settings()).name, "<script>synthetic</script>");
  const page = await fetch(origin);
  const html = await page.text();
  assert.match(html, /&lt;script&gt;synthetic&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<script>/);
  assert.match(
    page.headers.get("content-security-policy") ?? "",
    /frame-ancestors 'none'/,
  );
  values.set("contextMessages", "0");
  assert.equal((await write(origin)).status, 400);
  assert.equal(
    (await store.settings()).contextMessages,
    defaults.contextMessages,
  );
});
