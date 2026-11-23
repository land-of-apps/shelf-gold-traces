import { OrganizationRoles, Roles } from "@prisma/client";
import { http, HttpResponse } from "msw";
import { server } from "@mocks";
import { SUPABASE_URL } from "@mocks/handlers";
import { createActionArgs } from "@mocks/remix";
import { USER_EMAIL, USER_ID } from "@mocks/user";

// @vitest-environment node

/**
 * Database-backed tests for the sign up form (the join route action).
 *
 * The action validates the form, refuses an email that already has an account
 * (a real lookup here), and otherwise asks the sign in provider to create the
 * account. The provider's sign up endpoint is answered by an msw handler
 * installed per test, which also counts how often it was asked.
 *
 * Point TEST_DATABASE_URL at a migrated database. See gold_traces/manifest.yaml.
 */
vitest.hoisted(() => {
  const url =
    process.env.TEST_DATABASE_URL ??
    "postgres://postgres@127.0.0.1:54329/shelf_test";
  process.env.DATABASE_URL = url;
  process.env.DIRECT_URL = url;
  // why: with SSO enabled the action first checks the email's domain against
  // Supabase's auth.sso_domains table, which only exists in a Supabase
  // database. The local test database has no auth schema, so the instance
  // under test runs with SSO disabled, as an instance without SSO would.
  process.env.DISABLE_SSO = "true";
});

// eslint-disable-next-line import/first
import { db } from "~/database/db.server";
// eslint-disable-next-line import/first
import { action } from "~/routes/_auth+/join";

const NEW_EMAIL = "db-test-join-new@example.com";
const PERSONAL_ORG_ID = "db-test-join-personal-org";
const GOOD_PASSWORD = "a-fine-password-1";

function joinRequest(fields: Record<string, string>) {
  return new Request("http://localhost:3000/join", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields),
  });
}

/** Answers the provider's sign up endpoint and counts the calls. */
function answerProviderSignUp() {
  const calls: string[] = [];
  server.use(
    http.post(`${SUPABASE_URL}/auth/v1/signup`, async ({ request }) => {
      const { email } = (await request.json()) as { email: string };
      calls.push(email);
      return HttpResponse.json(
        { id: "db-test-join-auth-id", email, aud: "authenticated", role: "" },
        { status: 200 }
      );
    })
  );
  return calls;
}

/** Status of an action result, whether it is a Response or a data() envelope. */
function statusOf(result: unknown) {
  if (result instanceof Response) return result.status;
  return (result as { init?: { status?: number } }).init?.status ?? 200;
}

describe("signing up against the database", () => {
  beforeAll(async () => {
    await db.organization.deleteMany({ where: { userId: USER_ID } });
    await db.user.deleteMany({ where: { id: USER_ID } });
    // A person who already has an account.
    await db.user.create({
      data: {
        id: USER_ID,
        email: USER_EMAIL,
        username: "db-test-join-existing",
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

  it("a valid sign up asks the provider for an account and moves on to the one-time code step", async () => {
    const providerCalls = answerProviderSignUp();

    const result = await action(
      createActionArgs({
        request: joinRequest({
          email: NEW_EMAIL,
          password: GOOD_PASSWORD,
          confirmPassword: GOOD_PASSWORD,
        }),
        context: {} as any,
      })
    );

    expect(result).toBeInstanceOf(Response);
    const response = result as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toContain("/otp?email=");
    expect(providerCalls).toEqual([NEW_EMAIL]);
  });

  it("signing up with an email that already has an account is refused and the provider is not asked", async () => {
    const providerCalls = answerProviderSignUp();

    const result = await action(
      createActionArgs({
        request: joinRequest({
          email: USER_EMAIL,
          password: GOOD_PASSWORD,
          confirmPassword: GOOD_PASSWORD,
        }),
        context: {} as any,
      })
    );

    expect(statusOf(result)).toBe(409);
    expect(providerCalls).toEqual([]);
  });

  // At this revision the form has no upper bound on password length, so a 73
  // character password passes validation and reaches the provider. The test
  // encodes the intended behaviour and is marked as a known failure here.
  it.fails("signing up with a password longer than 72 characters is refused before the provider is asked", async () => {
    const providerCalls = answerProviderSignUp();
    const tooLong = "p".repeat(73);

    const result = await action(
      createActionArgs({
        request: joinRequest({
          email: NEW_EMAIL,
          password: tooLong,
          confirmPassword: tooLong,
        }),
        context: {} as any,
      })
    );

    expect(statusOf(result)).toBe(400);
    expect(providerCalls).toEqual([]);
  });
});
