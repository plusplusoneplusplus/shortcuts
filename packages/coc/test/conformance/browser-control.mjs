/**
 * Loaded into the Node server that coc-server starts (`NODE_OPTIONS=--import`):
 * runs an agent's commands in the server's own browser. Takes
 * `{ args, stopAfter? }` (or `{ closeChat }`, or `{ app }` for its `app_preview` tool) as a POST body on the port it writes to
 * COC_BROWSER_CONTROL and answers `{ value }` or `{ error }`; `stopAfter`
 * stops the command after that many ms.
 */
import * as fs from 'node:fs';
import * as http from 'node:http';
import { FrontServerBrowser } from '../../dist/server/server-browser/front-server-browser.js';
import { ServerBrowserRuntime } from '../../dist/server/server-browser/server-browser-runtime.js';
import { ProcessWebSocketServer } from '../../dist/server/streaming/websocket.js';

let browser;
const { follow } = FrontServerBrowser.prototype;
FrontServerBrowser.prototype.follow = function (...args) {
    browser = this;
    return follow.apply(this, args);
};

// The server listens for Git changes on it once, while it starts.
const { onGitChanged } = ProcessWebSocketServer.prototype;
ProcessWebSocketServer.prototype.onGitChanged = function (listener) {
    onGitChanged.call(this, listener);
    const server = http.createServer(async (req, res) => {
        let body = '';
        for await (const chunk of req) {body += chunk;}
        const { args, stopAfter, closeChat, app } = JSON.parse(body);
        const run = async () => {
            if (closeChat) {return browser.closeChat(...closeChat);}
            if (app) {return new ServerBrowserRuntime(this.browserControl, browser, () => true).runApp(...app);}
            if (stopAfter !== undefined) {
                const stop = new AbortController();
                args[4] = stop.signal;
                setTimeout(() => stop.abort(new Error('stopped by the user')), stopAfter);
            }
            return new ServerBrowserRuntime(this.browserControl, browser, () => true).execute(...args.map(arg => arg ?? undefined));
        };
        const answer = await run().then(value => ({ value }), error => ({ error: error.message }));
        res.end(JSON.stringify(answer));
    });
    server.listen(0, '127.0.0.1', () => fs.writeFileSync(process.env.COC_BROWSER_CONTROL, String(server.address().port)));
    server.unref();
};
