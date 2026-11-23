import { OrganizationRoles, OrganizationType, Roles } from "@prisma/client";

// @vitest-environment node

/**
 * Database-backed tests for a repeated createUser: the same auth id arriving a
 * second time, which happens on a re-signup or after a partial signup.
 *
 * These encode the behaviour a repeated attempt is meant to have: the account
 * that already exists comes back, and if the attempt carried an inviting
 * workspace, the account comes back as a member of it. They are marked
 * `it.fails` at this revision: the check that is meant to recognise the
 * duplicate compares the error against a class imported from
 * `@prisma/client/runtime/library`, which under ESM resolves to a different
 * copy than the one the database client throws, so the attempt still fails
 * with "We had trouble while creating your account". Remove the `.fails`
 * marker once a repeated attempt succeeds. The tests then guard the intent.
 *
 * Point TEST_DATABASE_URL at a migrated database. See gold_traces/manifest.yaml.
 */
vitest.hoisted(() => {
  const url =
    process.env.TEST_DATABASE_URL ??
    "postgres://postgres@127.0.0.1:54329/shelf_test";
  process.env.DATABASE_URL = url;
  process.env.DIRECT_URL = url;
});

// eslint-disable-next-line import/first
import { db } from "~/database/db.server";
// eslint-disable-next-line import/first
import { createUser } from "./service.server";

const OWNER_ID = "db-test-idem-owner";
const OWNER_EMAIL = "db-test-idem-owner@example.com";
const TEAM_ORG_ID = "db-test-idem-team-org";
const REPEAT_ID = "db-test-idem-repeat";
const REPEAT_EMAIL = "db-test-idem-repeat@example.com";

async function deleteUsers(ids: string[]) {
  await db.organization.deleteMany({ where: { userId: { in: ids } } });
  await db.user.deleteMany({ where: { id: { in: ids } } });
}

describe("a repeated createUser against the database", () => {
  beforeAll(async () => {
    await deleteUsers([REPEAT_ID, OWNER_ID]);
    await db.user.create({
      data: {
        id: OWNER_ID,
        email: OWNER_EMAIL,
        username: OWNER_ID,
        roles: { connect: { name: Roles.USER } },
        organizations: {
          create: [
            { id: TEAM_ORG_ID, name: "DB Test Idempotency Team", type: OrganizationType.TEAM },
          ],
        },
      },
    });
  });

  beforeEach(async () => {
    await deleteUsers([REPEAT_ID]);
    await createUser({ email: REPEAT_EMAIL, userId: REPEAT_ID, username: REPEAT_ID });
  });

  afterAll(async () => {
    await deleteUsers([REPEAT_ID, OWNER_ID]);
    await db.$disconnect();
  });

  it.fails("creating an account a second time for the same id returns the existing account instead of failing", async () => {
    const user = await createUser({
      email: REPEAT_EMAIL,
      userId: REPEAT_ID,
      username: REPEAT_ID,
    });

    expect(user.id).toBe(REPEAT_ID);
    expect(await db.user.count({ where: { id: REPEAT_ID } })).toBe(1);
  });

  it.fails("creating an account a second time for an id invited to a workspace returns it as a member of that workspace", async () => {
    const user = await createUser({
      email: REPEAT_EMAIL,
      userId: REPEAT_ID,
      username: REPEAT_ID,
      organizationId: TEAM_ORG_ID,
      roles: [OrganizationRoles.BASE],
      createdWithInvite: true,
    });

    expect(user.id).toBe(REPEAT_ID);
    const membership = await db.userOrganization.findUnique({
      where: { userId_organizationId: { userId: REPEAT_ID, organizationId: TEAM_ORG_ID } },
      select: { roles: true },
    });
    expect(membership?.roles).toEqual([OrganizationRoles.BASE]);
  });
});
