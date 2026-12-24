import * as fs from 'fs';
import * as path from 'path';
import type { SandboxInfo } from '@plusplusoneplusplus/coc-shared/coc';
import type { SandboxGitRunner } from './sandbox-manager';
import { runInWsl, runInWslWithInput, wslFolder } from '../../agents';

const generated = new Set(['node_modules', 'target', 'dist', 'build', '.venv', 'venv', '.next', '.turbo', 'coverage', '__pycache__', '.pytest_cache', '.mypy_cache', '.gradle', '.dart_tool', 'DerivedData', '.build', 'Pods', 'obj', '.cache', '.parcel-cache', '.nuxt', '.svelte-kit', '.tox', 'test-results', 'playwright-report', '.nyc_output']);
const compiled = new Set(['.node', '.o', '.a', '.so', '.dylib', '.dll', '.exe', '.pdb', '.class', '.pyc', '.tsbuildinfo']);
const maxFile = 5 * 1024 * 1024;
const maxTotal = 50 * 1024 * 1024;
const maxDiagnosticEntries = 10_000;
type Entry = { path: string; mode: number; link?: string };
type LocalStat = { kind: 'directory' | 'file' | 'symlink' | 'other'; size: number; mode: number; link?: string };

export class SandboxLocalFilesError extends Error {}

function formatSize(bytes: number, floor = false): string {
    const unit = bytes >= 1024 * 1024 ? 1024 * 1024 : 1024;
    const tenths = floor ? Math.floor(bytes * 10 / unit) : Math.floor((bytes * 10 + unit / 2) / unit);
    return `${Math.floor(tenths / 10)}${tenths % 10 ? `.${tenths % 10}` : ''} ${unit === 1024 ? 'KB' : 'MB'}`;
}

function totalLimitMessage(groups: Map<string, number>, truncated: boolean): string {
    const ranked = [...groups].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    const selected = ranked.length > 1 && ranked[1][1] * 2 >= ranked[0][1] ? ranked.slice(0, 2) : ranked.slice(0, 1);
    const names = selected.map(([name, size]) => `\`${name}\` (${truncated ? 'at least ' : ''}${formatSize(size, truncated)})`).join(' and ');
    return `Sandbox kept: ${truncated ? 'among files checked, ' : ''}${names} ${selected.length === 1 ? 'takes' : 'take'} the most space in local files; the total exceeds the ${formatSize(maxTotal)} backup limit. Delete unwanted files or move what you need, then close again.`;
}

function changed(relative?: string): SandboxLocalFilesError {
    return new SandboxLocalFilesError(`Sandbox kept: ${relative ? `\`${relative}\` changed` : 'local files changed'} during backup. Close again after changes stop.`);
}

function localFileError(relative: string, error: unknown, action: 'read' | 'saved'): SandboxLocalFilesError {
    if (error instanceof SandboxLocalFilesError) {return error;}
    const failure = error as NodeJS.ErrnoException;
    const code = typeof failure?.code === 'string' && /^[A-Z0-9_]+$/.test(failure.code) ? failure.code : 'UNKNOWN';
    const detail = typeof failure?.message === 'string' ? /^([A-Z0-9_]+: [^,]+),/.exec(failure.message)?.[1] : undefined;
    return new SandboxLocalFilesError(`Sandbox kept: \`${relative || '.'}\` could not be ${action} (${detail ?? code}). Fix the error, then close again.`);
}

function statInodeChanged(left: fs.Stats, right: fs.Stats): boolean {
    return process.platform !== 'win32' && (left.ino !== right.ino || left.dev !== right.dev);
}

async function wslCommand(distro: string, script: string, args: string[], maxOutput = 1024 * 1024): Promise<string> {
    const result = await runInWsl(distro, ['/bin/sh', '-c', script, 'coc-local-files', ...args], { cwd: '/', maxOutput, timeoutMs: 60_000 });
    if (!result.ok) {
        const error = new Error(result.output.trim() || 'WSL local file operation failed');
        Object.assign(error, { code: `WSL_EXIT_${result.exitCode ?? 'UNKNOWN'}` });
        throw error;
    }
    return result.output;
}

