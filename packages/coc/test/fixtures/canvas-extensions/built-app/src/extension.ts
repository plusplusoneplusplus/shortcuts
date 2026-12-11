import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Server } from 'node:http';
import { joinSession, createCanvas } from '@github/copilot-sdk/extension';
import manifest from './manifest.json';
import { startServer, type PageReport } from './server';

declare const __ENTRY_FORMAT__: string;

// A bundle has no stable module URL in CommonJS, so locate assets from whichever form exists.
const here = typeof __dirname === 'string' ? __dirname : path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.join(here, 'web');
const [declaration] = manifest.canvases;
const servers = new Map<string, Server>();
let lastReport: PageReport | undefined;
const waiters = new Set<(report: PageReport) => void>();

function report(value: PageReport): void {
    lastReport = value;
    for (const resolve of waiters) resolve(value);
    waiters.clear();
}

// No top-level await: the same source also builds to CommonJS.
const sessionReady = joinSession({
    canvases: [createCanvas({
        ...declaration,
        async open(ctx) {
            let server = servers.get(ctx.instanceId);
            if (!server) {
                server = await startServer(webRoot, report);
                servers.set(ctx.instanceId, server);
            }
            const { port } = server.address() as { port: number };
            // Dev servers such as Vite print localhost URLs; extensions often return them unchanged.
            return { title: 'Built app', url: `http://localhost:${port}/` };
        },
        actions: [
            {
                ...declaration.actions[0],
                async handler(ctx) {
                    const lazy = await import('./lazy');
                    const dep = await import('sample-esm-dep');
                    return {
                        entryFormat: __ENTRY_FORMAT__,
                        lazy: lazy.lazyLabel,
                        dependency: dep.greeting,
                        manifestCanvas: declaration.id,
                        workingDirectory: ctx.session?.workingDirectory ?? null,
                        workspacePath: (await sessionReady).workspacePath ?? null,
                    };
                },
            },
            {
                ...declaration.actions[1],
                handler: () => lastReport ?? new Promise<PageReport>(resolve => {
                    waiters.add(resolve);
                    setTimeout(() => resolve({ timedOut: true }), 15_000).unref();
                }),
            },
        ],
        async onClose(ctx) {
            const server = servers.get(ctx.instanceId);
            servers.delete(ctx.instanceId);
            await new Promise<void>(resolve => server ? server.close(() => resolve()) : resolve());
        },
    })],
});
void sessionReady;
