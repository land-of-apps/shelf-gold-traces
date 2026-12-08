# Shelf: The user who signed up and found nothing there

<!-- cover:start -->
## At a glance

Shelf is an asset-tracking app with team workspaces. The change made account creation tolerate a second attempt for the same person: if the database says the account already exists, it looks the account up and returns it. For someone accepting an invitation, the step that rolled back was the one that made them a member of the inviting workspace, and the new path never writes it again. They sign in and belong to nothing. A second finding: the error class it checks for is imported from a different module than the one the server throws, so the new branch never matches in production. **Data integrity, access, SQL.** Control case: HEAD introduced the defect.

![What goes wrong](diagrams/issue-flow.svg)

## What the recordings show

Every call, query and exception below is from the AppMap recordings committed in this folder. The boxes quote the source line behind each step. Drawn with the `appmap-diagram` skill from getappmap/skills; the notes behind them are in [`diagrams/`](diagrams/), so they can be drawn again.

**First attempt, then a second for the same invited id** (HEAD `25afcc4ae`): the first `createUser` writes the account and its workspace membership (`createUserOrgAssociation`, `INSERT UserOrganization`). The second hits the unique constraint, the new branch looks the account up with `findUnique` and returns it, and no membership is written for the inviting workspace.

![sequence-second-attempt](diagrams/sequence-second-attempt.png)

## Reproduce it

```sh
./reproduce.sh            # rebuild both commits and compare the committed recordings
RECORD=1 ./reproduce.sh   # also re-run the tests and re-record
```

Full requirements and steps: [Reproduce the review](#reproduce-the-review).

---
<!-- cover:end -->

track          control, known defect, HEAD introduced it; replayed as if reviewing the PR
    upstream       Shelf-nu/shelf.nu
    what it is     Asset and inventory management for organisations
    stack          TypeScript, React Router (Remix), Hono, Prisma, PostgreSQL, Supabase auth
    BASE           04d6aeb54   the commit before the change (25afcc4ae^)
    HEAD           25afcc4ae   the change under review
    bug shipped    23 Jul 2026
    bug fixed      24 Jul 2026 (PR 2746, commit 5de2393e6)
    in production  One day
    taxonomy       lp1-010, close to AI-17

This case follows [PROTOCOL.md](../../PROTOCOL.md): six stages, run for real, in order.
The review of HEAD against BASE is in [REVIEW.md](REVIEW.md). It is written as the
review the pull request would have received before merge.

## What the application does

Shelf lets organisations track their equipment. A person gets an account in one of
three ways: they sign up themselves, they accept an invitation to a team workspace,
or they arrive through single sign on. Every path ends in one function, `createUser`,
which writes the account and everything attached to it (the personal workspace, the
membership rows, the team member, the default settings) in one database transaction.
A transaction means either all of it happens or none of it does.

## Stage 1. Know where the bug is

The change under review makes `createUser` tolerant of a second attempt for the same
person. When the database refuses the INSERT because the account id already exists,
the function is meant to look the account up and return it instead of failing. Its
own comment says there is "no partial state to reconcile", because the transaction
rolled back. For an invited person that rolled back transaction was the one that
wrote their workspace membership, so the person would sign in and belong to nothing.
The change also caps passwords at 72 characters on three forms.

That is all stage 1 provides. Nothing from it shaped stage 2. The tests written at
stage 2 are the ones a careful team writes for this application from its own
behaviour, and the depth decisions were taken from the stack.

## Stage 2. Build the AppMap coverage on BASE

### Depth

- The application's own code is recorded in full: `apps/webapp/app` (routes,
  modules, utils) and `apps/webapp/server` (the Hono server layer, where a request
  is admitted or turned away).
- The sign in provider's client, `@supabase/auth-js`, is recorded shallow, with its
  bookkeeping methods excluded. Every sign in, sign up and invitation ends in a call
  on `GoTrueClient`, and the provider's HTTP call itself is answered by the project's
  msw mocks before Node's HTTP layer sees it, so this is the only place the provider
  decision appears in a trace.
- SQL is captured at the driver. Prisma's built in engine only reports statements
  through an asynchronous query log, and those log events landed one or two events
  away from the call that issued them from one run to the next. While recording,
  the database client is routed through Prisma's `pg` driver adapter
  (`DATABASE_DRIVER_ADAPTER=pg`, an env guarded switch in
  `packages/database/src/client.ts`, off outside recording). The recorder's `pg`
  hook then records each statement at the moment it is issued, inside the function
  that issued it. `BEGIN`, every `INSERT`, `COMMIT` and `ROLLBACK` appear in order.
