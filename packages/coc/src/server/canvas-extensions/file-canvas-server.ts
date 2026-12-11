import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { fileURLToPath } from 'url';

const MIME_TYPES: Record<string, string> = {
    '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.map': 'application/json; charset=utf-8',
    '.txt': 'text/plain; charset=utf-8', '.md': 'text/markdown; charset=utf-8',
    '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
    '.webp': 'image/webp', '.ico': 'image/x-icon', '.wasm': 'application/wasm',
    '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
    '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.mp4': 'video/mp4', '.webm': 'video/webm',
};

function contains(root: string, target: string): boolean {
    const relative = path.relative(root, target);
    return relative === '' || (!!relative && !relative.startsWith('..') && !path.isAbsolute(relative));
}

/**
 * Serves one extension's own folder on a private loopback port, so a canvas page that an
 * extension gives as a `file://` URL opens like any other loopback canvas: with its own
 * origin, and with no way to read files outside the extension folder.
 */
export class FileCanvasServer {
    private server?: http.Server;
    private listening?: Promise<number>;
    private root?: string;

    constructor(private readonly extensionDir: string) {}

    /**
     * Maps a `file://` URL inside the extension folder to its loopback HTTP URL. Other
     * URLs pass through unchanged; a `file://` URL anywhere else is refused.
     */
    async resolve(url: string | undefined): Promise<string | undefined> {
        if (!url || !/^file:/i.test(url)) return url;
        let filePath: string;
        let parsed: URL;
        try {
            parsed = new URL(url);
            filePath = await fs.promises.realpath(fileURLToPath(parsed));
        } catch {
            throw new Error(`Canvas page is not a readable file: ${url}`);
        }
        const root = await this.realRoot();
        if (!contains(root, filePath)) throw new Error('Canvas file pages must be inside the extension folder.');
        const port = await this.listen();
        const relative = path.relative(root, filePath).split(path.sep).map(encodeURIComponent).join('/');
        return `http://127.0.0.1:${port}/${relative}${parsed.search}${parsed.hash}`;
    }

    dispose(): void {
        this.server?.close();
        this.server?.closeAllConnections?.();
        this.server = undefined;
        this.listening = undefined;
    }

    private async realRoot(): Promise<string> {
        this.root ??= await fs.promises.realpath(this.extensionDir);
        return this.root;
    }

    private listen(): Promise<number> {
        this.listening ??= new Promise<number>((resolve, reject) => {
            const server = http.createServer((req, res) => void this.handle(req, res));
            server.once('error', reject);
            server.listen(0, '127.0.0.1', () => {
                const address = server.address();
                if (address && typeof address === 'object') resolve(address.port);
                else reject(new Error('Canvas file server has no port.'));
            });
            server.unref();
            this.server = server;
        });
        return this.listening;
    }

    private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        const deny = (status: number) => { res.writeHead(status, { 'Content-Type': 'text/plain' }); res.end(); };
        if (req.method !== 'GET' && req.method !== 'HEAD') return deny(405);
        try {
            const root = await this.realRoot();
            const pathname = decodeURIComponent(new URL(req.url ?? '/', 'http://127.0.0.1').pathname);
            if (pathname.includes('\0')) return deny(400);
            let target = await fs.promises.realpath(path.join(root, pathname));
            if (!contains(root, target)) return deny(404);
            let stat = await fs.promises.stat(target);
            if (stat.isDirectory()) {
                target = await fs.promises.realpath(path.join(target, 'index.html'));
                if (!contains(root, target)) return deny(404);
                stat = await fs.promises.stat(target);
            }
            if (!stat.isFile()) return deny(404);
            res.writeHead(200, {
                'Content-Type': MIME_TYPES[path.extname(target).toLowerCase()] ?? 'application/octet-stream',
                'Content-Length': stat.size,
                'Cache-Control': 'no-store',
                'X-Content-Type-Options': 'nosniff',
            });
            if (req.method === 'HEAD') { res.end(); return; }
            fs.createReadStream(target).on('error', () => res.destroy()).pipe(res);
        } catch {
            if (!res.headersSent) deny(404);
            else res.destroy();
        }
    }
}
