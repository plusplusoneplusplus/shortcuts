/** A small route table for the suites that keep an old REST wire over coc-server's calls. */
import * as http from 'http';

export interface Route {
    method?: string;
    pattern: string | RegExp;
    handler: (req: http.IncomingMessage, res: http.ServerResponse, match?: RegExpMatchArray) => void | Promise<void>;
}

export function sendJSON(res: http.ServerResponse, statusCode: number, data: unknown): void {
    res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(data));
}

/** The JSON body, or null once a 400 is sent for one that is none. */
export async function parseBodyOrReject(req: http.IncomingMessage, res: http.ServerResponse): Promise<any> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {chunks.push(chunk as Buffer);}
    try {
        return JSON.parse(Buffer.concat(chunks).toString('utf-8').trim() || '{}');
    } catch {
        sendJSON(res, 400, { error: 'Invalid JSON body', code: 'INVALID_JSON' });
        return null;
    }
}

export function createRouter({ routes }: { routes: Route[] }): (req: http.IncomingMessage, res: http.ServerResponse) => void {
    return (req, res) => {
        const pathname = (req.url ?? '/').split('?')[0];
        for (const { method = 'GET', pattern, handler } of routes) {
            const match = typeof pattern === 'string' ? pattern === pathname && undefined : pathname.match(pattern);
            if (method !== req.method || match === null || match === false) {continue;}
            Promise.resolve(handler(req, res, match)).catch(error => sendJSON(res, 500, { error: String(error) }));
            return;
        }
        sendJSON(res, 404, { error: `API route not found: ${pathname}` });
    };
}