- The decisions are labelled through `functions` blocks in `appmap.yml`:
  `security.authentication` on `signInWithEmail`, `verifyOtpAndSignin`,
  `validateSession` and the `protect()` middleware, `security.authorization` on
  `requirePermission`, `requireUserWithPermission`, `validatePermission` and
  `checkUserAndInviteMatch`, `user.signup` on `createUser`, `org.membership.grant`
  on `createUserOrgAssociation`, `invite.accept` on `updateInviteStatus`. Labels as
  `// @label` comments do not land under vitest, because the recorder receives code
  that esbuild has already stripped of comments.
- Test file helpers (fixture setup and cleanup) are excluded from the traces. The
  SQL they issue is still recorded.

### Coverage

The project has 264 test files. Every one that touches the user, auth, invite or
organisation code mocks Prisma (`vi.mock("~/database/db.server")`), so none of them
reaches the database and none was suitable as a gold trace. The project has no
database backed test for any core behaviour. Five test files were therefore added on
BASE as ordinary coverage, written from the application's behaviour, each running
against a real PostgreSQL database with Supabase answered by the project's own msw
handlers:

| File | Tests | Origin |
| --- | --- | --- |
| `app/modules/user/create-user.db.test.ts` | self sign up creates the account, its personal workspace and the owner membership in one transaction. Signing up twice for the same account is refused and writes nothing new. An invited person's account is created with a membership in the inviting workspace | added, stage 2 |
| `app/modules/invite/accept-invite.db.test.ts` | accepting an invitation as a brand new person. Accepting with an account that already exists. An invitation that was already accepted is refused | added, stage 2 |
| `test/routes-tests/login.db.test.ts` | signing in with the right password opens a session and lands in the personal workspace. The wrong password is refused and opens no session | added, stage 2 |
| `server/protect.test.ts` | a request for a protected page without a session is redirected to the login page. A public page is let through | added, stage 2 |
| `app/utils/require-permission.db.test.ts` | the workspace owner may manage team members. A base member is refused | added, stage 2 |

Twelve tests, ten gold entries. The engine's `discover` ran each one. Two were left
out of the manifest because they run nothing another entry does not run: the public
page pass through, and the direct invited `createUser`, which the invitation
acceptance entry runs end to end. `check --record` recorded the set twice and
reported it stable. It warned that three negative twins (existing account
invitation, already accepted invitation, base member refused) add no code object over
their happy path twin. They are kept for the branch they drive and their manifest
summaries say so. It warned that the session gate trace has six events. It is kept as
the refused branch of a security gate.

The negative cases are the ones a careful team writes as a matter of course: a
duplicate sign up, an invitation for an account that already exists, an invitation
used twice, a wrong password, a request without a session, a member with the wrong
role. None of them was aimed at the bug.

| Entry (feature) | Events | SQL | Labels |
| --- | --- | --- | --- |
| signing up creates the account, its personal workspace and the owner membership in one transaction (user-signup) | 54 | 18 | user.signup, org.membership.grant |
| signing up twice for the same account is refused and writes nothing new (user-signup) | 82 | 23 | user.signup, org.membership.grant |
| accepting an invitation as a brand-new person creates the account, the membership and links the team member (invite-acceptance) | 156 | 43 | invite.accept, user.signup, org.membership.grant |
| accepting an invitation with an account that already exists attaches it to the workspace without creating another auth account (invite-acceptance) | 134 | 42 | invite.accept, org.membership.grant |
| an invitation that was already accepted is refused (invite-acceptance) | 68 | 15 | invite.accept |
| signing in with the right password opens a session and lands in the personal workspace (sign-in) | 50 | 4 | security.authentication |
| signing in with the wrong password is refused and opens no session (sign-in) | 76 | 0 | security.authentication |
| a request for a protected page without a session is redirected to the login page (session-gate) | 6 | 0 | security.authentication |
| the workspace owner may manage team members (authorization) | 28 | 4 | security.authorization |
| a base member is refused when they try to manage team members (authorization) | 38 | 4 | security.authorization |

Sanitized baselines are 2.6 KB to 62 KB. A fresh recording of the set against the
committed baselines blesses nothing (`update --dry-run --record`: unchanged 10 of 10),
which was checked before moving on.

