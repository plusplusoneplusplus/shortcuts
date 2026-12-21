# Dashboard: Repos, Projects and Remote Servers

## What the lists show

`ReposContext` merges local repos with those of every online remote server. Clones of one upstream repo are grouped by canonical origin. Virtual entries (Global, My Work, projects) are not Git repos and are recognized by their id.

## Projects

A project is a repo group on one server (id prefix `group-`). Users always see the word "project". Its members belong to that same server, and a project may have none.

- Chats get the members as context: writable and read-only roots, instructions, files and settings.
- Project-level Git, search and explorer views act on one member at a time and keep both the project and the member in the route.
- An optional policy allows only one project to write to a repo (`features.repoGroupExclusiveWriter`).

## Routing calls

**Every call about a workspace or chat goes to the server that owns it.** Remote ids look like local ids, so a misrouted call returns "not found" or, worse, writes to the wrong machine.

- In React use `useCocClient(ref)`. Elsewhere use `getCocClientForWorkspace(id)`.
- Never use the default client, `fetchApi` or a relative URL for workspace data.
- `repos/cloneRegistry.ts` maps clone keys to servers. A clone key (`remote:<server>:<workspace>`) identifies a selection when two servers share a workspace id.
- An unresolved remote owner fails visibly. It never falls through to the local server.
- Pass the owner along with every file, diff, tab, draft and cache key that can outlive the current selection.
- Drop replies that arrive after the owner or selection changed.

Viewers on another machine reach remotes through the page server's `/remote/<endpoint>` relay, never through its loopback ports.

Feature availability comes from the owning server's flags. An older remote may lack an RPC; hide the action or say so.
