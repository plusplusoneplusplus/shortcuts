/**
 * Minimal reader for the gzipped tarballs GitHub serves from
 * `GET /repos/{owner}/{repo}/tarball/{ref}`: ustar headers plus pax and GNU
 * long names. Only what a plugin needs is written: regular files (keeping the
 * executable bit), directories, and symlinks whose target stays inside the
 * extracted folder. Anything else is skipped.
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import { gunzipSync } from 'zlib';

const BLOCK = 512;

export interface TarExtractOptions {
    /**
     * Only entries under this repo-relative folder are written, re-rooted at
     * `destDir`. Empty or omitted = the whole repo.
     */
    subdir?: string;
}

export interface TarExtractResult {
    files: number;
    /** Entries skipped because they would escape `destDir` or are unsupported types. */
    skipped: string[];
}

function readString(buf: Buffer, offset: number, length: number): string {
    const raw = buf.subarray(offset, offset + length);
    const end = raw.indexOf(0);
    return raw.subarray(0, end === -1 ? raw.length : end).toString('utf8');
}

function readOctal(buf: Buffer, offset: number, length: number): number {
    const text = readString(buf, offset, length).trim();
    return text ? parseInt(text, 8) : 0;
}

function parsePax(data: Buffer): Record<string, string> {
    const out: Record<string, string> = {};
    let pos = 0;
    while (pos < data.length) {
        const space = data.indexOf(0x20, pos);
        if (space === -1) break;
        const len = parseInt(data.subarray(pos, space).toString('utf8'), 10);
        if (!Number.isFinite(len) || len <= 0) break;
        const record = data.subarray(space + 1, pos + len - 1).toString('utf8');
        const eq = record.indexOf('=');
        if (eq > 0) out[record.slice(0, eq)] = record.slice(eq + 1);
        pos += len;
    }
    return out;
}

/** Normalize a repo-relative path to forward slashes with no leading `./` or trailing `/`. */
export function normalizeRepoPath(p: string | undefined): string {
    return (p ?? '').replace(/\\/g, '/').split('/').filter(s => s && s !== '.').join('/');
}

/**
 * Path of `entry` (already stripped of GitHub's `<repo>-<sha>/` prefix)
 * relative to `subdir`, or null when it is outside it or unsafe.
 */
function relativeEntryPath(entry: string, subdir: string): string | null {
    const parts = entry.replace(/\\/g, '/').split('/').filter(s => s && s !== '.');
    if (parts.some(s => s === '..') || /^[a-zA-Z]:/.test(parts[0] ?? '')) return null;
    const joined = parts.join('/');
    if (!subdir) return joined;
    if (joined === subdir) return '';
    return joined.startsWith(subdir + '/') ? joined.slice(subdir.length + 1) : null;
}

function inside(root: string, target: string): boolean {
    const rel = path.relative(root, target);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Extract a GitHub tarball into `destDir` (created if needed). The first path
 * segment of every entry (GitHub's `<owner>-<repo>-<sha>/` folder) is dropped.
 */
export async function extractGitHubTarball(gz: Buffer, destDir: string, options: TarExtractOptions = {}): Promise<TarExtractResult> {
    const tar = gunzipSync(gz);
    const subdir = normalizeRepoPath(options.subdir);
    const root = path.resolve(destDir);
    await fs.mkdir(root, { recursive: true });
    const result: TarExtractResult = { files: 0, skipped: [] };
    const symlinks: Array<{ at: string; target: string; name: string }> = [];
    let pax: Record<string, string> = {};
    let longName: string | undefined;
    let longLink: string | undefined;
    let offset = 0;

    while (offset + BLOCK <= tar.length) {
        const header = tar.subarray(offset, offset + BLOCK);
        if (header.every(b => b === 0)) break;
        const size = readOctal(header, 124, 12);
        const type = String.fromCharCode(header[156] || 0x30);
        const dataStart = offset + BLOCK;
        const data = tar.subarray(dataStart, dataStart + size);
        offset = dataStart + Math.ceil(size / BLOCK) * BLOCK;

        if (type === 'x') { pax = parsePax(data); continue; }
        if (type === 'g') continue;
        if (type === 'L') { longName = readString(data, 0, data.length); continue; }
        if (type === 'K') { longLink = readString(data, 0, data.length); continue; }

        const prefix = readString(header, 345, 155);
        const shortName = readString(header, 0, 100);
        const fullName = pax.path ?? longName ?? (prefix ? `${prefix}/${shortName}` : shortName);
        const linkName = pax.linkpath ?? longLink ?? readString(header, 157, 100);
        const mode = readOctal(header, 100, 8);
        pax = {};
        longName = undefined;
        longLink = undefined;

        const stripped = fullName.replace(/\\/g, '/').split('/').slice(1).join('/');
        if (!stripped) continue;
        const rel = relativeEntryPath(stripped, subdir);
        if (rel === null) {
            if (stripped.split('/').includes('..')) result.skipped.push(stripped);
            continue;
        }
        const target = path.resolve(root, rel);
        if (!inside(root, target)) { result.skipped.push(stripped); continue; }

        if (type === '5') {
            await fs.mkdir(target, { recursive: true });
        } else if (type === '0' || type === '\0' || type === '7') {
            await fs.mkdir(path.dirname(target), { recursive: true });
            await fs.writeFile(target, data, { mode: mode & 0o111 ? 0o755 : 0o644 });
            result.files++;
        } else if (type === '2') {
            symlinks.push({ at: target, target: linkName, name: stripped });
        } else {
            result.skipped.push(stripped);
        }
    }

    // Symlinks last, so a link can never redirect a later file write.
    for (const link of symlinks) {
        const resolved = path.resolve(path.dirname(link.at), link.target);
        if (path.isAbsolute(link.target) || !inside(root, resolved)) { result.skipped.push(link.name); continue; }
        await fs.mkdir(path.dirname(link.at), { recursive: true });
        try {
            await fs.symlink(link.target, link.at);
        } catch {
            result.skipped.push(link.name); // e.g. Windows without symlink rights
        }
    }
    return result;
}