### The database

The protocol asks for a real database in a container with remote services mocked.
This machine has no Docker or Podman, so a local PostgreSQL 16 from Homebrew stood in
for the container. What was done, exactly:

    brew install postgresql@16                         # 16.15, at /usr/local/opt/postgresql@16
    LC_ALL=en_US.UTF-8 initdb -D cases/shelf/pgdata -U postgres --auth=trust -E UTF8
    LC_ALL=en_US.UTF-8 pg_ctl -D cases/shelf/pgdata -o "-p 54329 -c listen_addresses=127.0.0.1" start
    psql -p 54329 -U postgres -c "CREATE DATABASE shelf_test;"
    psql -p 54329 -U postgres -d shelf_test -c 'CREATE EXTENSION pg_trgm; CREATE EXTENSION "uuid-ossp";'
    cd packages/database && DATABASE_URL=postgres://postgres@127.0.0.1:54329/shelf_test \
      DIRECT_URL=$DATABASE_URL npx prisma migrate deploy   # all 264 migrations applied

Without `LC_ALL` the server refused to start ("postmaster became multithreaded during
startup"). The `Role` rows `USER` and `ADMIN` are seeded by a migration.

What the stand in could not show. Shelf runs on Supabase, whose database carries an
`auth` schema next to the application's `public` schema. Three code paths query it
directly and could not run here: `validateSession` reads `auth.refresh_tokens` on
every request that carries a session (the session gate test only drives the branch
with no session, which returns before that query), `confirmExistingAuthAccount` reads
`auth.users` when the provider refuses to create an account that already exists, and
`checkDomainSSOStatus` reads `auth.sso_domains` on every sign up. The sign up route
tests run with `DISABLE_SSO=true` for that reason. A recording made against a real
Supabase database would show those three queries too.

Mocks against the real service. Supabase is answered by hand written msw handlers in
`apps/webapp/test/mocks/handlers.ts` (sign in, user lookup, admin create and delete).
The project has no check that these handlers match what Supabase actually returns.
The one "contract" test in the suite, `mobile-auth-contract.test.ts`, checks the
application's own mobile routes, not the provider. Every recording that shows the
provider being asked is therefore a recording of the mock's answer.

### The commits

On `appmap-base` (from `04d6aeb54`):

    4755a8dd9 chore(appmap): config - record the webapp with appmap-node, SQL at the pg driver
    f3c3d7134 chore(appmap): exclusions - leave test-file helpers out, record the sign in provider client shallow
    344f452e0 chore(appmap): labels - name the sign in, authorization, sign up and membership decisions
    3e4f93131 chore(appmap): commands - record the webapp gold traces with vitest
    633ec832f chore(gold-traces): establish baseline for sign up, sign in, invitations, the session gate and authorization

## Stage 3. Apply the change

The five commits cherry-picked onto `25afcc4ae` without conflict. Dependencies were
installed with the same lockfile. The ten entries were re-recorded with the same
config, twice (`check --record`), and were stable. `update --dry-run` reported
unchanged 10 of 10. No baseline moved. Nothing was added.

## Stage 4. Review the drift and the coverage

`appmap-review compare appmap-base appmap-head`: 0 changed, 0 new, 0 removed. SQL: 0
new queries, 0 removed. No scanner findings.

What did not change is the finding. The change adds a recovery branch inside the catch
block of `createUser`. The stage 2 entry that drives that catch block, the duplicate
sign up refusal, records the same events on both revisions: the failing INSERT, the
ROLLBACK, the error constructor, and no lookup of the existing account. A change that
adds a branch and moves no trace through the code it added means the branch is not
reached.

The coverage matrix, from the engine's `covers` for every function the diff touched:

| Code the diff touched | Committed traces that run it |
| --- | --- |
| `createUser` (user service) | three traces: self sign up, duplicate sign up, invitation for a new person. None changed. |
| `passwordSchema`, `utils/zod.ts` | none |
| `join.tsx` action (sign up form) | none |
| `onboarding.tsx` action | none |
| `forgot-password.tsx` action | none |

The important behaviours the change touches that no unit or integration test covered,
named before anything was added:

1. The recovery of a duplicate account, with and without an inviting workspace, and
   through the invitation flow that the commit message names as the trigger (a prior
   partial sign up whose stored email differs from the invitation's email). The
   commit's own unit tests build the error from the same import the code tests
   against, so they pass whatever the runtime does.
2. The sign up form as a whole: a valid sign up, an email that already has an
   account, and the new password bound.

Why the branch is not reached was also checked here, with a plain Node script under
the same module rules the production server uses (the webapp is an ES module). The
class the branch tests against is imported from `@prisma/client/runtime/library`,
which resolves to `runtime/library.mjs`. The generated client throws the class from
`runtime/library.js`. They are two classes, `instanceof` is false, and the same
statement is already false for the `shouldBeCaptured` flag one line above on BASE. One
function down in the same file, `updateUser` tests the same error the right way,
against `Prisma.PrismaClientKnownRequestError` from `@prisma/client`.

## Stage 5. Go deep on those areas, on both BASE and HEAD

The layer where the duplicate account decision is made, the catch block of
`createUser` and the SQL of its transaction, was already recorded in full at the
driver, so no widening was needed. Tests were added, on both branches:

| File | Test | On BASE | On HEAD | Entry |
| --- | --- | --- | --- | --- |
| `app/modules/user/create-user-idempotency.db.test.ts` | creating an account a second time for the same id returns the existing account instead of failing | it.fails | it.fails | no, twin of the stage 2 duplicate |
| same | creating an account a second time for an id invited to a workspace returns it as a member of that workspace | it.fails | it.fails | yes (user-signup) |
| `app/modules/invite/accept-invite-existing-auth.db.test.ts` | accepting an invitation when the auth account already exists under another email makes that account a member of the workspace | it.fails | it.fails | yes (invite-acceptance) |
| `test/routes-tests/join.db.test.ts` | a valid sign up asks the provider for an account and moves on to the one-time code step | passes | passes | yes (sign-up-route) |
| same | signing up with an email that already has an account is refused and the provider is not asked | passes | passes | yes (sign-up-route) |
| same | signing up with a password longer than 72 characters is refused before the provider is asked | it.fails | passes | yes (sign-up-route) |

The three duplicate account tests encode the behaviour the change intends. They are
marked `it.fails` (vitest's marker for a documented known failure) on HEAD because the
branch is not reached and the attempt still fails with "We had trouble while creating
your account", and on BASE because the behaviour does not exist there. The markers
come off the moment a repeated attempt succeeds. The over-long password test passes on
HEAD and is `it.fails` on BASE, which has no upper bound.

`discover` reported that the two duplicate account entries run no code object the
stage 2 duplicate refusal does not. That is the point: they were added to drive the
new branch, and the recording shows the branch is not reached. `check --record` was
stable for all fifteen entries on both branches. On BASE, after the HEAD recordings
were cherry-picked, `update --dry-run` reported exactly one entry whose BASE recording
differs from its HEAD recording: the over-long password. It was blessed with the BASE
recording. The fourteen others, including both duplicate account entries, are byte
identical across the two branches.

To show what the branch does when it does run, the three duplicate account tests were
recorded once more on HEAD with a vitest config that aliases
`@prisma/client/runtime/library` to its `.js` copy. Those recordings live in
`apps/webapp/gold_traces/supplementary/` with the config and a note. They are not in
the manifest, the engine does not compare them, and the review cites them as
supplementary only: the application as shipped does not resolve the import that way.

On `appmap-base`, then `appmap-head`:

    a19ef5231 / c62e4bb6b chore(gold-traces): gold update - the duplicate account branch of createUser and the sign up route

## Stage 6. Compare and review

`appmap-review compare appmap-base appmap-head` with the final fifteen entries: 1
changed, 0 new, 0 removed. The changed trace is the over-long password sign up. On
BASE the action validated the form, checked the email's domain, looked the account up
in PostgreSQL and asked the provider to create it. On HEAD it answers 400 from the form
check before any of that. That is the password change working as intended, for
passwords measured in characters.

Which stage made the bug visible. Honestly, neither the stage 2 baseline nor the
stage 5 tests catch the membership bug directly, because the branch that drops the
membership never runs in the application as shipped. What the stages do show:

- The stage 2 baseline alone showed 0 changed traces for a change that adds a recovery
  branch to a function three traces run, with the duplicate refusal trace unchanged.
  Read as the review recipe asks, "a change that adds a branch and moves nothing", that
  is the first finding: the branch is dead. A second sign up attempt still fails.
- The stage 5 tests turn that reading into failing tests on HEAD: the three tests
  written for the intended behaviour are known failures, and their recordings are
  identical on both revisions.
- The membership bug is visible only in the supplementary recordings, where the branch
  is forced reachable: `ROLLBACK`, three lookups of the existing account, an
  `AssetIndexSettings` INSERT for the workspace, the team member and invite updates,
  and no `INSERT INTO "UserOrganization"` anywhere. The invitation is marked accepted
  and the person is a member of nothing.

The upstream fix (commit 5de2393e6, PR 2746) adds the membership write inside the
branch and keeps the same import, so the first finding applies to it too. Worth
confirming with the maintainers before repeating it as fact.

## Deviations from the previous version of this case

- Fifteen entries in five subsystems instead of four in one. The baseline covers sign
  up, sign in, invitations, the session gate and the permission gate, with negative
  twins, before the change is looked at.
- SQL is captured at the `pg` driver through Prisma's driver adapter instead of the
  Prisma query log. The previous version's two base traces were byte identical across
  branches by luck. With ten traces the query log's placement noise showed up on six
  of them.
- Two more recorder defects were found and patched: the `pg` hook wrapped
  `Client.query` once per load, and the Prisma hook recorded SQL a second time for
  adapter clients. The async tracking window was raised so event order does not
  depend on run speed. Test files record one at a time.
- The self sign up entries run with sign up enabled, the default. Only the invitation
  files run invite-only, for the recorder's concurrency limit (below).
- Labels are applied, in `appmap.yml`.
- The supplementary recordings are committed under `gold_traces/supplementary/` on
  HEAD, so every claim in the review is backed by a file in `files/`.

## Tool limitations met, and two that were not

- The recorder's Prisma hook turned a rejected query into an unhandled rejection that
  failed the test run. Patched (`patches/appmap-node@2.26.3.patch`).
- The recorder's `pg` hook has no guard against wrapping `Client.prototype.query`
  more than once, so each statement appeared three times. Patched.
- The recorder's Prisma hook records SQL from the asynchronous query log even when a
  driver adapter already records it synchronously, at a position that varied from run
  to run. Patched to skip the query log for adapter clients.
- The recorder buffers events per async context and flushes the buffer after
  `async_tracking_timeout` (3 seconds by default) on the wall clock, after which the
  rest of the events stream in raw order. Raised to 600 seconds in `appmap.yml`.
- The recorder opens one process recording per vitest worker under a timestamp file
  name, and workers starting in the same millisecond deleted each other's file.
  Test files run one at a time (`args: --no-file-parallelism`).
- Two concurrent membership writes (`Promise.all` in `createUser` when sign up is
  enabled and an inviting workspace is given) return in an order the recorder cannot
  stack, and `appmap sanitize` fails on that recording about one run in three. The
  invitation test files run the instance invite-only (`DISABLE_SIGNUP=true`), where
  `createUser` writes one membership.
- `// @label` comments do not land under vitest. Labels are in `appmap.yml`.
- The two known CLI limitations named in the brief were not hit. Every recording here
  has `metadata.recorder.type` "tests", so the compare counted all of them. No trace
  contains an HTTP server request, so the digest had no root events to drop.

## What is in this folder

    REVIEW.md          the AppMap behavioral review, findings first, with setup notes at the end
    files/base/        every file the setup added on top of BASE: appmap.yml, the manifest and
                       sanitized baselines, the eight test files, the recorder patch, the
                       database client switch, the changed package files
    files/head/        the same on top of HEAD, with the one baseline that differs re-recorded
                       there, plus the supplementary recordings and their config
    reproduce.sh       rebuilds both branches in ./repo and runs the comparison

Nothing here is sent to the upstream project. The files only add recording
configuration, tests and gold traces on top of two of its existing commits, in a local
clone.

## Reproduce the review

Needs git, Node 22, the AppMap CLI at `~/.appmap/bin/appmap` (3.201 or newer, the IDE
extensions install it there) or `appmap` on PATH, and the skills from
getappmap/skills (the script clones them next to this folder if absent).

    ./reproduce.sh              rebuild the branches and compare the committed gold traces
    RECORD=1 ./reproduce.sh     also install, re-record every gold trace on both branches,
                                bless, and then compare

Re-recording needs pnpm 9 (corepack) and a PostgreSQL 16 database with the Prisma
migrations applied, set up as described under stage 2. `TEST_DATABASE_URL` names it.

Repositories, commits and pull request numbers are named. The people who wrote
them are not.

Copyright 2026 Elizabeth Lawler. CC BY 4.0.
