/// <reference types="vitest" />
/**
 * Supplementary recording config. NOT part of the gold set.
 *
 * `createUser` recognises a duplicate account by testing the error against
 * `PrismaClientKnownRequestError` imported from `@prisma/client/runtime/library`.
 * Under ESM that specifier resolves to `runtime/library.mjs`, while the
 * generated client throws the class from `runtime/library.js`, so the test is
 * false and the recovery branch never runs. This config aliases the specifier
 * to the `.js` copy so the branch becomes reachable, in order to record what
 * it does when it runs. The application as shipped does not behave this way.
 *
 * Run from apps/webapp:
 *   DATABASE_DRIVER_ADAPTER=pg APPMAP_DISPLAY_PARAMS=true npx appmap-node npx vitest run \
 *     --config gold_traces/supplementary/vitest.p2002-alias.config.ts \
 *     app/modules/user/create-user-idempotency.db.test.ts \
 *     app/modules/invite/accept-invite-existing-auth.db.test.ts
 */
import { mergeConfig } from "vite";
import base from "../../vitest.config";

export default mergeConfig(base, {
  resolve: {
    alias: [
      {
        find: /^@prisma\/client\/runtime\/library$/,
        replacement: "@prisma/client/runtime/library.js",
      },
    ],
  },
});
