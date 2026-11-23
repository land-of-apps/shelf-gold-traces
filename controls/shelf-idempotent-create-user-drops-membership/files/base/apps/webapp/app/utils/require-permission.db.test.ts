import { OrganizationRoles, OrganizationType, Roles } from "@prisma/client";

// @vitest-environment node

/**
 * Database-backed tests for the permission gate every signed in loader and
 * action goes through. `requirePermission` reads the person's workspace
 * memberships from the database, picks the current workspace, and checks the
 * role it finds there against the action. An owner may manage the team. A
 * base member may not.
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
import { PermissionAction, PermissionEntity } from "./permissions/permission.data";
// eslint-disable-next-line import/first
import { requirePermission } from "./roles.server";

const OWNER_ID = "db-test-perm-owner";
const OWNER_EMAIL = "db-test-perm-owner@example.com";
const MEMBER_ID = "db-test-perm-member";
const MEMBER_EMAIL = "db-test-perm-member@example.com";
const TEAM_ORG_ID = "db-test-perm-team-org";

async function deleteUsers(ids: string[]) {
  await db.organization.deleteMany({ where: { userId: { in: ids } } });
  await db.user.deleteMany({ where: { id: { in: ids } } });
}

describe("requirePermission against the database", () => {
  beforeAll(async () => {
    await deleteUsers([MEMBER_ID, OWNER_ID]);
    await db.user.create({
      data: {
        id: OWNER_ID,
        email: OWNER_EMAIL,
        username: OWNER_ID,
        roles: { connect: { name: Roles.USER } },
        organizations: {
          create: [
            { id: TEAM_ORG_ID, name: "DB Test Permission Team", type: OrganizationType.TEAM },
          ],
        },
        userOrganizations: {
          create: [{ organizationId: TEAM_ORG_ID, roles: [OrganizationRoles.OWNER] }],
        },
      },
    });
    await db.user.create({
      data: {
        id: MEMBER_ID,
        email: MEMBER_EMAIL,
        username: MEMBER_ID,
        roles: { connect: { name: Roles.USER } },
        userOrganizations: {
          create: [{ organizationId: TEAM_ORG_ID, roles: [OrganizationRoles.BASE] }],
        },
      },
    });
  });

  afterAll(async () => {
    await deleteUsers([MEMBER_ID, OWNER_ID]);
    await db.$disconnect();
  });

  it("the workspace owner may manage team members", async () => {
    const result = await requirePermission({
      userId: OWNER_ID,
      request: new Request("http://localhost:3000/settings/team/users"),
      entity: PermissionEntity.teamMember,
      action: PermissionAction.create,
    });

    expect(result.organizationId).toBe(TEAM_ORG_ID);
    expect(result.role).toBe(OrganizationRoles.OWNER);
  });

  it("a base member is refused when they try to manage team members", async () => {
    await expect(
      requirePermission({
        userId: MEMBER_ID,
        request: new Request("http://localhost:3000/settings/team/users"),
        entity: PermissionEntity.teamMember,
        action: PermissionAction.create,
      })
    ).rejects.toMatchObject({
      status: 403,
      message: "You have no permission to perform this action",
    });
  });
});
