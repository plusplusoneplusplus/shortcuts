import { describe, it, expect } from 'vitest';
import { parseSandboxRepoUrl } from '../../../src/server/sandboxes/sandbox-url';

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
});
