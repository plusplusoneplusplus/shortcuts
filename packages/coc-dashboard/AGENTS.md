# packages/coc-dashboard

Follow [root instructions](../../AGENTS.md) and [coc rules](../coc/AGENTS.md). Load [coc-knowledge](../../.github/skills/coc-knowledge/SKILL.md) and the matching `references/spa/` file before editing. Paths are package-relative.

Private React dashboard served by the CoC server.

- `src/` is browser code. It imports only its own folder, `@plusplusoneplusplus/coc-client`, `monaco-kit` and the tiptap packages; `npm run lint:boundaries` enforces this. Code the server also needs belongs in `coc-client`.
- `npm run build -w packages/coc-dashboard` bundles `src/entry.tsx` with `scripts/build.mjs` into `dist/` (bundle, CSS, workers, canvas vendor). `packages/coc` builds it first and copies `dist/` into its own `dist/server/spa/client/dist`; at dev time the server serves this package's `dist/` directly (`DASHBOARD_DIST_DIR`).
- `npm run test:run -w packages/coc-dashboard -- test/react/<test>.test.tsx`. `test/node/**` runs in Node; everything else runs in jsdom.
- `npm run typecheck -w packages/coc-dashboard`.
