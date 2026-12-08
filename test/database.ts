import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import { Pool } from "pg";
import { Store } from "../src/store.ts";

export async function database(t: TestContext) {
  const url = process.env.TEST_DATABASE_URL;
  if (!url || new URL(url).pathname !== "/companion_test") {
    throw new Error(
      "Use the disposable companion_test database from compose.test.yaml",
    );
  }
  const schema = `test_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString: url });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const stores: Store[] = [];
  t.after(async () => {
    for (const store of stores) await store.close();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });
  return async () => {
    const store = new Store(url, { options: `-c search_path=${schema}` });
    stores.push(store);
    await store.initialize();
    return store;
  };
}
