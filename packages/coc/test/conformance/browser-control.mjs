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
import { ServerBrowser } from '../../dist/server/server-browser/server-browser.js';
import { ServerBrowserRuntime } from '../../dist/server/server-browser/server-browser-runtime.js';
import { ProcessWebSocketServer } from '../../dist/server/streaming/websocket.js';

let browser;
for (const [type, call] of [[ServerBrowser, 'onChange'], [FrontServerBrowser, 'follow']]) {
    const original = type.prototype[call];
    type.prototype[call] = function (...args) {
        browser = this;
        return original.apply(this, args);
    };
}

const { attachConnectionHandler } = ProcessWebSocketServer.prototype;
ProcessWebSocketServer.prototype.attachConnectionHandler = function () {
    attachConnectionHandler.call(this);
    const server = http.createServer(async (req, res) => {
        let body = '';
        for await (const chunk of req) {body += chunk;}
        const { args, stopAfter, closeChat, app } = JSON.parse(body);
        const run = async () => {
            if (closeChat) {return browser instanceof FrontServerBrowser ? browser.closeChat(...closeChat) : browser.closeChat(JSON.stringify(closeChat));}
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
