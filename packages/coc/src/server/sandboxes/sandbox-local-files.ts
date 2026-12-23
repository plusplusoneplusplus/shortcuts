import * as fs from 'fs';
import * as path from 'path';
import type { SandboxInfo } from '@plusplusoneplusplus/coc-shared/coc';
import type { SandboxGitRunner } from './sandbox-manager';

const generated = new Set(['node_modules', 'target', 'dist', 'build', '.venv', 'venv', '.next', '.turbo', 'coverage', '__pycache__', '.pytest_cache', '.mypy_cache', '.gradle', '.dart_tool', 'DerivedData', '.build', 'Pods', 'obj', '.cache', '.parcel-cache', '.nuxt', '.svelte-kit', '.tox', 'test-results', 'playwright-report', '.nyc_output']);
const compiled = new Set(['.node', '.o', '.a', '.so', '.dylib', '.dll', '.exe', '.pdb', '.class', '.pyc', '.tsbuildinfo']);
const maxFile = 5 * 1024 * 1024;
const maxTotal = 50 * 1024 * 1024;
type Entry = { path: string; mode: number; link?: string };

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

export async function saveSandboxLocalFiles(
    dataDir: string,
    record: SandboxInfo,
    worktrees: Array<{ dir: string; snapshot: boolean }>,
    git: SandboxGitRunner,
    verify = false,
): Promise<number> {
    const root = path.resolve(record.rootPath);
    if (!fs.existsSync(root)) {return 0;}
    const destination = backupPath(dataDir, record.id);
    const parent = path.dirname(destination);
    await fs.promises.mkdir(parent, { recursive: true, mode: 0o700 });
    await fs.promises.chmod(parent, 0o700);
    const stagePrefix = `.${record.id}-pending-`;
    const stage = await fs.promises.mkdtemp(path.join(parent, stagePrefix));
    await fs.promises.chmod(stage, 0o700);
    const entries: Entry[] = [];
    const seen = new Set<string>();
    let total = 0;
    try {
        const add = async (file: string, boundary = root): Promise<void> => {
            const relative = path.relative(root, file);
            if (!relative || relative.startsWith(`..${path.sep}`) || relative === '..' || path.isAbsolute(relative)) {throw new Error('Invalid local file path');}
            if (path.relative(boundary, file).split(path.sep).some(part => generated.has(part))) {return;}
            if (seen.has(relative)) {return;}
            seen.add(relative);
            const stat = await fs.promises.lstat(file);
            if (stat.isDirectory()) {
                if (generated.has(path.basename(file))) {return;}
                for (const name of await fs.promises.readdir(file)) {await add(path.join(file, name), boundary);}
                return;
            }
            const target = path.join(stage, 'files', relative);
            if (stat.isSymbolicLink()) {
                const link = await fs.promises.readlink(file);
                const size = Buffer.byteLength(link);
                if (size > maxFile || (total += size) > maxTotal) {throw new Error('Local files exceed the backup size limit');}
                entries.push({ path: relative, mode: 0, link });
                return;
            }
            if (!stat.isFile()) {return;}
            if (compiled.has(path.extname(file).toLowerCase())) {return;}
            const handle = await fs.promises.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
            try {
                const initial = await handle.stat();
                if (!initial.isFile() || initial.ino !== stat.ino || initial.dev !== stat.dev) {throw new Error('A local file changed during backup');}
                const header = Buffer.alloc(4);
                const { bytesRead } = await handle.read(header, 0, 4, 0);
                if (isBinary(header.subarray(0, bytesRead))) {return;}
                if (initial.size > maxFile || (total += initial.size) > maxTotal) {throw new Error('Local files exceed the backup size limit');}
                const content = await handle.readFile();
                const final = await handle.stat();
                if (content.length !== initial.size || final.size !== initial.size || final.mtimeMs !== initial.mtimeMs) {throw new Error('A local file changed during backup');}
                await fs.promises.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
                await fs.promises.writeFile(target, content, { mode: 0o600, flag: 'wx' });
                entries.push({ path: relative, mode: initial.mode & 0o7777 });
            } finally {
                await handle.close();
            }
        };
        const treeDirs = worktrees.map(tree => path.resolve(tree.dir));
        const outside = async (dir: string): Promise<void> => {
            for (const name of await fs.promises.readdir(dir)) {
                const full = path.join(dir, name);
                if (treeDirs.includes(full)) {continue;}
                if (treeDirs.some(tree => tree.startsWith(`${full}${path.sep}`))) {
                    if (!(await fs.promises.lstat(full)).isDirectory()) {throw new Error('A checkout path is not a directory');}
                    await outside(full);
                } else {await add(full);}
            }
        };
        await outside(root);
        const check = async (dir: string, snapshot: boolean): Promise<void> => {
            if (!snapshot && await git(['status', '--porcelain', '--untracked-files=normal'], dir)) {throw new Error('A nested or read-only checkout has unsaved changes');}
            const ignored = await git(['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '--no-empty-directory', '-z'], dir);
            for (const name of ignored.split('\0').filter(Boolean)) {await add(path.resolve(dir, name), dir);}
            const indexed = await git(['ls-files', '--stage', '-z'], dir);
            for (const entry of indexed.split('\0')) {
                if (!entry.startsWith('160000 ')) {continue;}
                const tab = entry.indexOf('\t');
                if (tab < 0) {throw new Error('Invalid submodule entry');}
                const submodule = path.resolve(dir, entry.slice(tab + 1));
                const relative = path.relative(dir, submodule);
                if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {throw new Error('Invalid submodule path');}
                if (!fs.existsSync(submodule)) {continue;}
                if (!(await fs.promises.lstat(submodule)).isDirectory()) {throw new Error('Invalid submodule directory');}
                if (!fs.existsSync(path.join(submodule, '.git'))) {
                    if ((await fs.promises.readdir(submodule)).length) {await add(submodule);}
                } else {await check(submodule, false);}
            }
        };
        for (const tree of worktrees) {await check(tree.dir, tree.snapshot);}
        entries.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
        if (verify) {
            if (fs.existsSync(destination) !== (entries.length > 0)) {throw new Error('Local files changed during backup');}
            if (entries.length) {
                const saved = await fs.promises.readFile(path.join(destination, 'manifest.json'), 'utf8');
                if (saved !== JSON.stringify(entries)) {throw new Error('Local files changed during backup');}
                for (const entry of entries) {
                    if (entry.link !== undefined) {continue;}
                    const previous = await fs.promises.readFile(path.join(destination, 'files', entry.path));
                    const current = await fs.promises.readFile(path.join(stage, 'files', entry.path));
                    if (!previous.equals(current)) {throw new Error('Local files changed during backup');}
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
    const root = path.resolve(record.rootPath);
    const conflicts: Entry[] = [];
    for (const entry of entries) {
        const target = path.resolve(root, entry.path);
        const relative = path.relative(root, target);
        if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {throw new Error('Invalid saved file path');}
        let current = root;
        const parts = relative.split(path.sep);
        let blocked = false;
        for (const part of parts.slice(0, -1)) {
            current = path.join(current, part);
            try {await fs.promises.mkdir(current, { mode: 0o700 });} catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {throw error;}
            }
            if (!(await fs.promises.lstat(current)).isDirectory()) {blocked = true; break;}
        }
        if (blocked) {conflicts.push(entry); continue;}
        try {
            if (entry.link !== undefined) {await fs.promises.symlink(entry.link, target);}
            else {
                await fs.promises.copyFile(path.join(backup, 'files', relative), target, fs.constants.COPYFILE_EXCL);
                await fs.promises.chmod(target, entry.mode);
            }
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {throw error;}
            const stat = await fs.promises.lstat(target);
            const identical = entry.link !== undefined
                ? stat.isSymbolicLink() && await fs.promises.readlink(target) === entry.link
                : stat.isFile() && !stat.isSymbolicLink()
                    && (await fs.promises.readFile(target)).equals(await fs.promises.readFile(path.join(backup, 'files', relative)))
                    && (stat.mode & 0o7777) === entry.mode;
            if (!identical) {conflicts.push(entry);}
        }
    }
    if (conflicts.length) {
        await fs.promises.mkdir(conflictsDir, { recursive: true, mode: 0o700 });
        const batch = await fs.promises.mkdtemp(path.join(conflictsDir, 'saved-'));
        for (const entry of conflicts) {
            if (entry.link !== undefined) {continue;}
            const file = path.join(batch, 'files', entry.path);
            await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
            await fs.promises.copyFile(path.join(backup, 'files', entry.path), file, fs.constants.COPYFILE_EXCL);
            await fs.promises.chmod(file, 0o600);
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
