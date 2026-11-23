import { OrganizationRoles, OrganizationType, Roles } from "@prisma/client";

// @vitest-environment node

/**
 * Database-backed tests for account creation.
 *
 * The sibling `service.server.test.ts` mocks Prisma. These run against a real
 * PostgreSQL database so the `$transaction` in `createUser`, its INSERTs and
 * its COMMIT or ROLLBACK are real. Point TEST_DATABASE_URL at a database with
 * the Prisma migrations applied (`prisma migrate deploy`). The default is the
 * local cluster the AppMap gold traces are recorded against, see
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
import { createUser } from "./service.server";

/** Fixed ids keep the recorded behavior identical from run to run. */
const OWNER_ID = "db-test-owner";
const OWNER_EMAIL = "db-test-owner@example.com";
const TEAM_ORG_ID = "db-test-team-org";
const SIGNUP_ID = "db-test-signup";
const SIGNUP_EMAIL = "db-test-signup@example.com";
const INVITEE_ID = "db-test-invitee";
const INVITEE_EMAIL = "db-test-invitee@example.com";

/**
 * Remove users and everything hanging off them. Organizations go first: a
 * user's default categories reference the user without a cascade, and the
 * organization cascade is what removes them.
 */
async function deleteUsers(ids: string[]) {
  await db.organization.deleteMany({ where: { userId: { in: ids } } });
  await db.user.deleteMany({ where: { id: { in: ids } } });
}

describe("createUser against the database", () => {
  beforeAll(async () => {
    await deleteUsers([SIGNUP_ID, INVITEE_ID, OWNER_ID]);
    // A team workspace owned by somebody else, the one people get invited to.
    await db.user.create({
      data: {
        id: OWNER_ID,
        email: OWNER_EMAIL,
        username: OWNER_ID,
        roles: { connect: { name: Roles.USER } },
        organizations: {
          create: [
            { id: TEAM_ORG_ID, name: "DB Test Team", type: OrganizationType.TEAM },
          ],
        },
      },
    });
  });

  beforeEach(async () => {
    await deleteUsers([SIGNUP_ID, INVITEE_ID]);
  });

  afterAll(async () => {
    await deleteUsers([SIGNUP_ID, INVITEE_ID, OWNER_ID]);
    await db.$disconnect();
  });

  it("signing up creates the account, its personal workspace and the owner membership in one transaction", async () => {
    const user = await createUser({
      email: SIGNUP_EMAIL,
      userId: SIGNUP_ID,
      username: SIGNUP_ID,
      firstName: "Self",
      lastName: "Signup",
    });

    expect(user.id).toBe(SIGNUP_ID);
    expect(user.organizations).toHaveLength(1);

    const memberships = await db.userOrganization.findMany({
      where: { userId: SIGNUP_ID },
      select: { organizationId: true, roles: true },
    });
    expect(memberships).toEqual([
      { organizationId: user.organizations[0].id, roles: [OrganizationRoles.OWNER] },
    ]);
  });

  it("signing up twice for the same account is refused and writes nothing new", async () => {
    await createUser({ email: SIGNUP_EMAIL, userId: SIGNUP_ID, username: SIGNUP_ID });
    const before = await db.userOrganization.count({ where: { userId: SIGNUP_ID } });

    await expect(
      createUser({ email: SIGNUP_EMAIL, userId: SIGNUP_ID, username: SIGNUP_ID })
    ).rejects.toThrow("We had trouble while creating your account");

    expect(await db.user.count({ where: { id: SIGNUP_ID } })).toBe(1);
    expect(await db.userOrganization.count({ where: { userId: SIGNUP_ID } })).toBe(before);
  });

  it("an invited person's account is created with a membership in the inviting workspace", async () => {
    const user = await createUser({
      email: INVITEE_EMAIL,
      userId: INVITEE_ID,
      username: INVITEE_ID,
      firstName: "Invited",
      lastName: "Person",
      organizationId: TEAM_ORG_ID,
      roles: [OrganizationRoles.BASE],
      createdWithInvite: true,
    });

    expect(user.id).toBe(INVITEE_ID);

    const membership = await db.userOrganization.findUnique({
      where: { userId_organizationId: { userId: INVITEE_ID, organizationId: TEAM_ORG_ID } },
      select: { roles: true },
    });
    expect(membership?.roles).toEqual([OrganizationRoles.BASE]);
  });
});
