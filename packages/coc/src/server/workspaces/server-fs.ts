/**
 * The server's own file system for the dashboard: folder browsing (the repo
 * folder picker) and trusted read-only file reads. Served by FileService on
 * ROOT_KIND_SERVER; the browse-helper page stays HTTP (a popup that posts the
 * listing back to the opener).
 */

import * as url from 'url';
import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';
import { getDefaultWslDistroAsync, getWslExecutablePath, isWithinDirectory, execFileAsync } from '@plusplusoneplusplus/coc-core/platform';
import type { Route } from '../types';
import { isWithinTrustedReadOnlyDir } from '../tasks/tasks-handler-utils';

export interface BrowseRoot {
    label: string;
    path: string;
}

/** Non-blocking existence check (async equivalent of the synchronous existence probe). */
async function pathExists(target: string): Promise<boolean> {
    try {
        await fs.promises.access(target);
        return true;
    } catch {
        return false;
    }
}

/** Enumerate available Windows drive roots (e.g., C:\, D:\). */
async function listWindowsDrives(): Promise<string[]> {
    if (process.platform !== 'win32') {
        return [];
    }
    const drives: string[] = [];
    for (let code = 65; code <= 90; code++) {
        const drive = `${String.fromCharCode(code)}:\\`;
        if (await pathExists(drive)) {
            drives.push(drive);
        }
    }
    return drives;
}

function linuxPathToWslUnc(distro: string, linuxPath: string): string {
    const base = `${path.win32.sep}${path.win32.sep}wsl$${path.win32.sep}${distro}`;
    const segments = linuxPath.split('/').filter(Boolean);
    return segments.length > 0 ? path.win32.join(base, ...segments) : base;
}

async function getDefaultWslRoots(): Promise<BrowseRoot[]> {
    if (process.platform !== 'win32') {
        return [];
    }

    const distro = await getDefaultWslDistroAsync();
    if (!distro) {
        return [];
    }

    const fallbackRoot: BrowseRoot = {
        label: `WSL (${distro})`,
        path: linuxPathToWslUnc(distro, '/'),
    };

    try {
        const { stdout } = await execFileAsync(
            getWslExecutablePath(),
            ['-d', distro, '--', 'sh', '-c', 'printf %s "$HOME"'],
        );
        const home = stdout.trim();
        if (!home.startsWith('/')) {
            return [fallbackRoot];
        }
        return [{
            label: `WSL Home (${distro})`,
            path: linuxPathToWslUnc(distro, home),
        }];
    } catch {
        return [fallbackRoot];
    }
}

export async function listBrowseRoots(): Promise<BrowseRoot[]> {
    if (process.platform !== 'win32') {
        return [];
    }

    const roots: BrowseRoot[] = [];
    const seen = new Set<string>();

    const pushRoot = (root: BrowseRoot | null) => {
        if (!root) {
            return;
        }
        const key = root.path.toLowerCase();
        if (seen.has(key)) {
            return;
        }
        seen.add(key);
        roots.push(root);
    };

    for (const root of await getDefaultWslRoots()) {
        pushRoot(root);
    }
    for (const drive of await listWindowsDrives()) {
        pushRoot({ label: drive, path: drive });
    }

    return roots;
}

/** Browse a directory and return its entries (directories only) for repo path selection. */
export async function browseDirectory(dirPath: string, showHidden = false): Promise<{
    path: string;
    parent: string | null;
    entries: Array<{ name: string; type: 'directory'; isGitRepo: boolean }>;
} | null> {
    try {
        let dirStat: fs.Stats;
        try {
            dirStat = await fs.promises.stat(dirPath);
        } catch {
            return null;
        }
        if (!dirStat.isDirectory()) {
            return null;
        }

        const parentDir = path.dirname(dirPath);
        const parent = parentDir !== dirPath ? parentDir : null;

        const rawEntries = await fs.promises.readdir(dirPath, { withFileTypes: true });
        const entries: Array<{ name: string; type: 'directory'; isGitRepo: boolean }> = [];

        for (const entry of rawEntries) {
            let isDir = entry.isDirectory();

            // Symlinks report isDirectory()=false; resolve the target to check.
            if (!isDir && entry.isSymbolicLink()) {
                try {
                    const realStat = await fs.promises.stat(path.join(dirPath, entry.name));
                    isDir = realStat.isDirectory();
                } catch {
                    // Broken symlink — skip gracefully
                    continue;
                }
            }

            if (!isDir) continue;
            if (!showHidden && entry.name.startsWith('.')) continue;

            const fullPath = path.join(dirPath, entry.name);
            const isGitRepo = await pathExists(path.join(fullPath, '.git'));

            entries.push({ name: entry.name, type: 'directory', isGitRepo });
        }

        entries.sort((a, b) => a.name.localeCompare(b.name));

        return { path: dirPath, parent, entries };
    } catch {
        return null;
    }
}

