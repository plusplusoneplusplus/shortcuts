import { joinSession, createCanvas } from '@github/copilot-sdk/extension';
import { createToolScriptBridge } from '@coc/canvas-extension-tools';
import { existsSync } from 'node:fs';

let session;
let bridge;
session = await joinSession({ canvases: [createCanvas({
    id: 'scripts', displayName: 'Scripts', description: 'CoC script bridge test fixture',
    open: () => ({ title: 'Scripts', url: 'http://127.0.0.1:1234/' }),
    actions: [
        { name: 'run', async handler(ctx) {
            const api = await (bridge ??= createToolScriptBridge(session, { tools: ['execute_kusto_query'] }));
            const controller = new AbortController();
            // Actions on one instance run one at a time, so the test cannot send a
            // cancel action while this runs; it creates this file instead.
            const timer = ctx.input.cancelWhenFileExists === undefined ? undefined
                : setInterval(() => { if (existsSync(ctx.input.cancelWhenFileExists)) controller.abort(); }, 10);
            try { return await api.runScript(ctx.input.code, { state: ctx.input.state, signal: controller.signal }); }
            finally { clearInterval(timer); }
        } },
        { name: 'raw', async handler(ctx) {
            try { return await session.connection.sendRequest(ctx.input.method, ctx.input.params); }
            catch (error) { return { rpcError: error.code, message: error.message }; }
        } },
    ],
})] });