async function canonicalPath(input: string): Promise<{ value: string; distro?: string } | undefined> {
    const folder = wslFolder(input);
    if (folder) {
        const script = 'if value=$(LC_ALL=C realpath -e -- "$1" 2>&1); then printf "P%s" "$value"; else case "$value" in *": No such file or directory") if [ -L "$1" ]; then exit 1; else printf M; fi;; *) exit 1;; esac; fi';
        const value = await wslCommand(folder.distro, script, [folder.linuxPath], 4096);
        if (value === 'M') {return undefined;}
        if (!value.startsWith('P')) {throw new Error('Invalid WSL realpath result');}
        return { value: value.slice(1), distro: folder.distro };
    }
    try {return { value: fs.realpathSync.native(input) };} catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            try {await fs.promises.lstat(input);} catch (statError) {
                if ((statError as NodeJS.ErrnoException).code === 'ENOENT') {return undefined;}
                throw statError;
            }
        }
        throw error;
    }
}

async function localStat(file: string, distro?: string): Promise<LocalStat> {
    if (!distro) {
        let stat: fs.Stats;
        try {stat = await fs.promises.lstat(file);} catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') {return { kind: 'other', size: 0, mode: 0 };}
            throw error;
        }
        if (stat.isSymbolicLink()) {return { kind: 'symlink', size: 0, mode: 0, link: await fs.promises.readlink(file) };}
        if (stat.isDirectory()) {return { kind: 'directory', size: 0, mode: stat.mode & 0o7777 };}
        if (stat.isFile()) {return { kind: 'file', size: stat.size, mode: stat.mode & 0o7777 };}
        return { kind: 'other', size: 0, mode: 0 };
    }
    const output = await wslCommand(distro, [
        'if [ -L "$1" ]; then printf "L"; readlink -n -- "$1" | base64 -w0',
        'elif [ -d "$1" ]; then printf "D"',
        'elif [ -f "$1" ]; then printf "F"; stat --printf "\\n%a\\n%s" -- "$1"',
        'else printf "O"; fi',
    ].join('\n'), [file], 8192);
    if (output.startsWith('L')) {
        return { kind: 'symlink', size: 0, mode: 0, link: Buffer.from(output.slice(1), 'base64').toString('utf8') };
    }
    if (output.startsWith('D')) {return { kind: 'directory', size: 0, mode: 0o700 };}
    if (output.startsWith('F')) {
        const [mode, size] = output.slice(1).trim().split('\n');
        if (!/^[0-7]+$/.test(mode) || !/^\d+$/.test(size)) {throw new Error('Invalid WSL file metadata');}
        return { kind: 'file', mode: Number.parseInt(mode, 8), size: Number(size) };
    }
    return { kind: 'other', size: 0, mode: 0 };
}

async function localExists(file: string, distro?: string): Promise<boolean> {
    if (!distro) {return fs.existsSync(file) || fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink() === true;}
    return (await wslCommand(distro, 'if [ -e "$1" ] || [ -L "$1" ]; then printf y; else printf n; fi', [file], 1024)) === 'y';
}

async function localReaddir(dir: string, distro?: string): Promise<string[]> {
    if (!distro) {return fs.promises.readdir(dir);}
    const encoded = await wslCommand(distro, 'find "$1" -mindepth 1 -maxdepth 1 -printf "%f\\\\0" | base64 -w0', [dir], 16 * 1024 * 1024);
    return Buffer.from(encoded, 'base64').toString('utf8').split('\0').filter(Boolean);
}

