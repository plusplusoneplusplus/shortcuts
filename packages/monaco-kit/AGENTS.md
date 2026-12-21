# monaco-kit

Shared Monaco setup with no CoC imports. Follow the [root guidance](../../AGENTS.md).

- Call `installMonaco` once before any editor mounts. `workers.ts` is the single list of workers to bundle.
- `CodeEditor` owns layout, controlled value, save, reveal and markers. Themes, language servers and selection actions come in through props.
- Monaco and React are peer dependencies.
- The package is served from source and has no `dist/`; its build only type-checks.
