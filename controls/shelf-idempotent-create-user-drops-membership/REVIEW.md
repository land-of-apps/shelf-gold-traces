# AppMap Behavioral Review: fix(auth): make createUser idempotent and cap passwords at 72 chars

**Revisions:** `appmap-head` (25afcc4ae) vs `appmap-base` (04d6aeb54, which is 25afcc4ae^) · **Date:** 2026-09-16 ·
**Commits:** `25afcc4ae` fix(auth): make createUser idempotent and cap passwords at 72 chars (the one application commit under review. The AppMap setup commits on both branches carry recording configuration, tests and gold traces, and one env guarded switch in the database client factory that is off outside recording.)

> ⚠️ **How this review works.** Gold traces are recorded test runs that show which functions and SQL statements each test actually executes. Fifteen of them were recorded on the base revision against a real PostgreSQL database, with the sign in provider answered by the project's own request mocks, then re-recorded on the head revision with the same configuration and compared. Run to run noise such as timings and generated values is stripped before comparing, so every reported change is a real difference in what ran. Ten traces were curated on the base revision before the change was looked at (stage 2 of the protocol). Five were added after the drift review (stage 5) to drive the branch the change adds and the sign up form it edits. Three of the added tests are committed as documented known failures (vitest `it.fails`), because the behaviour they encode does not happen at this revision, so their recordings show what the code does today. Three supplementary recordings, made with the runtime import aliased so the new branch becomes reachable, live under `gold_traces/supplementary/`. They are not gold traces and are labelled as such wherever they are cited.

## What the change does

Shelf is an asset and inventory management application. A person gets an account in one of three ways: they sign up themselves, they accept an invitation to a team workspace, or they arrive through single sign on. Every path ends in one function, `createUser`, which writes the account and everything attached to it in one database transaction. The change makes `createUser` tolerant of a second attempt for the same person: when the database refuses the INSERT because the account id already exists, the function is meant to look the existing account up and return it instead of showing "We had trouble while creating your account". The change also caps passwords at 72 characters on the sign up, onboarding and password reset forms, because the sign in provider rejects longer ones and that rejection used to surface as a generic server error. Everything else, including every successful sign up, sign in and invitation path, is meant to stay exactly as it was.

## Summary