/** Extension → MIME type map for common file types (subset used by blob endpoint). */
const MIME_MAP: Record<string, string> = {
    '.js': 'application/javascript', '.mjs': 'application/javascript', '.cjs': 'application/javascript',
    '.ts': 'application/typescript', '.tsx': 'application/typescript', '.jsx': 'application/javascript',
    '.json': 'application/json', '.html': 'text/html', '.htm': 'text/html', '.css': 'text/css',
    '.md': 'text/markdown', '.markdown': 'text/markdown', '.txt': 'text/plain',
    '.xml': 'application/xml', '.yaml': 'application/x-yaml', '.yml': 'application/x-yaml',
    '.toml': 'application/toml', '.sh': 'application/x-sh', '.bash': 'application/x-sh',
    '.py': 'text/x-python', '.rb': 'text/x-ruby', '.go': 'text/x-go', '.rs': 'text/x-rust',
    '.java': 'text/x-java', '.c': 'text/x-c', '.cpp': 'text/x-c++', '.h': 'text/x-c',
    '.hpp': 'text/x-c++', '.cs': 'text/x-csharp', '.swift': 'text/x-swift',
    '.kt': 'text/x-kotlin', '.scala': 'text/x-scala', '.php': 'text/x-php',
    '.sql': 'application/sql', '.graphql': 'application/graphql',
    '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
    '.gif': 'image/gif', '.webp': 'image/webp', '.ico': 'image/x-icon',
    '.pdf': 'application/pdf', '.zip': 'application/zip', '.gz': 'application/gzip',
    '.env': 'text/plain', '.log': 'text/plain', '.csv': 'text/csv', '.lock': 'text/plain',
};

const FS_BLOB_MAX_SIZE = 1 * 1024 * 1024; // 1 MB
const BINARY_PROBE_SIZE = 8192;

function fsBlobGetMime(filePath: string): string {
    const ext = path.extname(filePath).toLowerCase();
    return MIME_MAP[ext] ?? 'application/octet-stream';
}

function fsBlobIsBinary(buffer: Buffer): boolean {
    const limit = Math.min(buffer.length, BINARY_PROBE_SIZE);
    for (let i = 0; i < limit; i++) {
        if (buffer[i] === 0) return true;
    }
    return false;
}

export interface ServerFsOptions {
    dataDir?: string;
    workspaceProvider?: {
        getWorkspaces(): Promise<Array<{ rootPath: string }>>;
    };
}

async function readRegisteredWorkspaceRoots(options?: ServerFsOptions): Promise<string[]> {
    if (options?.workspaceProvider) {
        const workspaces = await options.workspaceProvider.getWorkspaces();
        return workspaces.map(workspace => workspace.rootPath).filter(Boolean);
    }

    if (!options?.dataDir) {
        return [];
    }

    const workspacesPath = path.join(options.dataDir, 'workspaces.json');
    try {
        const raw = await fs.promises.readFile(workspacesPath, 'utf-8');
        const parsed: unknown = JSON.parse(raw);
        if (!Array.isArray(parsed)) {
            return [];
        }
        return parsed
            .map(workspace => {
                if (workspace && typeof workspace === 'object' && typeof (workspace as { rootPath?: unknown }).rootPath === 'string') {
                    return (workspace as { rootPath: string }).rootPath;
                }
                return '';
            })
            .filter(Boolean);
    } catch (err) {
        if (err && typeof err === 'object' && (err as NodeJS.ErrnoException).code === 'ENOENT') {
            return [];
        }
        throw err;
    }
}

async function isWithinRegisteredWorkspace(target: string, options?: ServerFsOptions): Promise<boolean> {
    const roots = await readRegisteredWorkspaceRoots(options);
    return roots.some(root => isWithinDirectory(target, root));
}

/** Why a server file system call failed; `status` mirrors the old REST answer. */
export class ServerFsError extends Error {
    constructor(message: string, readonly status: 403 | 404 | 413) { super(message); }
}

export interface BrowseFolderResult {
    path: string;
    parent: string | null;
    entries: Array<{ name: string; type: 'directory'; isGitRepo: boolean }>;
    drives?: string[];
    browseRoots?: BrowseRoot[];
}

