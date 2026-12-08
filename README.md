# shelf gold trace examples

<!-- cover:start -->
## The issues in this repository

Each issue has its own folder with its own README and `reproduce.sh`. Pick one, open its folder, and follow "Reproduce it". The pictures are drawn from the recordings in that folder.

### [Shelf: The user who signed up and found nothing there](controls/shelf-idempotent-create-user-drops-membership/)

Shelf is an asset-tracking app with team workspaces. The change made account creation tolerate a second attempt for the same person: if the database says the account already exists, it looks the account up and returns it. For someone accepting an invitation, the step that rolled back was the one that made them a member of the inviting workspace, and the new path never writes it again. They sign in and belong to nothing. A second finding: the error class it checks for is imported from a different module than the one the server throws, so the new branch never matches in production. **Data integrity, access, SQL.** Control case: HEAD introduced the defect.

[![What goes wrong](controls/shelf-idempotent-create-user-drops-membership/diagrams/issue-flow.svg)](controls/shelf-idempotent-create-user-drops-membership/)

<details><summary>Show the before and after traces</summary>

**First attempt, then a second for the same invited id** (HEAD `25afcc4ae`): the first `createUser` writes the account and its workspace membership (`createUserOrgAssociation`, `INSERT UserOrganization`). The second hits the unique constraint, the new branch looks the account up with `findUnique` and returns it, and no membership is written for the inviting workspace.

![sequence-second-attempt](controls/shelf-idempotent-create-user-drops-membership/diagrams/sequence-second-attempt.png)

</details>

Reproduce: [controls/shelf-idempotent-create-user-drops-membership/](controls/shelf-idempotent-create-user-drops-membership/) (see its README).
<!-- cover:end -->

AppMap gold trace review cases for shelf: each case folder holds the setup files Devin wrote (appmap.yml, the gold trace manifest, focused tests, setup scripts), the recordings, the review, and a `reproduce.sh` that rebuilds it.

How every case is built is in [PROTOCOL.md](PROTOCOL.md). Folder layout is the same as the original `evlawler/goldtrace-examples` repository, so relative paths in the scripts still work.

## Cases

- [`controls/shelf-idempotent-create-user-drops-membership`](controls/shelf-idempotent-create-user-drops-membership) — from `main`

Copied from `evlawler/goldtrace-examples` on 2026-11-23. That repository is unchanged and still holds the full history and Devin's original branches.