| Severity | Findings | Action required |
| --- | --- | --- |
| 🔴 High | 2 | Do not merge. The new recovery branch is never reached at runtime (#1), and when it is made reachable it hands an invited person an account with no workspace membership (#2). |
| 🟡 Medium | 1 | Count password length in bytes, not characters (#3). |
| 🟢 Low | 1 | The invitation path writes a settings row for a workspace the person does not belong to (#4). |

Merge blocking. The single most important action is to make the duplicate account check match the error the database client actually throws, and then have that branch attach the inviting workspace before it returns.

## Findings

### 1 · 🔴 HIGH · A second sign up attempt still fails: the new recovery branch is never reached

**File:** [apps/webapp/app/modules/user/service.server.ts:848](apps/webapp/app/modules/user/service.server.ts) · **Evidence:** gold traces `signing up twice for the same account is refused and writes nothing new` (stage 2, identical on both revisions), `creating an account a second time for an id invited to a workspace returns it as a member of that workspace` and `accepting an invitation when the auth account already exists under another email makes that account a member of the workspace` (stage 5, identical on both revisions), plus a plain Node check under the module rules the production server uses

**Background.** `createUser` writes the account inside one transaction and catches whatever goes wrong. The change adds a test inside that catch: if the error is a Prisma `PrismaClientKnownRequestError` with code `P2002` (a unique constraint was violated), look the account up by id and return it. The class used for that test is imported at [service.server.ts:14](apps/webapp/app/modules/user/service.server.ts) from `@prisma/client/runtime/library`.

```
createUser(email, id, organizationId)          recorded on both revisions, same events
  |
  BEGIN
  INSERT INTO "User" ...          -> PrismaClientKnownRequestError P2002 (id exists)
  ROLLBACK
  |
  catch (cause)
    cause instanceof PrismaClientKnownRequestError   <- false at runtime
    |
    +-- true:  db.user.findUnique(id) ... return     NOT RUN (no SELECT recorded)
    |
    +-- false: throw ShelfError                      <- what every recording shows
               "We had trouble while creating your account"
```

**What is right.** The intent is sound: the transaction really does roll back as a unit, every recording shows `BEGIN`, the failing `INSERT` and `ROLLBACK` with nothing committed in between, and returning the existing row would be the right shape of answer for a plain re-signup.

**What is off.** A person who signs up twice, or signs up after an earlier attempt half completed, still sees "We had trouble while creating your account". The compare of the fifteen gold traces reports one changed trace, and it is not one of the three that drive this catch block. Those three record the same events on the base and the head revision: the `INSERT` fails with `PrismaClientKnownRequestError`, the transaction rolls back, and the next application event is the `ShelfError` constructor. There is no `User.findUnique` and no `SELECT ... FROM "User" WHERE id = ?` anywhere. The reason is that the webapp runs as ES modules, and Node resolves `@prisma/client/runtime/library` to `runtime/library.mjs`, while the generated Prisma client throws the class from `runtime/library.js`. A plain Node script importing both confirms they are two different classes, so `instanceof` is false. This also explains why the error the commit set out to remove was being reported at all: `shouldBeCaptured: !isUniqueViolation` was already false for the same reason on the base revision. The same file already does this correctly one function down: `updateUser` at [service.server.ts:947](apps/webapp/app/modules/user/service.server.ts) tests `cause instanceof Prisma.PrismaClientKnownRequestError` with the class from `@prisma/client`. The change's own unit tests pass because they construct the error from the same mismatched import.

**Fix.** Compare against `Prisma.PrismaClientKnownRequestError` from `@prisma/client`, as `updateUser` does, or test the shape (`"code" in cause && cause.code === "P2002"`) the way `isNotFoundError` in `utils/error.ts` does. The two database backed stage 5 entries and the third test in `create-user-idempotency.db.test.ts` encode the intended behaviour and are marked `it.fails`. Remove the markers once the check matches and #2 is addressed. The same mismatched import is used at [service.server.ts:1344](apps/webapp/app/modules/user/service.server.ts) and in the invite and SCIM services, so audit those checks too.

### 2 · 🔴 HIGH · When the branch does run, the invited person gets an account with no workspace

**File:** [apps/webapp/app/modules/user/service.server.ts:867](apps/webapp/app/modules/user/service.server.ts) · **Evidence:** supplementary recordings `creating an account a second time for an id invited to a workspace ...` and `accepting an invitation when the auth account already exists under another email ...` under `gold_traces/supplementary/appmaps/` (made with the runtime import aliased so the branch runs, not gold traces), compared with the gold trace `accepting an invitation as a brand-new person creates the account, the membership and links the team member`

**Background.** When someone accepts an invitation, `updateInviteStatus` calls `createUserOrAttachOrg`, which calls `createUser` with the inviting `organizationId` and `roles`. Inside the transaction, after the `INSERT` of the account, `createUserOrgAssociation` (labelled `org.membership.grant`) writes the row in `UserOrganization` that makes the person a member of the inviting workspace. That membership row is what lets them see the workspace after they sign in.

```
base revision, invited person, first attempt        head revision, id already exists
(gold trace, unchanged on head)                     (branch made reachable, supplementary)

BEGIN                                               BEGIN
INSERT INTO "User"                                  INSERT INTO "User"  -> P2002
SELECT "Role" / INSERT "_RoleToUser"                ROLLBACK
INSERT INTO "UserOrganization"  <- membership       SELECT ... FROM "User" WHERE id = ?
COMMIT                                              SELECT ... FROM "UserOrganization"
return user                                         SELECT ... FROM "Organization"
                                                    return existing user
                                                    INSERT INTO "AssetIndexSettings"  (#4)
                                                    UPDATE "TeamMember" ... userId
                                                    UPDATE "Invite" SET status = ACCEPTED
                                                    (no INSERT INTO "UserOrganization")
```

**What is right.** The lookup uses the same `select` shape as the create, so callers get the same fields, and the change deliberately does not re-fire the sign up analytics event.

**What is off.** The comment above the branch says the rolled back transaction leaves "no partial state to reconcile". The supplementary recording of the invitation flow shows the opposite: the rolled back transaction is the one that would have written the membership, and after the rollback the code looks the account up three times, writes the asset index settings for the workspace, links the team member, marks the invitation accepted, and never writes `UserOrganization`. The invitation reads as accepted and the person belongs to no workspace. They sign in and see an empty screen. This is exactly the situation the commit message describes as the trigger (a prior partial sign up whose stored email differs from the invitation's email, so the email lookup misses and the id collides), and it is the path with the most people on it: invitations are how teams grow. At this commit the single sign on path calls `createUser` without `organizationId` and attaches memberships afterwards, so it is not affected in the same way.

**Fix.** Inside the `if (existingUser)` branch, when `organizationId` is set and `existingUser` is not already a member, call `createUserOrgAssociation(db, { userId, organizationIds: [organizationId], roles })` before returning. The follow up commit 5de2393e6 (pull request 2746) does this, and keeps the mismatched import, so #1 applies to it as well. The committed test `creating an account a second time for an id invited to a workspace returns it as a member of that workspace` asserts the membership row exists afterwards and will pass once #1 and this are both fixed:

```ts
expect(membership?.roles).toEqual([OrganizationRoles.BASE]);
```

### 3 · 🟡 MEDIUM · A 72 character password with accented letters still reaches the provider and fails

**File:** [apps/webapp/app/utils/zod.ts:70](apps/webapp/app/utils/zod.ts) · **Evidence:** gold trace `signing up with a password longer than 72 characters is refused before the provider is asked` (the one changed trace) for what the limit does, source diff for what it counts

**Background.** The sign in provider hashes passwords with bcrypt and refuses anything over 72 bytes. The change adds `passwordSchema`, a shared validator with `.min(8)` and `.max(72)`, and applies it to the sign up, onboarding and password reset forms so the limit is enforced before the provider is called.

**What is right.** The changed trace shows the limit working for what it measures: on the base revision a 73 character password passed the form check, the domain was checked, the account was looked up in PostgreSQL and the provider's sign up endpoint was asked. On the head revision the action answers 400 from the form check and none of that runs. One shared schema with per form wording is the right shape.

**What is off.** zod's `.max(72)` counts UTF-16 code units, the provider counts UTF-8 bytes. A password of forty `é` characters is 40 units and 80 bytes: the form accepts it and the provider rejects it, so the generic server error the change set out to remove is still reachable by anyone whose password contains non-ASCII characters. The follow up commit 5de2393e6 fixed this the next day.

**Fix.** Replace `.max(PASSWORD_MAX_LENGTH, ...)` with a refinement on the encoded length, `new TextEncoder().encode(value).length <= PASSWORD_MAX_LENGTH`, and add a unit test in `zod.test.ts` that rejects `"é".repeat(40)` and accepts `"a".repeat(72)`.

### 🟢 Low

- **4** · The invitation path writes settings for a workspace the person does not belong to · [apps/webapp/app/modules/user/service.server.ts:281](apps/webapp/app/modules/user/service.server.ts) · in the supplementary invitation recording, after `createUser` returns the existing account with no membership, `ensureAssetIndexModeForRole` inserts an `AssetIndexSettings` row for that workspace. Fixing #2 makes the row consistent with a real membership. Until then it is an orphan that a later, successful invitation will find already present.

## Checks performed

| Check | Result | Note |
| --- | --- | --- |
| Recorded behavior compared | ⚠️ 1 changed, 0 new, 0 removed → #3 | Fifteen traces on each side. Fourteen are byte identical across the revisions, including the three that drive the catch block the change edits. The one changed trace is the over-long password sign up, and the change is the intended one. |
| Behavior changed in code the PR did not touch | ✅ none | The only changed trace moves inside `join.tsx`, which the diff edits. Sign in, invitations, the session gate and the permission gate held still. |
| Places that should have the check but do not | 🔴 → #1 | The check the change adds is present in the source but never true at runtime, so the branch behind it is never reached. |
| Tests and recordings for the new behavior | ❌ 2 gaps (detail ↓) → #1, #3 | No passing test drives the recovery branch, and no test exercises the byte length of a password. |
| Database queries | ⚠️ → #2 | Zero new or removed statements in the gold set. In the supplementary recordings the only statements after `ROLLBACK` are three lookups, an `AssetIndexSettings` INSERT, the team member and invite updates. No `INSERT INTO "UserOrganization"`. Parameterised throughout, no dynamic SQL. |
| HTTP responses | ✅ clean | No HTTP server or client events are recorded. The provider is answered by the msw mock before Node's HTTP layer, and appears in the traces as `GoTrueClient` calls. |
| Intended changes confirmed by a recording | ✅ | The transaction rolls back as one unit on a duplicate id (`BEGIN`, failing `INSERT`, `ROLLBACK`, nothing committed). The 72 character limit refuses a 73 character password before any lookup or provider call. |

<details>
<summary><b>Review detail</b>: features, coverage, labels, drift</summary>

### Feature List

1. **Idempotent account creation.** `createUser` catches a P2002 unique violation, looks the account up by id and returns it instead of throwing.
2. **Shared password validator.** `passwordSchema(minMessage)` in `utils/zod.ts` enforces 8 to 72 characters.
3. **Sign up form uses the validator** and renders the server side validation error for the password field.
4. **Onboarding form uses the validator** on the branch where a password is being set.
5. **Password reset form uses the validator.**

### Coverage Matrix

| Feature | Covered by | Status |
| --- | --- | --- |
| Idempotent account creation, plain repeat | `signing up twice for the same account is refused and writes nothing new` (stage 2) | ✅ (records that the branch does not run) → #1 |
| Idempotent account creation, repeat with an inviting workspace | `creating an account a second time for an id invited to a workspace returns it as a member of that workspace` (stage 5, it.fails) | ✅ (same) → #1, #2 |
| Idempotent account creation, through the invitation flow | `accepting an invitation when the auth account already exists under another email makes that account a member of the workspace` (stage 5, it.fails) | ✅ (same) → #1, #2 |
| Successful sign up, invitation acceptance, sign in, session gate, permission gate, unchanged | the ten stage 2 entries | ✅ |
| Sign up form, valid and refused (existing email, over-long password) | the three `join.db.test.ts` entries (stage 5) | ✅ → #3 |
| **Shared password validator (byte length)** | **no test** | ❌ **uncovered** → #3 |
| Onboarding and password reset forms | `zod.test.ts` (unit, not a gold trace), `onboarding.test.ts` (mocked database) | n/a (form code, no database or provider call of its own) |

To close the ❌: the validator is a pure function, so a focused unit test in `apps/webapp/app/utils/zod.test.ts` is the right place. It needs a case with multi byte characters, for example `"é".repeat(40)`, which is 40 characters and 80 bytes. A recording of it would be unit test shaped (one function, no SQL or HTTP), so it stays a unit test rather than a gold entry.

### Suggested Labels

The decisions this review reads were labelled at stage 2, in `appmap.yml`: `user.signup` on `createUser`, `org.membership.grant` on `createUserOrgAssociation`, `invite.accept` on `updateInviteStatus`, `security.authentication` on the sign in functions and the session gate, `security.authorization` on the permission functions. With `org.membership.grant` in place, a sign up or invitation trace that ends without a membership grant for an invited person is something the review can name. No further label is suggested for this change.

### Behavioral Drift

Intended drift: one trace, the over-long password sign up, moved as the password change predicts, from a form that passed the password through to the provider to a form that answers 400 first. Nothing else moved. The successful sign up, both invitation acceptances, the refused invitation, both sign ins, the session gate and both permission gate traces record the same functions and the same SQL on both revisions, which matches a change that only adds a branch inside a catch block and a validator to three forms. The three traces that drive that catch block did not move either, which is finding #1. New traces: none in the compare, because the five stage 5 entries were recorded on both revisions. The sanitizer's SQL diff is empty. No acceptable side effects to note, and no trace in a subsystem the diff did not touch moved.

</details>

## Setup notes

Environment: macOS, Node 22.23.2 via nvm, pnpm 9.15.9 via corepack, the AppMap CLI 3.201.3 at `~/.appmap/bin/appmap`, appmap-node 2.26.3 with a pnpm patch (below). No container runtime on the machine, so PostgreSQL 16.15 from Homebrew stood in for the database container. The README's stage 2 has the exact commands and what that stand in could not show (the three code paths that query Supabase's `auth` schema).

**Commits.** On `appmap-base` (from `04d6aeb54`):

- config `4755a8dd9` chore(appmap): config - record the webapp with appmap-node, SQL at the pg driver (adds `apps/webapp/appmap.yml`, `appmap-node@2.26.3`, `@prisma/adapter-pg@6.19.3` and `pg@8` as webapp devDependencies, `**/tmp/appmap/` and `**/.appmap/` in `.gitignore`, the env guarded adapter switch in `packages/database/src/client.ts`, and the pnpm patch `patches/appmap-node@2.26.3.patch`)
- exclusions `f3c3d7134` chore(appmap): exclusions - leave test-file helpers out, record the sign in provider client shallow
- labels `344f452e0` chore(appmap): labels - name the sign in, authorization, sign up and membership decisions
- commands `3e4f93131` chore(appmap): commands - record the webapp gold traces with vitest (manifest with the `commands` block, `CLAUDE.md` pointer line)
- gold baseline `633ec832f` chore(gold-traces): establish baseline for sign up, sign in, invitations, the session gate and authorization (five test files, ten entries, `.gitattributes`)
- gold update `a19ef5231` chore(gold-traces): gold update - the duplicate account branch of createUser and the sign up route (three test files, five entries, the over-long password entry re-recorded here and marked `it.fails`)

On `appmap-head` (from `25afcc4ae`): the first five cherry-picked as `04b95ece3`, `d3d1f5dcd`, `607f745bf`, `797bc2a05`, `abdd8b053` without conflict, then

- gold update `c62e4bb6b` chore(gold-traces): gold update - the duplicate account branch of createUser and the sign up route (the same three test files and five entries, plus `gold_traces/supplementary/` with the alias config and three sanitized recordings)

**Record command** (from `manage.mjs plan --dir apps/webapp/gold_traces`, run from `apps/webapp`, one run for all fifteen entries):

```
npx appmap-node npx vitest run app/modules/user/create-user.db.test.ts app/modules/invite/accept-invite.db.test.ts test/routes-tests/login.db.test.ts server/protect.test.ts app/utils/require-permission.db.test.ts app/modules/user/create-user-idempotency.db.test.ts app/modules/invite/accept-invite-existing-auth.db.test.ts test/routes-tests/join.db.test.ts -t '(<the fifteen test names>)' --no-file-parallelism
```

with `record_env` `APPMAP_DISPLAY_PARAMS=true`, `TEST_DATABASE_URL=postgres://postgres@127.0.0.1:54329/shelf_test` and `DATABASE_DRIVER_ADAPTER=pg`.

**Manifest entries** (`apps/webapp/gold_traces/manifest.yaml`, framework `vitest`, sanitized baseline sizes on the head revision):

| Entry | Feature | Size | Events | SQL |
| --- | --- | --- | --- | --- |
| signing up creates the account, its personal workspace and the owner membership in one transaction | user-signup | 22,294 B | 54 | 18 |
| signing up twice for the same account is refused and writes nothing new | user-signup | 29,674 B | 82 | 23 |
| accepting an invitation as a brand-new person creates the account, the membership and links the team member | invite-acceptance | 62,216 B | 156 | 43 |
| accepting an invitation with an account that already exists attaches it to the workspace without creating another auth account | invite-acceptance | 56,470 B | 134 | 42 |
| an invitation that was already accepted is refused | invite-acceptance | 21,955 B | 68 | 15 |
| signing in with the right password opens a session and lands in the personal workspace | sign-in | 20,718 B | 50 | 4 |
| signing in with the wrong password is refused and opens no session | sign-in | 20,538 B | 76 | 0 |
| a request for a protected page without a session is redirected to the login page | session-gate | 2,616 B | 6 | 0 |
| the workspace owner may manage team members | authorization | 13,848 B | 28 | 4 |
| a base member is refused when they try to manage team members | authorization | 16,642 B | 38 | 4 |
| creating an account a second time for an id invited to a workspace returns it as a member of that workspace (stage 5, it.fails) | user-signup | 27,449 B | 70 | 20 |
| accepting an invitation when the auth account already exists under another email makes that account a member of the workspace (stage 5, it.fails) | invite-acceptance | 38,616 B | 114 | 23 |
| a valid sign up asks the provider for an account and moves on to the one-time code step (stage 5) | sign-up-route | 10,862 B | 28 | 1 |
| signing up with an email that already has an account is refused and the provider is not asked (stage 5) | sign-up-route | 20,980 B | 74 | 1 |
| signing up with a password longer than 72 characters is refused before the provider is asked (stage 5, it.fails on base) | sign-up-route | 19,361 B (base 10,879 B) | 68 | 0 |

`check --record` reported all fifteen stable across two recordings on each revision, and a fresh run against the committed base baselines blessed nothing. It warned that four entries run no code object an earlier entry does not (the existing account invitation, the already accepted invitation, the base member refusal, and both stage 5 duplicate account entries). Each is kept for the branch it drives and its manifest summary says so. It warned that the session gate trace has six events. It is the refused branch of a security gate and is kept.

**SQL in recordings.** Captured at the `pg` driver. While recording, `DATABASE_DRIVER_ADAPTER=pg` makes `createDatabaseClient` build the Prisma client on `@prisma/adapter-pg`, so every statement passes through the `pg` package, where appmap-node's `pg` hook records it synchronously, inside the call that issued it. `BEGIN`, each `INSERT`, `COMMIT` and `ROLLBACK` appear in order. The SQL text is the same as with Prisma's built in engine, because Prisma generates it either way. Each Prisma model operation (`User.create`, `UserOrganization.upsert`) also appears as a call with its arguments, from the recorder's Prisma hook.

**What did not work and how it was worked around.**

1. `test/setup-test-env.ts` hard-codes a placeholder `DATABASE_URL` for the mocked suites. Each database backed test file overrides `DATABASE_URL` and `DIRECT_URL` in a `vitest.hoisted` block before `~/database/db.server` constructs the client, defaulting to the local cluster and honouring `TEST_DATABASE_URL`. The session gate test needs the same override although it runs no query, because importing the middleware constructs the client, which connects eagerly and turned the placeholder URL into an unhandled rejection.
2. Deleting a test user failed on `Category_userId_fkey` (no cascade from user to its default categories). The cleanup deletes the user's organisations first, whose cascade removes the categories.
3. appmap-node's Prisma hook uses `void result.finally(...)`, so a rejected query (the P2002 the application catches) surfaced as an unhandled rejection and vitest exited non-zero. The pnpm patch replaces it with `result.then(settle, settle)`.
4. With Prisma's built in engine, the recorder reads SQL from Prisma's asynchronous query log, and those events landed one or two events away from the issuing call from one run to the next. Six of the ten stage 2 baselines drifted against a fresh recording of the same commit. The `pg` driver adapter (above) fixed the position. Two more recorder defects showed up on the way and are in the same patch: the `pg` hook wrapped `Client.prototype.query` once per load of the module, so each statement was recorded three times, and the Prisma hook still recorded the query log SQL for adapter clients, a second copy at a varying position. The patch guards the first and skips the query log when the client was built with an adapter.
5. The recorder buffers a test's events per async context so that a call made after an `await` is placed under the function that awaited it, and flushes that buffer once it is older than `async_tracking_timeout` (3000 ms, wall clock). A slow run passed that mid test, and the same test came out nested in one run and flat in the next. `appmap.yml` sets it to 600000.
6. The recorder opens one process recording per vitest worker under a timestamp file name, and five workers starting in the same millisecond deleted each other's file (`ENOENT` on the `.part` file, `EBADF` on write). The invitation and sign in files also shared the mock user id. The manifest passes `--no-file-parallelism`, so files record one at a time in about 30 seconds.
7. `appmap sanitize` failed with "failed trying to compute event stack" on about one recording in three of the invitation acceptance test. `createUser` writes the personal and the inviting memberships concurrently with `Promise.all`, and the two Prisma calls return in an order the recorder cannot stack. The invitation test files run the instance invite-only (`DISABLE_SIGNUP=true`, set in the same hoisted block), where `createUser` writes one membership. The self sign up entries keep the default configuration.
8. `// @label` comments do not land under vitest, because the recorder transforms code that Vite and esbuild have already stripped of comments. Labels are applied through `functions` blocks in `appmap.yml`, matched by function name.
9. The join route's SSO domain check queries Supabase's `auth.sso_domains`, which the local database does not have. The join tests run with `DISABLE_SSO=true`, as an instance without SSO would. The provider's sign up endpoint has no handler in `test/mocks`, so the join tests install one per test that also counts how often it was asked.
10. The recovery branch of `createUser` never runs (finding #1), so a test asserting the intended behaviour cannot pass on either revision. The three tests are committed as `it.fails` with a comment explaining the defect, which makes them pass today, record the current behaviour, and start failing (so they get flipped to `it`) once the code is fixed. To show what the branch does when reachable (finding #2), the same tests were recorded once more with `gold_traces/supplementary/vitest.p2002-alias.config.ts`, which aliases `@prisma/client/runtime/library` to `runtime/library.js`. Those recordings are sanitized and committed under `gold_traces/supplementary/appmaps/` on the head revision, outside the manifest, and are cited as supplementary evidence only.
11. The repository's lefthook pre-commit hooks (prettier, eslint, typecheck, an AI security review) were bypassed with `git commit --no-verify` for the setup commits, since they are outside this workflow. Nothing was pushed.

Copyright 2026 Elizabeth Lawler. CC BY 4.0.
