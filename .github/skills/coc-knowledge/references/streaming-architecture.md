# Streaming and Real-Time

| Channel | Carries |
|---------|---------|
| RPC (`/rpc`) | Commands and reads |
| `EventService.Watch` | Live chat output, chat lists, projects, messages, files, notifications |
| WebSocket (`/ws`) | Dashboard-wide change events, desktop browser control, discovery |
| WebSocket (`/ws/browser`) | One chat's server browser: tab list, page pictures, mouse and keyboard, commenting on the page, and the chat's running app with its output |

## Watch

One stream multiplexes up to 32 subscriptions, each with a client-chosen id. It sends a heartbeat at least every 15 seconds, and one subscription can end without closing the others.

A chat subscription starts with a snapshot (the latest page of turns, running turn, pending questions, background tasks), then sends deltas. Clients reconcile from the snapshot after a reconnect, so missed events need no replay. Token output goes only to clients watching that chat.

The dashboard runs Watch over a WebSocket (`/ws/rpc`) so that open tabs do not use up the browser's HTTP connections, and falls back to HTTP streaming. `api/pageWatch.ts` shares the connections per server and drops them for hidden pages.

## WebSocket events

`ProcessWebSocketServer` (`streaming/websocket.ts`) broadcasts lightweight events such as process, queue, Git, notes, tasks, config and topology changes. Payloads say what changed; clients refetch details. File changes come from one native watch service shared by the whole server.

The dashboard opens `/ws` to its own server and to each online remote server. Feature listeners use Watch `changes` subscriptions (`hooks/useServerChanges.ts`) instead of opening sockets.

## Rules

- Persist before announcing.
- Every live view must recover through a snapshot or refetch, not by assuming that each event arrived.
- Check workspace ownership before opening a stream.
- Bind request and reply frames to the socket that sent them, with a deadline.
- Cross-origin REST and WebSocket access is limited to loopback origins; the server never sends a wildcard CORS header.
- A turn that ends with background tasks running stays "waiting" until they finish.
