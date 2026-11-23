import { Hono } from "hono";
import { session } from "remix-hono/session";
import { describe, expect, it, vi } from "vitest";

// why: `./middleware` imports the auth service, which imports the database
// client, and the client connects as soon as it is constructed. The placeholder
// DATABASE_URL from test/setup-test-env.ts makes that connection fail as an
// unhandled rejection, so point it at the live test database. No query runs in
// these tests: a request with no session is turned away before any lookup.
vi.hoisted(() => {
  const url =
    process.env.TEST_DATABASE_URL ??
    "postgres://postgres@127.0.0.1:54329/shelf_test";
  process.env.DATABASE_URL = url;
  process.env.DIRECT_URL = url;
});

// eslint-disable-next-line import/first
import { protect } from "./middleware";
// eslint-disable-next-line import/first
import { createSessionStorage } from "./session";

/**
 * The gate every request passes through before it reaches a route: a request
 * for a protected path with no signed in session is sent to the login page,
 * and the public paths (login, join, accepting an invite) are let through.
 *
 * The app mirrors the wiring in `server/index.ts`: the real session middleware
 * first, then `protect()`, then a handler that answers 200 so any redirect can
 * only have come from the gate.
 */
function makeApp() {
  const app = new Hono();
  app.use("*", session({ autoCommit: true, createSessionStorage }));
  app.use(
    "*",
    protect({
      onFailRedirectTo: "/login",
      publicPaths: ["/", "/login", "/join", "/accept-invite/*path"],
    })
  );
  app.get("*", (c) => c.text("ok"));
  return app;
}

describe("protect middleware", () => {
  it("a request for a protected page without a session is redirected to the login page", async () => {
    const res = await makeApp().request("http://localhost:3000/assets");

    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/login?redirectTo=/assets");
  });

  it("a request for a public page without a session is let through", async () => {
    const res = await makeApp().request(
      "http://localhost:3000/accept-invite/some-invite-id"
    );

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok");
  });
});
