import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';

const TYPES: Record<string, string> = {
    '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css',
    '.wasm': 'application/wasm', '.json': 'application/json',
};

export interface PageReport { [key: string]: unknown }

export function stopServer(server: Server): Promise<void> {
    return new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
        // Chromium preconnects may be accepted without ever sending HTTP headers.
        server.closeAllConnections();
    });
}

export async function startServer(webRoot: string, onReport: (report: PageReport) => void): Promise<Server> {
    const server = createServer(async (request, response) => {
        const url = new URL(request.url ?? '/', 'http://localhost');
        if (request.method === 'POST' && url.pathname === '/report') {
            let body = '';
            for await (const chunk of request) body += chunk;
            onReport(JSON.parse(body) as PageReport);
            response.writeHead(204).end();
            return;
        }
        const relative = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname.slice(1));
        const file = path.resolve(webRoot, relative);
        if (!file.startsWith(webRoot + path.sep)) {
            response.writeHead(403).end();
            return;
        }
        try {
            const bytes = await fs.readFile(file);
            response.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] ?? 'application/octet-stream' });
            response.end(bytes);
        } catch {
            response.writeHead(404).end();
        }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return server;
}
