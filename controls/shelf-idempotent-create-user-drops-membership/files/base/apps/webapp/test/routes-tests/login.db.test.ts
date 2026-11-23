import { OrganizationRoles, Roles } from "@prisma/client";
import { createActionArgs } from "@mocks/remix";
import { USER_EMAIL, USER_ID, USER_PASSWORD } from "@mocks/user";

// @vitest-environment node

/**
 * Database-backed tests for signing in with email and password.
 *
 * The login action asks Supabase for a session (answered by the msw handlers
 * in `test/mocks`: the right password is USER_PASSWORD and the session belongs
 * to USER_ID), then looks the person's workspaces up in the database to pick
 * the one to land in. That lookup is real here.
 *
 * Point TEST_DATABASE_URL at a migrated database. The default is the local
 * cluster the AppMap gold traces are recorded against, see
 * gold_traces/manifest.yaml.
 */
vitest.hoisted(() => {
  // why: test/setup-test-env.ts hard-codes a placeholder DATABASE_URL for the
  // mocked suites. This file needs a live database, so override it before
  // `~/database/db.server` constructs the Prisma client.
  const url =
    process.env.TEST_DATABASE_URL ??
    "postgres://postgres@127.0.0.1:54329/shelf_test";
  process.env.DATABASE_URL = url;
  process.env.DIRECT_URL = url;
});

// Imported after the hoisted env override so the client sees the live URL.
// eslint-disable-next-line import/first
import { db } from "~/database/db.server";
// eslint-disable-next-line import/first
import { action } from "~/routes/_auth+/login";

const PERSONAL_ORG_ID = "db-test-login-personal-org";

function loginRequest(fields: Record<string, string>) {
  const body = new URLSearchParams(fields);
  return new Request("http://localhost:3000/login", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
}

function makeContext() {
  return {
    appVersion: "test",
    isAuthenticated: false,
    getSession: vi.fn(),
    setSession: vi.fn(),
    destroySession: vi.fn(),
    errorMessage: null,
  } as any;
}

/** The workspace id the response's selected-organization cookie carries. */
function selectedOrganizationFrom(response: Response) {
  const cookie = response.headers.get("Set-Cookie") ?? "";
  const match = /selected-organization-id=([^;]+)/.exec(cookie);
  if (!match) return null;
  // A react-router cookie value: base64 JSON, then a signature after the dot.
  const encoded = decodeURIComponent(match[1]).split(".")[0];
  return JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
}

/** Status of an action result, whether it is a Response or a data() envelope. */
function statusOf(result: unknown) {
  if (result instanceof Response) return result.status;
  return (result as { init?: { status?: number } }).init?.status ?? 200;
}

describe("signing in against the database", () => {
  beforeAll(async () => {
    await db.organization.deleteMany({ where: { userId: USER_ID } });
    await db.user.deleteMany({ where: { id: USER_ID } });
    // A person who signed up earlier: an account with its personal workspace.
    await db.user.create({
      data: {
        id: USER_ID,
        email: USER_EMAIL,
        username: "db-test-login-user",
        onboarded: true,
        roles: { connect: { name: Roles.USER } },
        organizations: { create: [{ id: PERSONAL_ORG_ID, name: "Personal" }] },
        userOrganizations: {
          create: [{ organizationId: PERSONAL_ORG_ID, roles: [OrganizationRoles.OWNER] }],
        },
      },
    });
  });

  afterAll(async () => {
    await db.organization.deleteMany({ where: { userId: USER_ID } });
    await db.user.deleteMany({ where: { id: USER_ID } });
    await db.$disconnect();
  });

  it("signing in with the right password opens a session and lands in the personal workspace", async () => {
    const context = makeContext();

    const result = await action(
      createActionArgs({
        request: loginRequest({ email: USER_EMAIL, password: USER_PASSWORD }),
        context,
      })
    );

    expect(result).toBeInstanceOf(Response);
    const response = result as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/assets");
    expect(selectedOrganizationFrom(response)).toBe(PERSONAL_ORG_ID);
    expect(context.setSession).toHaveBeenCalledWith(
      expect.objectContaining({ userId: USER_ID, email: USER_EMAIL })
    );
  });

  it("signing in with the wrong password is refused and opens no session", async () => {
    const context = makeContext();

    const result = await action(
      createActionArgs({
        request: loginRequest({ email: USER_EMAIL, password: "not-the-password" }),
        context,
      })
    );

    expect(statusOf(result)).toBeGreaterThanOrEqual(400);
    expect(context.setSession).not.toHaveBeenCalled();
  });
});
