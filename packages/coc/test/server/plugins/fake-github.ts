import { gzipSync } from 'zlib';
import type { PluginFetch } from '../../../src/server/plugins/github-source';

export type TarFile = string | { content: string; mode?: number } | { symlink: string };

function header(name: string, size: number, type: string, mode: number, link = ''): Buffer {
    const h = Buffer.alloc(512);
    h.write(name, 0, 100, 'utf8');
    h.write(mode.toString(8).padStart(7, '0') + '\0', 100, 8, 'ascii');
    h.write('0000000\0', 108, 8, 'ascii');
    h.write('0000000\0', 116, 8, 'ascii');
    h.write(size.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
    h.write('00000000000\0', 136, 12, 'ascii');
    h.write(type, 156, 1, 'ascii');
    h.write(link, 157, 100, 'utf8');
    h.write('ustar\0', 257, 6, 'ascii');
    h.write('00', 263, 2, 'ascii');
    h.fill(0x20, 148, 156);
    let sum = 0;
    for (const b of h) sum += b;
    h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
    return h;
}

function pad(data: Buffer): Buffer {
    const rem = data.length % 512;
    return rem ? Buffer.concat([data, Buffer.alloc(512 - rem)]) : data;
}

function pax(records: Record<string, string>): Buffer {
    let body = '';
    for (const [k, v] of Object.entries(records)) {
        const rest = ` ${k}=${v}\n`;
        let len = rest.length + 1;
        while (String(len).length + rest.length !== len) len = String(len).length + rest.length;
        body += `${len}${rest}`;
    }
    const data = Buffer.from(body, 'utf8');
    return Buffer.concat([header('PaxHeader', data.length, 'x', 0o644), pad(data)]);
}

/** A gzipped tarball shaped like GitHub's: every path under `<prefix>/`, with a pax global header first. */
export function makeTarball(files: Record<string, TarFile>, prefix = 'owner-repo-abc1234'): Buffer {
    const parts: Buffer[] = [header('pax_global_header', 0, 'g', 0o644)];
    parts.push(header(`${prefix}/`, 0, '5', 0o755));
    for (const [rel, file] of Object.entries(files)) {
        const name = `${prefix}/${rel}`;
        const long = Buffer.byteLength(name) > 99;
        if (long) parts.push(pax({ path: name }));
        const short = long ? name.slice(0, 99) : name;
        if (typeof file === 'object' && 'symlink' in file) {
            parts.push(header(short, 0, '2', 0o777, file.symlink));
            continue;
        }
        const data = Buffer.from(typeof file === 'string' ? file : file.content, 'utf8');
        parts.push(header(short, data.length, '0', typeof file === 'string' ? 0o644 : file.mode ?? 0o644), pad(data));
    }
    parts.push(Buffer.alloc(1024));
    return gzipSync(Buffer.concat(parts));
}

export interface FakeRepo {
    /** Token required to read it; omit for a public repo. */
    token?: string;
    defaultBranch?: string;
    /** Answer tree listings as cut short. */
    truncated?: boolean;
    /** branch/tag -> sha */
    refs: Record<string, string>;
    /** sha -> files */
    commits: Record<string, Record<string, TarFile>>;
}

/** A fake 40-hex commit sha. */
export function sha(n: number): string {
    return n.toString(16).padStart(40, 'a');
}

/** Fake GitHub REST API for repos, commits and tarballs. Private repos 404 without their token. */
export function fakeGitHub(repos: Record<string, FakeRepo>) {
    const calls: Array<{ url: string; auth?: string }> = [];
    const reply = (status: number, body: unknown) => ({
        ok: status >= 200 && status < 300, status,
        json: async () => body,
        arrayBuffer: async () => {
            const buf = body as Buffer;
            return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
        },
    });
    const fetch: PluginFetch = async (url, init) => {
        const auth = init?.headers?.Authorization;
        calls.push({ url, ...(auth ? { auth } : {}) });
        const m = url.match(/^https:\/\/api\.github\.com\/repos\/([^/]+)\/([^/]+)(\/.*)?$/);
        if (!m) return reply(404, {});
        const repo = repos[`${m[1]}/${m[2]}`];
        if (!repo || (repo.token && auth !== `Bearer ${repo.token}`)) return reply(404, { message: 'Not Found' });
        const rest = m[3] ?? '';
        const commit = rest.match(/^\/commits\/(.+)$/);
        if (commit) {
            const ref = decodeURIComponent(commit[1]);
            const resolved = repo.refs[ref === 'HEAD' ? repo.defaultBranch ?? 'main' : ref] ?? (repo.commits[ref] ? ref : undefined);
            return resolved ? reply(200, { sha: resolved }) : reply(422, {});
        }
        const tar = rest.match(/^\/tarball\/([0-9a-f]{40})$/);
        if (tar && repo.commits[tar[1]]) return reply(200, makeTarball(repo.commits[tar[1]], `${m[1]}-${m[2]}-${tar[1].slice(0, 7)}`));
        const tree = rest.match(/^\/git\/trees\/([0-9a-f]{40})\?recursive=1$/);
        if (tree && repo.commits[tree[1]]) {
            const files = Object.entries(repo.commits[tree[1]]);
            const folders = new Set(files.flatMap(([p]) => p.split('/').slice(0, -1).map((_, i, all) => all.slice(0, i + 1).join('/'))));
            return reply(200, {
                truncated: repo.truncated ?? false,
                tree: [
                    ...[...folders].map(p => ({ path: p, mode: '040000', type: 'tree' })),
                    ...files.map(([p, f]) => ({ path: p, mode: typeof f === 'object' && 'symlink' in f ? '120000' : '100644', type: 'blob' })),
                ],
            });
        }
        const file = rest.match(/^\/contents\/(.+)\?ref=([0-9a-f]{40})$/);
        const content = file && repo.commits[file[2]]?.[decodeURIComponent(file[1])];
        if (content && !(typeof content === 'object' && 'symlink' in content)) return reply(200, Buffer.from(typeof content === 'string' ? content : content.content));
        return reply(404, {});
    };
    return { fetch, calls };
}