async function localReadPrefix(file: string, distro?: string): Promise<Buffer> {
    if (!distro) {
        const handle = await fs.promises.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
        try {
            const header = Buffer.alloc(4);
            const { bytesRead } = await handle.read(header, 0, 4, 0);
            return header.subarray(0, bytesRead);
        } finally {await handle.close();}
    }
    const encoded = await wslCommand(distro, 'head -c 4 -- "$1" | base64 -w0', [file], 8192);
    return Buffer.from(encoded, 'base64');
}

async function localReadFile(file: string, distro?: string): Promise<Buffer> {
    if (!distro) {return fs.promises.readFile(file);}
    const encoded = await wslCommand(distro, 'base64 -w0 -- "$1"', [file], 8 * 1024 * 1024);
    return Buffer.from(encoded, 'base64');
}

async function restoreRemoteFile(distro: string, file: string, content: Buffer, mode: number): Promise<void> {
    const script = 'tmp="$1.coc-restore-$$"; trap \'rm -f -- "$tmp"\' EXIT; umask 077; cat > "$tmp" && chmod "$2" "$tmp" && ln -- "$tmp" "$1"';
    const result = await runInWslWithInput(distro, ['/bin/sh', '-c', script, 'coc-local-files', file, mode.toString(8)], content, { cwd: '/', timeoutMs: 60_000 });
    if (!result.ok) {
        const error = new Error('WSL file restore failed');
        Object.assign(error, { code: `WSL_EXIT_${result.exitCode ?? 'UNKNOWN'}` });
        throw error;
    }
}

async function restoreRemoteSymlink(distro: string, target: string, link: string): Promise<void> {
    await wslCommand(distro, 'ln -s -- "$1" "$2"', [link, target], 4096);
}

async function makeRemoteDirectories(distro: string, dir: string): Promise<void> {
    await wslCommand(distro, 'mkdir -p -m 700 -- "$1"', [dir], 4096);
}

function isBinary(bytes: Buffer): boolean {
    if (bytes.length >= 4) {
        const magic = bytes.readUInt32BE(0);
        if ([0x7f454c46, 0xfeedface, 0xcefaedfe, 0xfeedfacf, 0xcffaedfe, 0xcafebabe, 0xbebafeca, 0xcafebabf, 0xbfbafeca].includes(magic)) {return true;}
    }
    return bytes.length >= 2 && bytes[0] === 0x4d && bytes[1] === 0x5a;
}

function backupPath(dataDir: string, id: string): string {
    if (!/^sb[a-zA-Z0-9-]+$/.test(id)) {throw new Error('Invalid sandbox identifier');}
    return path.join(dataDir, 'sandbox-local-files', id);
}

async function secureBackupDirectory(directory: string): Promise<void> {
    await fs.promises.mkdir(directory, { recursive: true, mode: 0o700 });
    const stat = await fs.promises.lstat(directory);
    if (!stat.isDirectory()) {throw new Error('Invalid local file backup directory');}
    if (process.platform !== 'win32') {
        if (process.getuid && stat.uid !== process.getuid()) {throw new Error('Invalid local file backup owner');}
        await fs.promises.chmod(directory, 0o700);
    }
}

