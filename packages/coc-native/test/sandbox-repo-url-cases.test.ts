import { describe, it, expect } from 'vitest';
import { sandboxParseRepoUrl as parseSandboxRepoUrl } from '../src/sandbox-repo-url';

describe('parseSandboxRepoUrl', () => {
    it.each([
        ['https://github.com/acme/app.git', 'github.com', ['acme', 'app']],
        ['https://github.com/acme/app', 'github.com', ['acme', 'app']],
        ['http://git.example.test/team/app/', 'git.example.test', ['team', 'app']],
        ['https://user@Dev.Azure.com/org/proj/_git/repo', 'dev.azure.com', ['org', 'proj', '_git', 'repo']],
        ['ssh://git@github.com:22/acme/app.git', 'github.com', ['acme', 'app']],
        ['git@github.com:acme/app.git', 'github.com', ['acme', 'app']],
        ['github.com:acme/app', 'github.com', ['acme', 'app']],
    ])('accepts %s', (url, host, segments) => {
        const parsed = parseSandboxRepoUrl(url);
        expect(parsed.ok).toBe(true);
        if (!parsed.ok) return;
        expect(parsed.value.host).toBe(host);
        expect(parsed.value.segments).toEqual(segments);
        expect(parsed.value.name).toBe(segments.at(-1));
        expect(parsed.value.url).toBe(url);
    });

    it.each([
        ['', 'required'],
        [undefined, 'required'],
        ['/home/me/repo', 'local paths'],
        ['./repo', 'local paths'],
        ['C:\\repos\\app', 'local paths'],
        ['C:/repos/app', 'local paths'],
        ['file:///tmp/repo', 'scheme "file"'],
        ['git://github.com/acme/app', 'scheme "git"'],
        ['ext::sh -c touch% /tmp/x', 'spaces'],
        ['ext::sh', 'ext::'],
        ['-uhttps://github.com/acme/app', 'start with "-"'],
        ['git@github.com:acme/../app', 'repository path'],
        ['https://github.com/', 'repository path'],
        ['https://github.com/acme/a%20b', 'repository path'],
    ])('refuses %s', (url, message) => {
        const parsed = parseSandboxRepoUrl(url);
        expect(parsed.ok).toBe(false);
        if (parsed.ok) return;
        expect(parsed.error).toContain(message);
    });

    it.each([
        ['https://msazure.visualstudio.com/DefaultCollection/One/_git/_optimized/Storage-XStore',
            'https://msazure.visualstudio.com/DefaultCollection/One/_git/Storage-XStore', 'msazure.visualstudio.com', ['DefaultCollection', 'One', '_git', 'Storage-XStore']],
        ['https://dev.azure.com/org/proj/_git/_full/repo.git',
            'https://dev.azure.com/org/proj/_git/repo.git', 'dev.azure.com', ['org', 'proj', '_git', 'repo']],
        ['https://user@dev.azure.com/org/proj/_git/_Optimized/repo',
            'https://user@dev.azure.com/org/proj/_git/repo', 'dev.azure.com', ['org', 'proj', '_git', 'repo']],
    ])('clones the plain Azure DevOps URL for %s', (input, url, host, segments) => {
        const parsed = parseSandboxRepoUrl(input);
        expect(parsed.ok).toBe(true);
        if (!parsed.ok) return;
        expect(parsed.value).toEqual({ url, host, segments, name: segments.at(-1) });
    });

    it('gives the _optimized, _full and plain URLs of one ADO repo the same clone key', () => {
        const keys = [
            'https://dev.azure.com/org/proj/_git/_optimized/repo',
            'https://dev.azure.com/org/proj/_git/_full/repo',
            'https://dev.azure.com/org/proj/_git/repo',
        ].map(url => { const p = parseSandboxRepoUrl(url); return p.ok ? p.value.segments.join('/') : ''; });
        expect(new Set(keys)).toEqual(new Set(['org/proj/_git/repo']));
    });

    it('leaves other hosts and repos named like the view segments alone', () => {
        const other = parseSandboxRepoUrl('https://git.example.test/team/_git/_optimized/app');
        expect(other.ok && other.value.url).toBe('https://git.example.test/team/_git/_optimized/app');
        // A repo literally called _optimized (nothing after it) keeps its name.
        const noRepoPath = parseSandboxRepoUrl('https://dev.azure.com/org/proj/_git/_optimized');
        expect(noRepoPath.ok && noRepoPath.value.url).toBe('https://dev.azure.com/org/proj/_git/_optimized');
        const trailingSlash = parseSandboxRepoUrl('https://dev.azure.com/org/proj/_git/_optimized/');
        expect(trailingSlash.ok && trailingSlash.value.url).toBe('https://dev.azure.com/org/proj/_git/_optimized/');
    });
});
