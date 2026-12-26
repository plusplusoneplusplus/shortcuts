# coc-dashboard

The React dashboard served by the CoC server. Follow the [root guidance](../../AGENTS.md) and read the matching [`references/spa/`](../../.github/skills/coc-knowledge/references/spa/shell.md) page before editing.

- `src/` is browser code. It may import `coc-api`, `coc-shared`, `monaco-kit` and the Tiptap packages only.
- Every workspace or chat call goes to the owning server; see [routing calls](../../.github/skills/coc-knowledge/references/spa/remote-shell.md#routing-calls).
- Never send a viewer on another machine to a loopback address. Use the server's relay.
- Clear a draft only after the server accepts it, and only the text and attachments that were sent. Keep newer edits.
- Links to chats and threads must keep working when their sandbox is hidden, closed or on another server. Open those read-only.
- Write colors by name (`text-ink`, `dark:border-line-dark`, `bg-accent`), as listed in `tailwind.config.js`, not as hex values. When two color classes for the same thing can meet on one element, let only one apply: which one wins depends on their names, not on their order in the code.
- UI text lives in `src/i18n/locales/<language>/<area>.json`, never in the layout. Read it with `tr('area.key', vars)` or `<Tr>`, and format dates and numbers with `locale`. Add every key to each language. Lint rejects raw text in JSX. Never translate prompts or other text sent to the server.
- Use the shared formatters for times, stages and statuses so that all surfaces agree.
- Keep server data fresh with `startLiveRead` (`src/react/api/liveRead.ts`), not a polling `setInterval`. It skips reads while the page is hidden; hand-write a timer only for clock ticks or polls that must run while hidden.
- Close menus and popovers with `useDismiss` (`src/react/hooks/ui/useDismiss.ts`), not your own `mousedown` listeners. Use `RowMenuButton` for row menus and `ContextMenu` for right-click menus.
- In tests, client hook mocks must return the same object on each render, or effects restart in a loop.

```bash
npm run build -w packages/coc-dashboard
npm run typecheck -w packages/coc-dashboard
npm run test:run -w packages/coc-dashboard -- test/react/<name>.test.tsx
```

`test/node/` runs in Node; everything else runs in jsdom.