export async function saveSandboxLocalFiles(
    dataDir: string,
    record: SandboxInfo,
    worktrees: Array<{ dir: string; snapshot: boolean }>,
    git: SandboxGitRunner,
    verify = false,
): Promise<number> {
    const rootInfo = await canonicalPath(record.rootPath);
    if (!rootInfo) {return 0;}
    const remoteDistro = rootInfo.distro;
    const pathApi = remoteDistro ? path.posix : path;
    const root = rootInfo.value;
    if ((await localStat(root, remoteDistro)).kind !== 'directory') {throw new Error('Sandbox root is not a directory');}
    const destination = backupPath(dataDir, record.id);
    const parent = path.dirname(destination);
    await secureBackupDirectory(parent);
    const stagePrefix = `.${record.id}-pending-`;
    const stage = await fs.promises.mkdtemp(path.join(parent, stagePrefix));
    await fs.promises.chmod(stage, 0o700);
    const entries: Entry[] = [];
    const seen = new Set<string>();
    let total = 0;
    const groups = new Map<string, number>();
    let diagnosticEntries = 0;
    let truncated = false;
    try {
        const hold = (relative: string, boundary: string, size: number): boolean => {
            if (total <= maxTotal && size > maxFile) {
                const formatted = formatSize(size);
                const display = formatted === formatSize(maxFile) ? `more than ${formatted}` : formatted;
                throw new SandboxLocalFilesError(`Sandbox kept: \`${relative}\` exceeds the backup size limit (size ${display}; file limit ${formatSize(maxFile)}). Delete it or move what you need, then close again.`);
            }
            const file = pathApi.join(root, relative);
            const first = pathApi.relative(boundary, file).split(pathApi.sep)[0];
            const group = pathApi.relative(root, pathApi.join(boundary, first));
            groups.set(group, (groups.get(group) ?? 0) + size);
            total += size;
            return total <= maxTotal;
        };
        const add = async (file: string, boundary = root): Promise<void> => {
            if (truncated) {return;}
            if (total > maxTotal && diagnosticEntries++ >= maxDiagnosticEntries) {truncated = true; return;}
            const relative = pathApi.relative(root, file);
            if (!relative || relative.startsWith(`..${pathApi.sep}`) || relative === '..' || pathApi.isAbsolute(relative)) {throw new Error('Invalid local file path');}
            if (pathApi.relative(boundary, file).split(pathApi.sep).some(part => generated.has(part))) {return;}
            if (seen.has(relative)) {return;}
            seen.add(relative);
            let writing = false;
            try {
                const stat = await localStat(file, remoteDistro);
                if (stat.kind === 'directory') {
                    if (generated.has(pathApi.basename(file))) {return;}
                    for (const name of await localReaddir(file, remoteDistro)) {await add(pathApi.join(file, name), boundary);}
                    return;
                }
                const target = path.join(stage, 'files', relative);
                if (stat.kind === 'symlink') {
                    const link = stat.link!;
                    const size = Buffer.byteLength(link);
                    if (!hold(relative, boundary, size)) {return;}
                    entries.push({ path: relative, mode: 0, link });
                    return;
                }
                if (stat.kind !== 'file') {return;}
                if (compiled.has(path.extname(file).toLowerCase())) {return;}
                if (total > maxTotal) {hold(relative, boundary, stat.size); return;}
                if (isBinary(await localReadPrefix(file, remoteDistro))) {return;}
                let content: Buffer;
                let mode = stat.mode;
                if (remoteDistro) {
                    if (!hold(relative, boundary, stat.size)) {return;}
                    content = await localReadFile(file, remoteDistro);
                    const after = await localStat(file, remoteDistro);
                    if (after.kind !== 'file' || after.size !== stat.size || after.mode !== stat.mode || content.length !== stat.size) {throw changed(relative);}
                } else {
                    const hostStat = await fs.promises.lstat(file);
                    const handle = await fs.promises.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
                    try {
                        const initial = await handle.stat();
                        const identityChanged = statInodeChanged(hostStat, initial);
                        if (!initial.isFile() || identityChanged) {throw changed(relative);}
                        if (!hold(relative, boundary, initial.size)) {return;}
                        content = await handle.readFile();
                        const final = await handle.stat();
                        if (content.length !== initial.size || final.size !== initial.size || final.mtimeMs !== initial.mtimeMs) {throw changed(relative);}
                        mode = initial.mode & 0o7777;
                    } finally {
                        await handle.close();
                    }
                }
                writing = true;
                await fs.promises.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
                await fs.promises.writeFile(target, content, { mode: 0o600, flag: 'wx' });
                entries.push({ path: relative, mode });
            } catch (error) {
                throw localFileError(relative, error, writing ? 'saved' : 'read');
            }
        };
        const canonicalTrees = await Promise.all(worktrees.map(async tree => {
            const info = await canonicalPath(tree.dir);
            if (!info) {return undefined;}
            if (info.distro !== remoteDistro) {throw new Error('A checkout is on a different filesystem');}
            return { ...tree, canonical: info.value };
        }));
        const presentTrees = canonicalTrees.filter((tree): tree is NonNullable<typeof tree> => tree !== undefined);
        for (const tree of presentTrees) {
            const relative = pathApi.relative(root, tree.canonical);
            if (!relative || relative === '..' || relative.startsWith(`..${pathApi.sep}`) || pathApi.isAbsolute(relative)) {
                throw new Error('A checkout is outside the sandbox root');
            }
        }
        const treeDirs = presentTrees.map(tree => tree.canonical);
        const outside = async (dir: string): Promise<void> => {
            let names: string[];
            try {names = await localReaddir(dir, remoteDistro);} catch (error) {throw localFileError(pathApi.relative(root, dir), error, 'read');}
            for (const name of names) {
                if (truncated) {break;}
                const full = pathApi.join(dir, name);
                if (treeDirs.includes(full)) {continue;}
                if (treeDirs.some(tree => tree.startsWith(`${full}${pathApi.sep}`))) {
                    if ((await localStat(full, remoteDistro)).kind !== 'directory') {throw new Error('A checkout path is not a directory');}
                    await outside(full);
                } else {await add(full);}
            }
        };
        await outside(root);
        const check = async (dir: string, canonicalDir: string, snapshot: boolean): Promise<void> => {
            if (!snapshot && await git(['status', '--porcelain', '--untracked-files=normal'], dir)) {
                throw new SandboxLocalFilesError(`Sandbox kept: nested or read-only checkout \`${pathApi.relative(root, canonicalDir)}\` has unsaved changes. Save them, then close again.`);
            }
            const ignored = await git(['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '--no-empty-directory', '-z'], dir);
            for (const name of ignored.split('\0').filter(Boolean)) {await add(pathApi.resolve(canonicalDir, name), canonicalDir);}
            const indexed = await git(['ls-files', '--stage', '-z'], dir);
            for (const entry of indexed.split('\0')) {
                if (!entry.startsWith('160000 ')) {continue;}
                const tab = entry.indexOf('\t');
                if (tab < 0) {throw new Error('Invalid submodule entry');}
                const submoduleRelative = entry.slice(tab + 1);
                const submodule = pathApi.resolve(canonicalDir, submoduleRelative);
                const hostSubmodule = path.resolve(dir, submoduleRelative);
                const relative = pathApi.relative(canonicalDir, submodule);
                if (!relative || relative.startsWith('..') || pathApi.isAbsolute(relative)) {throw new Error('Invalid submodule path');}
                const submoduleStat = await localStat(submodule, remoteDistro);
                if (submoduleStat.kind === 'other') {continue;}
                if (submoduleStat.kind !== 'directory') {throw new Error('Invalid submodule directory');}
                const gitMarker = pathApi.join(submodule, '.git');
                if ((await localStat(gitMarker, remoteDistro)).kind === 'other') {
                    if ((await localReaddir(submodule, remoteDistro)).length) {await add(submodule);}
                } else {await check(hostSubmodule, submodule, false);}
            }
        };
        for (const tree of presentTrees) {await check(tree.dir, tree.canonical, tree.snapshot);}
        if (total > maxTotal) {throw new SandboxLocalFilesError(totalLimitMessage(groups, truncated));}
        entries.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
        if (verify) {
            if (!fs.existsSync(destination) && entries.length) {throw changed(entries[0].path);}
            if (fs.existsSync(destination) && !entries.length) {
                const previous: Entry[] = JSON.parse(await fs.promises.readFile(path.join(destination, 'manifest.json'), 'utf8'));
                throw changed(previous[0]?.path);
            }
            if (entries.length) {
                const saved = await fs.promises.readFile(path.join(destination, 'manifest.json'), 'utf8');
                if (saved !== JSON.stringify(entries)) {
                    const previous: Entry[] = JSON.parse(saved);
                    const oldByPath = new Map(previous.map(entry => [entry.path, JSON.stringify(entry)]));
                    const newByPath = new Map(entries.map(entry => [entry.path, JSON.stringify(entry)]));
                    const different = [...previous, ...entries].find(entry =>
                        oldByPath.get(entry.path) !== newByPath.get(entry.path));
                    throw changed(different?.path);
                }
                for (const entry of entries) {
                    if (entry.link !== undefined) {continue;}
                    const previous = await fs.promises.readFile(path.join(destination, 'files', entry.path));
                    const current = await fs.promises.readFile(path.join(stage, 'files', entry.path));
                    if (!previous.equals(current)) {throw changed(entry.path);}
                }
            }
            if (entries.length) {await fs.promises.rm(stage, { recursive: true, force: true });}
            else {await fs.promises.rmdir(stage);}
            return entries.length;
        }
        if (!entries.length) {
            await fs.promises.rmdir(stage);
            if (fs.existsSync(destination)) {await fs.promises.rm(destination, { recursive: true, force: true });}
            return 0;
        }
        await fs.promises.writeFile(path.join(stage, 'manifest.json'), JSON.stringify(entries), { mode: 0o600, flag: 'wx' });
        const previous = `${stage}-previous`;
        let moved = false;
        if (fs.existsSync(destination)) {
            await fs.promises.rename(destination, previous);
            moved = true;
        }
        try {
            await fs.promises.rename(stage, destination);
        } catch (error) {
            if (moved) {await fs.promises.rename(previous, destination);}
            throw error;
        }
        if (moved) {await fs.promises.rm(previous, { recursive: true, force: true });}
        for (const name of await fs.promises.readdir(parent)) {
            if (name.startsWith(stagePrefix)) {await fs.promises.rm(path.join(parent, name), { recursive: true, force: true });}
        }
        return entries.length;
    } catch (error) {
        await fs.promises.rm(stage, { recursive: true, force: true });
        throw error;
    }
}

export async function restoreSandboxLocalFiles(dataDir: string, record: SandboxInfo): Promise<boolean> {
    const backup = backupPath(dataDir, record.id);
    const conflictsDir = `${backup}-conflicts`;
    const existingConflicts = fs.existsSync(conflictsDir);
    if (!fs.existsSync(backup)) {return existingConflicts;}
    const entries: Entry[] = JSON.parse(await fs.promises.readFile(path.join(backup, 'manifest.json'), 'utf8'));
    const rootInfo = await canonicalPath(record.rootPath);
    if (!rootInfo) {throw new Error('Sandbox root is missing during restore');}
    const remoteDistro = rootInfo.distro;
    const pathApi = remoteDistro ? path.posix : path;
    const root = rootInfo.value;
    const conflicts: Entry[] = [];
    for (const entry of entries) {
        const target = pathApi.resolve(root, entry.path);
        const relative = pathApi.relative(root, target);
        if (!relative || relative === '..' || relative.startsWith(`..${pathApi.sep}`) || pathApi.isAbsolute(relative)) {throw new Error('Invalid saved file path');}
        let current = root;
        const parts = relative.split(pathApi.sep);
        let blocked = false;
        for (const part of parts.slice(0, -1)) {
            current = pathApi.join(current, part);
            if (remoteDistro) {
                await makeRemoteDirectories(remoteDistro, current);
            } else {
                try {await fs.promises.mkdir(current, { mode: 0o700 });} catch (error) {
                    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {throw error;}
                }
            }
            if ((await localStat(current, remoteDistro)).kind !== 'directory') {blocked = true; break;}
        }
        if (blocked) {conflicts.push(entry); continue;}
        try {
            if (entry.link !== undefined) {
                if (remoteDistro) {await restoreRemoteSymlink(remoteDistro, target, entry.link);}
                else {await fs.promises.symlink(entry.link, target);}
            }
            else {
                const content = await fs.promises.readFile(path.join(backup, 'files', entry.path));
                if (remoteDistro) {await restoreRemoteFile(remoteDistro, target, content, entry.mode);}
                else {
                    await fs.promises.copyFile(path.join(backup, 'files', entry.path), target, fs.constants.COPYFILE_EXCL);
                    await fs.promises.chmod(target, entry.mode);
                }
            }
        } catch (error) {
            const exists = await localExists(target, remoteDistro);
            if (!exists) {throw error;}
            const stat = await localStat(target, remoteDistro);
            const savedContent = entry.link === undefined ? await fs.promises.readFile(path.join(backup, 'files', entry.path)) : undefined;
            const currentContent = entry.link === undefined && stat.kind === 'file' ? await localReadFile(target, remoteDistro) : undefined;
            const identical = entry.link !== undefined
                ? stat.kind === 'symlink' && stat.link === entry.link
                : stat.kind === 'file'
                    && currentContent !== undefined && savedContent !== undefined && currentContent.equals(savedContent)
                    && (remoteDistro ? stat.mode === entry.mode : process.platform === 'win32' || stat.mode === entry.mode);
            if (!identical) {conflicts.push(entry);}
        }
    }
    if (conflicts.length) {
        await fs.promises.mkdir(conflictsDir, { recursive: true, mode: 0o700 });
        const batch = await fs.promises.mkdtemp(path.join(conflictsDir, 'saved-'));
        for (const entry of conflicts) {
            const file = path.join(batch, 'files', entry.path);
            await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
            if (entry.link !== undefined) {await fs.promises.symlink(entry.link, file);}
            else {
                await fs.promises.copyFile(path.join(backup, 'files', entry.path), file, fs.constants.COPYFILE_EXCL);
                await fs.promises.chmod(file, 0o600);
            }
        }
        await fs.promises.writeFile(path.join(batch, 'manifest.json'), JSON.stringify(conflicts), { mode: 0o600, flag: 'wx' });
    }
    return existingConflicts || conflicts.length > 0;
}

export async function removeSandboxLocalFiles(dataDir: string, id: string): Promise<void> {
    await fs.promises.rm(backupPath(dataDir, id), { recursive: true, force: true });
}

export function hasSandboxLocalFileConflicts(dataDir: string, id: string): boolean {
    return fs.existsSync(`${backupPath(dataDir, id)}-conflicts`);
}

export async function savedSandboxLocalPaths(dataDir: string, id: string): Promise<string[]> {
    const backup = backupPath(dataDir, id);
    if (!fs.existsSync(backup)) {return [];}
    const entries: Entry[] = JSON.parse(await fs.promises.readFile(path.join(backup, 'manifest.json'), 'utf8'));
    return entries.map(entry => entry.path);
}

export function savedPathOverlaps(relative: string, saved: string, separator = path.sep): boolean {
    const copyPath = relative.split(separator).join('/');
    const savedPath = saved.split(separator).join('/');
    return savedPath === copyPath || savedPath.startsWith(`${copyPath}/`) || copyPath.startsWith(`${savedPath}/`);
}

export async function removeAllSandboxLocalFiles(dataDir: string, id: string): Promise<void> {
    await removeSandboxLocalFiles(dataDir, id);
    await fs.promises.rm(`${backupPath(dataDir, id)}-conflicts`, { recursive: true, force: true });
    const parent = path.dirname(backupPath(dataDir, id));
    if (fs.existsSync(parent)) {
        for (const name of await fs.promises.readdir(parent)) {
            if (name.startsWith(`.${id}-pending-`)) {await fs.promises.rm(path.join(parent, name), { recursive: true, force: true });}
        }
    }
}
