/**
 * Loaded into the Node server that coc-server starts (`NODE_OPTIONS=--import`):
 * makes the calls an agent's turn makes on the server's page sockets. Takes
 * `{ on, call, args, stopAfter? }` as a POST body on the port it writes to
 * COC_PAGE_CONTROL and answers `{ value }` or `{ error }`; `stopAfter` stops
 * the call after that many ms.
 */
import * as fs from 'node:fs';
import * as http from 'node:http';
import { ProcessWebSocketServer } from '../../dist/server/streaming/websocket.js';

// The server listens for Git changes on it once, while it starts.
const { onGitChanged } = ProcessWebSocketServer.prototype;
ProcessWebSocketServer.prototype.onGitChanged = function (listener) {
    onGitChanged.call(this, listener);
    const server = http.createServer(async (req, res) => {
        let body = '';
        for await (const chunk of req) {body += chunk;}
        const { on, call, args, stopAfter } = JSON.parse(body);
        const target = on ? this[on] : this;
        const signalAt = { execute: 4, listWorkspaces: 1, searchChats: 2 }[call];
        if (stopAfter !== undefined) {
            const stop = new AbortController();
            args[signalAt] = stop.signal;
            setTimeout(() => stop.abort(new Error('stopped by the user')), stopAfter);
        }
        const answer = await Promise.resolve().then(() => target[call](...args.map(arg => arg ?? undefined)))
            .then(value => ({ value }), error => ({ error: error.message }));
        res.end(JSON.stringify(answer));
    });
    server.listen(0, '127.0.0.1', () => fs.writeFileSync(process.env.COC_PAGE_CONTROL, String(server.address().port)));
    server.unref();
};
