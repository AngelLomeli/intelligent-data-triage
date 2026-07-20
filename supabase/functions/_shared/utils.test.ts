import { assertEquals, assertRejects } from "@std/assert";
import { DB_TIMEOUT_ERROR, withTimeout } from "./utils.ts";

// PostgREST query builders are bare thenables whose then() starts a fresh
// HTTP request on every subscription, so a wrapper that subscribes twice
// silently doubles the underlying I/O. These tests pin withTimeout's
// subscribe-exactly-once contract with counting thenables.

Deno.test("withTimeout - Subscribes To Input Exactly Once", async (): Promise<void> => {
  let subscriptions = 0;
  const thenable: PromiseLike<string> = {
    then(onfulfilled, onrejected) {
      subscriptions++;
      return Promise.resolve("row").then(onfulfilled, onrejected);
    },
  };

  const result = await withTimeout(thenable, 1_000);

  assertEquals(result, "row");
  assertEquals(subscriptions, 1);
});

Deno.test("withTimeout - Times Out Without Resubscribing", async (): Promise<void> => {
  let subscriptions = 0;
  const thenable: PromiseLike<string> = {
    then() {
      subscriptions++;
      return new Promise<never>(() => {}); // Never settles
    },
  };

  await assertRejects(
    () => withTimeout(thenable, 5),
    Error,
    DB_TIMEOUT_ERROR,
  );
  assertEquals(subscriptions, 1);
});
