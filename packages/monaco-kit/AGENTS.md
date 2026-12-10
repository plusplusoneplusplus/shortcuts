# monaco-kit

Follow [root guidance](../../AGENTS.md). Private workspace package with CoC-independent Monaco code; it must never import from CoC packages.

- `installMonaco(monaco, { getWorkerUrl? })` points `@monaco-editor/react` at the bundled Monaco, registers TLA+ and Lean, and sets worker URLs. Call once before any editor mounts.
- `workers.ts` (`./workers` subpath, no runtime imports) is the single worker list: hosts bundle `MONACO_WORKERS` and serve `monacoWorkerUrl(label)`. CoC's `packages/coc-dashboard/scripts/build.mjs` imports it from `src/` (Node type stripping).
- `CodeEditor` owns layout from its wrapper size (`automaticLayout` stays `false`), echo-safe controlled `value`, save, reveal, highlight, markers (`markerOwner`), `overlay`, and `onModelMount`. Host concerns (themes, LSP, selection actions) arrive through props.
- `monaco-editor`, `@monaco-editor/react`, and `react` are peer dependencies at the versions coc uses.
- The package is served from source: `main`/`exports` point at `src/*.ts`, so bundlers (esbuild, vitest) consume it with no build step and it has no `dist/`. `npm run build -w packages/monaco-kit` only type-checks; `npm run test:run -w packages/monaco-kit` runs its tests. Keep `workers.ts` free of imports and non-strippable TypeScript (enums, namespaces).
