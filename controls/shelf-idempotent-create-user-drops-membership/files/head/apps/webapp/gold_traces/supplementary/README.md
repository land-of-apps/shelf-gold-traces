# Supplementary recordings (not gold traces)

The three recordings here were made with `vitest.p2002-alias.config.ts`, which
aliases `@prisma/client/runtime/library` to its `.js` copy so that the duplicate
account branch in `createUser` becomes reachable. The application as shipped does
not resolve the import that way, so these recordings show what the branch does
when it runs, not what the application does. They are sanitized like the gold
traces and are cited as supplementary evidence in the review. The manifest does
not list them and the engine does not compare them.