/** Expand `~` and resolve; an empty path is the home folder. */
export function resolveServerPath(rawPath: string): string {
    const raw = rawPath.trim() || os.homedir();
    return path.resolve(raw.replace(/^~(?=$|[\\/])/, os.homedir()));
}

/** One folder's sub-folders, for the repo folder picker. */
export async function browseServerFolder(rawPath: string, showHidden = false): Promise<BrowseFolderResult> {
    const result = await browseDirectory(resolveServerPath(rawPath), showHidden);
    if (!result) {throw new ServerFsError('Directory not found', 404);}
    if (process.platform !== 'win32') {return result;}
    return { ...result, drives: await listWindowsDrives(), browseRoots: await listBrowseRoots() };
}

export interface TrustedFile {
    path: string;
    size: number;
    content: string;
    encoding: 'utf-8' | 'base64';
    mimeType: string;
}

/** Read a file under the data folder or a registered repo (read-only, at most 1 MiB). */
export async function readTrustedServerFile(rawPath: string, options?: ServerFsOptions): Promise<TrustedFile> {
    if (!rawPath.trim()) {throw new ServerFsError('File not found', 404);}
    const resolved = resolveServerPath(rawPath);
    if (!isWithinTrustedReadOnlyDir(resolved, options?.dataDir) && !(await isWithinRegisteredWorkspace(resolved, options))) {
        throw new ServerFsError('Path is outside trusted directories', 403);
    }
    let stat: fs.Stats;
    try {
        stat = await fs.promises.stat(resolved);
    } catch {
        throw new ServerFsError('File not found', 404);
    }
    if (!stat.isFile()) {throw new ServerFsError('File not found', 404);}
    if (stat.size > FS_BLOB_MAX_SIZE) {throw new ServerFsError(`File exceeds maximum size of ${FS_BLOB_MAX_SIZE} bytes`, 413);}
    const buffer = await fs.promises.readFile(resolved);
    const mimeType = fsBlobGetMime(resolved);
    const binary = fsBlobIsBinary(buffer);
    return {
        path: resolved,
        size: buffer.length,
        content: binary ? buffer.toString('base64') : buffer.toString('utf-8'),
        encoding: binary ? 'base64' : 'utf-8',
        mimeType,
    };
}

/**
 * GET /api/fs/browse-helper: an HTML page that lists a folder same-origin
 * (FileService.ListFiles on the server root) and posts the listing, in the
 * picker's shape, to the window that opened it. Container-mode dashboards
 * open it on a Dev Tunnel agent to browse without cross-origin cookie trouble,
 * so it stays HTTP.
 */
export function registerBrowseHelperRoute(routes: Route[]): void {
    routes.push({
        method: 'GET',
        pattern: '/api/fs/browse-helper',
        handler: async (req, res) => {
            const parsed = url.parse(req.url || '/', true);
            const browsePath = typeof parsed.query.path === 'string' ? parsed.query.path : '~';
            const showHidden = parsed.query.showHidden === 'true';
            const html = `<!DOCTYPE html><html><head><title>Browsing...</title></head><body>
<p>Loading directory listing...</p>
<script>
(async () => {
  try {
    const p = ${JSON.stringify(browsePath).replace(/</g, '\\u003c')};
    const sh = ${JSON.stringify(showHidden)};
    const resp = await fetch('/rpc/coc.v1.FileService/ListFiles', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ root: { kind: 'ROOT_KIND_SERVER' }, path: p, showHidden: sh }),
    });
    const body = await resp.json();
    if (!resp.ok) throw new Error(body && body.message ? body.message : 'HTTP ' + resp.status);
    const data = {
      path: body.rootPath || p,
      parent: body.parent || null,
      entries: (body.files || []).map(f => ({ name: f.name, type: 'directory', isGitRepo: f.isGitRepo === true })),
    };
    if (body.drives) data.drives = body.drives;
    if (body.browseRoots) data.browseRoots = body.browseRoots;
    if (window.opener) {
      window.opener.postMessage({ type: 'browse-result', data: data }, '*');
      document.body.innerHTML = '<p>Done — this tab will close.</p>';
      setTimeout(() => window.close(), 500);
    } else {
      document.body.innerHTML = '<pre>' + JSON.stringify(data, null, 2).replace(/</g, '&lt;') + '</pre>';
    }
  } catch (e) {
    if (window.opener) {
      window.opener.postMessage({ type: 'browse-error', error: e.message }, '*');
    }
    document.body.textContent = 'Error: ' + e.message;
  }
})();
</script></body></html>`;
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(html);
        },
    });
}
