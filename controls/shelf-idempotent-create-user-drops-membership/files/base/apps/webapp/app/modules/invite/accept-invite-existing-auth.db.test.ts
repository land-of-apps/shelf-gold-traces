import {
  InviteStatuses,
  OrganizationRoles,
  OrganizationType,
  Roles,
} from "@prisma/client";
import { USER_EMAIL, USER_ID } from "@mocks/user";

// @vitest-environment node

/**
 * Database-backed test for the situation the idempotent createUser change was
 * written for: the invited email has no account, but the sign in provider
 * already holds an auth account for that person under another email (a prior
 * partial signup), so the auth id collides with an existing User row.
 *
 * The msw Supabase handler returns USER_ID for every new auth account, so
 * creating a User with that id and a different email beforehand reproduces
 * the collision. The test encodes the intended outcome: the invitation is
 * accepted and the person is a member of the workspace. It is `it.fails` at
 * this revision, see create-user-idempotency.db.test.ts for why.
 */
vitest.hoisted(() => {
  const url =
    process.env.TEST_DATABASE_URL ??
    "postgres://postgres@127.0.0.1:54329/shelf_test";
  process.env.DATABASE_URL = url;
  process.env.DIRECT_URL = url;
  // why: invite-only instance, for the same recorder reason as
  // accept-invite.db.test.ts (two concurrent membership writes cannot be ordered).
  process.env.DISABLE_SIGNUP = "true";
});

// eslint-disable-next-line import/first
import { db } from "~/database/db.server";
// eslint-disable-next-line import/first
import { updateInviteStatus } from "./service.server";

const OWNER_ID = "db-test-collide-owner";
const OWNER_EMAIL = "db-test-collide-owner@example.com";
const TEAM_ORG_ID = "db-test-collide-team-org";
const OTHER_EMAIL = "db-test-collide-other@example.com";
const INVITE_ID = "db-test-collide-invite";

async function deleteUsers(ids: string[]) {
  await db.organization.deleteMany({ where: { userId: { in: ids } } });
  await db.user.deleteMany({ where: { id: { in: ids } } });
}

describe("accepting an invitation when the auth account already exists", () => {
  beforeAll(async () => {
    await deleteUsers([USER_ID, OWNER_ID]);
    await db.user.create({
      data: {
        id: OWNER_ID,
        email: OWNER_EMAIL,
        username: OWNER_ID,
        roles: { connect: { name: Roles.USER } },
        organizations: {
          create: [
            { id: TEAM_ORG_ID, name: "DB Test Collision Team", type: OrganizationType.TEAM },
          ],
        },
      },
    });
  });

  beforeEach(async () => {
    await deleteUsers([USER_ID]);
    await db.invite.deleteMany({ where: { organizationId: TEAM_ORG_ID } });
    await db.teamMember.deleteMany({ where: { organizationId: TEAM_ORG_ID } });
    // The earlier partial signup: an account with the auth id under another email.
    await db.user.create({
      data: {
        id: USER_ID,
        email: OTHER_EMAIL,
        username: "db-test-collide-partial",
        roles: { connect: { name: Roles.USER } },
      },
    });
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + 5);
    await db.invite.create({
      data: {
        id: INVITE_ID,
        inviteeEmail: USER_EMAIL,
        inviteCode: "123456",
        roles: [OrganizationRoles.BASE],
        expiresAt,
        inviter: { connect: { id: OWNER_ID } },
        organization: { connect: { id: TEAM_ORG_ID } },
        inviteeTeamMember: { create: { name: "Partial Signup", organizationId: TEAM_ORG_ID } },
      },
    });
  });

  afterAll(async () => {
    await deleteUsers([USER_ID, OWNER_ID]);
    await db.$disconnect();
  });

  it.fails("accepting an invitation when the auth account already exists under another email makes that account a member of the workspace", async () => {
    const invite = await updateInviteStatus({
      id: INVITE_ID,
      status: InviteStatuses.ACCEPTED,
      password: "a-generated-password",
    });

    expect(invite.status).toBe(InviteStatuses.ACCEPTED);
    expect(invite.inviteeUserId).toBe(USER_ID);
    const membership = await db.userOrganization.findUnique({
      where: { userId_organizationId: { userId: USER_ID, organizationId: TEAM_ORG_ID } },
      select: { roles: true },
    });
    expect(membership?.roles).toEqual([OrganizationRoles.BASE]);
  });
});
