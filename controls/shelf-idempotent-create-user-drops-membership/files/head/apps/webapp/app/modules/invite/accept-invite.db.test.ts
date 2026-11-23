import {
  InviteStatuses,
  OrganizationRoles,
  OrganizationType,
  Roles,
} from "@prisma/client";
import { matchRequestUrl } from "msw";
import { server } from "@mocks";
import { SUPABASE_URL, SUPABASE_AUTH_ADMIN_USER_API } from "@mocks/handlers";
import { USER_EMAIL, USER_ID } from "@mocks/user";

// @vitest-environment node

/**
 * Database-backed tests for accepting a workspace invitation.
 *
 * `updateInviteStatus` is what the accept-invite route calls once the invite
 * token has been verified. These tests run it against a real PostgreSQL
 * database so the account creation, the membership row and the team member
 * link are real. Supabase is answered by the msw handlers in `test/mocks`, so
 * every new auth account gets the id `USER_ID`.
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
  // why: invite-only instance. With self sign up enabled, createUser writes the
  // personal and the inviting memberships concurrently (Promise.all), and the
  // AppMap recorder cannot order the two interleaved returns, so the gold
  // traces of this file record the invite-only configuration, where accepting
  // an invitation is the only way to get an account and createUser writes one
  // membership. `~/utils/env` reads this when it is first imported, below.
  process.env.DISABLE_SIGNUP = "true";
});

// Imported after the hoisted env override so the client sees the live URL.
// eslint-disable-next-line import/first
import { db } from "~/database/db.server";
// eslint-disable-next-line import/first
import { updateInviteStatus } from "./service.server";

/** Fixed ids keep the recorded behavior identical from run to run. */
const OWNER_ID = "db-test-invite-owner";
const OWNER_EMAIL = "db-test-invite-owner@example.com";
const TEAM_ORG_ID = "db-test-invite-team-org";
const EXISTING_ID = "db-test-invite-existing";
const EXISTING_EMAIL = "db-test-invite-existing@example.com";
const NEW_PERSON_INVITE_ID = "db-test-invite-new-person";
const EXISTING_PERSON_INVITE_ID = "db-test-invite-existing-person";
const ACCEPTED_INVITE_ID = "db-test-invite-already-accepted";

async function deleteUsers(ids: string[]) {
  await db.organization.deleteMany({ where: { userId: { in: ids } } });
  await db.user.deleteMany({ where: { id: { in: ids } } });
}

/** A pending invitation from the owner into the team workspace. */
async function createPendingInvite(id: string, inviteeEmail: string, name: string) {
  const expiresAt = new Date();
  expiresAt.setDate(expiresAt.getDate() + 5);
  return db.invite.create({
    data: {
      id,
      inviteeEmail,
      inviteCode: "123456",
      roles: [OrganizationRoles.BASE],
      expiresAt,
      inviter: { connect: { id: OWNER_ID } },
      organization: { connect: { id: TEAM_ORG_ID } },
      inviteeTeamMember: {
        create: { name, organizationId: TEAM_ORG_ID },
      },
    },
  });
}

/** Counts calls to the Supabase admin "create user" endpoint during a test. */
function watchAuthAccountCreation() {
  const seen = new Set<string>();
  server.events.on("request:start", ({ request, requestId }) => {
    const matches = matchRequestUrl(
      new URL(request.url),
      SUPABASE_AUTH_ADMIN_USER_API,
      SUPABASE_URL
    ).matches;
    if (request.method === "POST" && matches) seen.add(requestId);
  });
  return seen;
}

describe("accepting an invitation against the database", () => {
  beforeAll(async () => {
    await deleteUsers([USER_ID, EXISTING_ID, OWNER_ID]);
    await db.user.create({
      data: {
        id: OWNER_ID,
        email: OWNER_EMAIL,
        username: OWNER_ID,
        roles: { connect: { name: Roles.USER } },
        organizations: {
          create: [
            { id: TEAM_ORG_ID, name: "DB Test Invite Team", type: OrganizationType.TEAM },
          ],
        },
      },
    });
  });

  beforeEach(async () => {
    await deleteUsers([USER_ID, EXISTING_ID]);
    await db.invite.deleteMany({ where: { organizationId: TEAM_ORG_ID } });
    await db.teamMember.deleteMany({ where: { organizationId: TEAM_ORG_ID } });
  });

  afterEach(() => {
    server.events.removeAllListeners();
  });

  afterAll(async () => {
    await deleteUsers([USER_ID, EXISTING_ID, OWNER_ID]);
    await db.$disconnect();
  });

  it("accepting an invitation as a brand-new person creates the account, the membership and links the team member", async () => {
    await createPendingInvite(NEW_PERSON_INVITE_ID, USER_EMAIL, "Brand New");
    const authCreations = watchAuthAccountCreation();

    const invite = await updateInviteStatus({
      id: NEW_PERSON_INVITE_ID,
      status: InviteStatuses.ACCEPTED,
      password: "a-generated-password",
    });

    expect(invite.status).toBe(InviteStatuses.ACCEPTED);
    // The msw Supabase handler issues USER_ID for every new auth account.
    expect(invite.inviteeUserId).toBe(USER_ID);
    expect(authCreations.size).toBe(1);

    const membership = await db.userOrganization.findUnique({
      where: { userId_organizationId: { userId: USER_ID, organizationId: TEAM_ORG_ID } },
      select: { roles: true },
    });
    expect(membership?.roles).toEqual([OrganizationRoles.BASE]);

    const teamMember = await db.teamMember.findFirst({
      where: { organizationId: TEAM_ORG_ID, userId: USER_ID },
      select: { name: true, deletedAt: true },
    });
    expect(teamMember).toEqual({ name: "Brand New", deletedAt: null });
  });

  it("accepting an invitation with an account that already exists attaches it to the workspace without creating another auth account", async () => {
    await db.user.create({
      data: {
        id: EXISTING_ID,
        email: EXISTING_EMAIL,
        username: EXISTING_ID,
        firstName: "Already",
        lastName: "Here",
        roles: { connect: { name: Roles.USER } },
        organizations: { create: [{ name: "Personal" }] },
      },
    });
    await createPendingInvite(EXISTING_PERSON_INVITE_ID, EXISTING_EMAIL, "Already Here");
    const authCreations = watchAuthAccountCreation();

    const invite = await updateInviteStatus({
      id: EXISTING_PERSON_INVITE_ID,
      status: InviteStatuses.ACCEPTED,
      password: "a-generated-password",
    });

    expect(invite.status).toBe(InviteStatuses.ACCEPTED);
    expect(invite.inviteeUserId).toBe(EXISTING_ID);
    expect(authCreations.size).toBe(0);

    const membership = await db.userOrganization.findUnique({
      where: { userId_organizationId: { userId: EXISTING_ID, organizationId: TEAM_ORG_ID } },
      select: { roles: true },
    });
    expect(membership?.roles).toEqual([OrganizationRoles.BASE]);
  });

  it("an invitation that was already accepted is refused", async () => {
    await createPendingInvite(ACCEPTED_INVITE_ID, USER_EMAIL, "Twice Over");
    await db.invite.update({
      where: { id: ACCEPTED_INVITE_ID },
      data: { status: InviteStatuses.ACCEPTED },
    });

    await expect(
      updateInviteStatus({
        id: ACCEPTED_INVITE_ID,
        status: InviteStatuses.ACCEPTED,
        password: "a-generated-password",
      })
    ).rejects.toThrow("Please login to your account");

    expect(await db.user.count({ where: { id: USER_ID } })).toBe(0);
  });
});
