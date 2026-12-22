import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Code, ConnectError } from '@connectrpc/connect';
import { validateBrowserApprovalUrl } from '@plusplusoneplusplus/coc-shared/coc';
import {
    BrowserNavigationApprovals, addBrowserApprovedSite, browserApprovalSite,
    readBrowserApprovedSites, writeBrowserApprovedSites,
} from '../../../src/server/llm-tools/browser-navigation-approval';
import { SettingScopeKind, type SettingScope } from '@plusplusoneplusplus/coc-api';
import { createSettingKeys } from '../../../src/server/rpc/setting-keys';

/** Global "Always allow" list file, shared by every workspace. */
const getBrowserApprovedSitesPath = (dataDir: string) => path.join(dataDir, 'browser-approved-sites.json');

const DEFAULT_BROWSER_APPROVED_SITES = [
    'amazon.com', 'apple.com', 'atlassian.com', 'azure.com', 'bing.com', 'dropbox.com',
    'github.com', 'gmail.com', 'google.com', 'icloud.com', 'linkedin.com', 'live.com',
    'microsoft.com', 'microsoft365.com', 'microsoftonline.com', 'office.com', 'outlook.com',
    'salesforce.com', 'slack.com', 'youtube.com', 'zoom.us',
];

describe('browserApprovalSite', () => {
    it.each([
        ['https://mail.google.com/inbox', 'google.com'],
        ['https://google.com/', 'google.com'],
        ['https://GOOGLE.com./search?q=1', 'google.com'],
        ['http://news.bbc.co.uk:8080/a', 'bbc.co.uk'],
        ['https://user.github.io/project', 'user.github.io'],
        ['https://a.b.user.github.io/', 'user.github.io'],
        ['http://example.com', 'example.com'],
        ['https://example.com:8443', 'example.com'],
        ['http://10.0.0.1:8080/', '10.0.0.1'],
        ['http://192.168.1.20/', '192.168.1.20'],
        ['http://[2001:db8::1]/', '2001:db8::1'],
        ['http://intranet/', 'intranet'],
    ])('maps %s to %s', (url, site) => {
        expect(browserApprovalSite(url)).toBe(site);
    });

    it.each([
        'about:blank',
        'data:text/html,<p>hi</p>',
        'file:///tmp/page.html',
        'javascript:alert(1)',
        'http://localhost:3000/',
        'https://LOCALHOST/',
        'http://app.localhost/',
        'http://127.0.0.1:4000/',
        'http://127.1.2.3/',
        'http://[::1]:4000/',
        'http://[::ffff:127.0.0.1]/',
        'not a url',
        '',
    ])('never asks for %s', url => {
        expect(browserApprovalSite(url)).toBeNull();
    });

    it('treats http and https of one root domain as the same site', () => {
        expect(browserApprovalSite('http://www.example.org')).toBe(browserApprovalSite('https://docs.example.org:444/x'));
    });
});

function startWithEmptyList(dataDir: string): void {
    fs.writeFileSync(getBrowserApprovedSitesPath(dataDir), JSON.stringify({ sites: [] }));
}

describe('default browser approved sites', () => {
    let dataDir: string;

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-approval-defaults-'));
    });

    afterEach(() => {
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    it('allows the default sites when no list was saved, without writing a file', () => {
        expect(readBrowserApprovedSites(dataDir)).toEqual([...DEFAULT_BROWSER_APPROVED_SITES].sort());
        const approvals = new BrowserNavigationApprovals(dataDir);
        for (const url of ['https://login.microsoftonline.com/common/oauth2', 'https://accounts.google.com/signin', 'https://github.com/login', 'https://appleid.apple.com/']) {
            expect(approvals.isAllowed('ws1', 'p1', browserApprovalSite(url)!)).toBe(true);
        }
        expect(approvals.isAllowed('ws1', 'p1', 'example.com')).toBe(false);
        expect(fs.readdirSync(dataDir)).toEqual([]);
    });

    it('keeps a removed default removed and keeps defaults when adding a site', () => {
        addBrowserApprovedSite(dataDir, 'example.com');
        expect(readBrowserApprovedSites(dataDir)).toEqual([...DEFAULT_BROWSER_APPROVED_SITES, 'example.com'].sort());
        writeBrowserApprovedSites(dataDir, readBrowserApprovedSites(dataDir).filter(site => site !== 'google.com'));
        expect(readBrowserApprovedSites(dataDir)).not.toContain('google.com');
        expect(new BrowserNavigationApprovals(dataDir).isAllowed('ws1', 'p1', 'google.com')).toBe(false);
    });

    it('still reads a corrupt list as empty', () => {
        fs.writeFileSync(getBrowserApprovedSitesPath(dataDir), '{not json');
        expect(readBrowserApprovedSites(dataDir)).toEqual([]);
    });

    it('lists only canonical root domains, never shared-hosting suffixes', () => {
        for (const site of DEFAULT_BROWSER_APPROVED_SITES) {
            expect(validateBrowserApprovalUrl(`https://${site}/`)).toEqual({ site });
        }
        for (const shared of ['googleusercontent.com', 'sharepoint.com', 'okta.com', 'auth0.com', 'atlassian.net', 'github.io', 'amazonaws.com', 'windows.net']) {
            expect(DEFAULT_BROWSER_APPROVED_SITES).not.toContain(shared);
        }
    });
});

describe('BrowserNavigationApprovals', () => {
    let dataDir: string;

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-approvals-'));
        startWithEmptyList(dataDir);
    });

    afterEach(() => {
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    it('scopes "Allow once" to one conversation', () => {
        const approvals = new BrowserNavigationApprovals(dataDir);
        expect(approvals.isAllowed('ws1', 'p1', 'google.com')).toBe(false);
        approvals.allowOnce('ws1', 'p1', 'google.com');
        expect(approvals.isAllowed('ws1', 'p1', 'google.com')).toBe(true);
        expect(approvals.isAllowed('ws1', 'p2', 'google.com')).toBe(false);
        expect(approvals.isAllowed('ws2', 'p1', 'google.com')).toBe(false);
        expect(readBrowserApprovedSites(dataDir)).toEqual([]);
        approvals.forgetConversation('ws1', 'p1');
        expect(approvals.isAllowed('ws1', 'p1', 'google.com')).toBe(false);
    });

    it('keeps "Always allow" for every workspace and across restarts', () => {
        new BrowserNavigationApprovals(dataDir).allowAlways('GitHub.com');
        const restarted = new BrowserNavigationApprovals(dataDir);
        expect(restarted.isAllowed('ws1', 'p1', 'github.com')).toBe(true);
        expect(restarted.isAllowed('ws2', 'p9', 'github.com')).toBe(true);
        expect(readBrowserApprovedSites(dataDir)).toEqual(['github.com']);
    });

    it('stops allowing a site once it is removed from the global list', () => {
        const approvals = new BrowserNavigationApprovals(dataDir);
        approvals.allowAlways('bbc.co.uk');
        writeBrowserApprovedSites(dataDir, []);
        expect(approvals.isAllowed('ws1', 'p1', 'bbc.co.uk')).toBe(false);
    });

    it('stores a sorted, de-duplicated list and ignores corrupt files', () => {
        addBrowserApprovedSite(dataDir, 'b.com');
        addBrowserApprovedSite(dataDir, 'a.com');
        addBrowserApprovedSite(dataDir, 'b.com');
        expect(JSON.parse(fs.readFileSync(getBrowserApprovedSitesPath(dataDir), 'utf8'))).toEqual({ sites: ['a.com', 'b.com'] });
        expect(fs.readdirSync(dataDir)).toEqual(['browser-approved-sites.json']);
        fs.writeFileSync(getBrowserApprovedSitesPath(dataDir), '{not json');
        expect(readBrowserApprovedSites(dataDir)).toEqual([]);
        fs.writeFileSync(getBrowserApprovedSitesPath(dataDir), JSON.stringify({ sites: ['x.com', 3, '', 'x.com'] }));
        expect(readBrowserApprovedSites(dataDir)).toEqual(['x.com']);
    });
});

describe('SettingService browser.approvedSites', () => {
    let dataDir: string;
    let keys: ReturnType<typeof createSettingKeys>;
    const server = { kind: SettingScopeKind.SERVER } as SettingScope;

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-approval-rpc-'));
        startWithEmptyList(dataDir);
        keys = createSettingKeys({ dataDir });
    });

    afterEach(() => {
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    const list = async () => (await keys.read(server, ['browser.approvedSites']))[0]?.[1];
    const write = (sites: unknown) => keys.write(server, [['browser.approvedSites', sites as never]]);
    const codeOf = (promise: Promise<unknown>) => promise.then(() => undefined, (err: unknown) => (err instanceof ConnectError ? err.code : 'not a ConnectError'));

    it('lists and replaces always-allowed sites', async () => {
        addBrowserApprovedSite(dataDir, 'google.com');
        addBrowserApprovedSite(dataDir, 'bbc.co.uk');
        expect(await list()).toEqual(['bbc.co.uk', 'google.com']);
        await write(['bbc.co.uk']);
        expect(readBrowserApprovedSites(dataDir)).toEqual(['bbc.co.uk']);
    });

    it('stores canonical sites, persists across restart, deduplicates and preserves removal policy', async () => {
        await write(['https://MAIL.Google.com:443/inbox', 'http://GOOGLE.com./other']);
        expect(await list()).toEqual(['google.com']);
        const approvals = new BrowserNavigationApprovals(dataDir);
        expect(approvals.isAllowed('ws1', 'p1', browserApprovalSite('http://docs.google.com:8080/path')!)).toBe(true);
        expect(approvals.isAllowed('ws2', 'p2', 'google.com')).toBe(true);
        expect(approvals.isAllowed('ws2', 'p2', 'evilgoogle.com')).toBe(false);
        await write([]);
        expect(approvals.isAllowed('ws1', 'p1', 'google.com')).toBe(false);
    });

    it('restores the default list when the key is removed', async () => {
        await keys.write(server, [['browser.approvedSites', undefined]]);
        expect(await list()).toEqual([...DEFAULT_BROWSER_APPROVED_SITES].sort());
    });

    it.each([
        '', 'https://', 'https:example.com', 'https:///example.com',
        'ftp://example.com', 'file:///tmp/page', 'javascript:alert(1)',
        'https://user:pass@example.com', 'https://user@example.com', 'https://@example.com',
        '\nhttps://example.com', 'https://example.com/\\other',
        'https://*.example.com', 'https://%2A.example.com', 'https://com', 'https://co.uk', 'https://github.io',
        'https://bad_host.com', 'https://example..com', 'https://-bad.com',
        'https://example.com/\npath', 'https://localhost', 'http://127.0.0.1',
    ])('rejects unsafe manual URL %j without writing', async url => {
        expect(await codeOf(write(['example.com', url]))).toBe(Code.InvalidArgument);
        expect(fs.readdirSync(dataDir)).toEqual(['browser-approved-sites.json']);
        expect(readBrowserApprovedSites(dataDir)).toEqual([]);
    });

    it('rejects a value that is not a list of strings', async () => {
        expect(await codeOf(write('example.com'))).toBe(Code.InvalidArgument);
        expect(await codeOf(write([3]))).toBe(Code.InvalidArgument);
    });

    it('fails when persistence is unavailable', async () => {
        fs.rmSync(dataDir, { recursive: true });
        fs.writeFileSync(dataDir, 'not a directory');
        expect(await codeOf(write(['https://example.com']))).toBe('not a ConnectError');
    });
});

describe('manual approval URL validation uses navigation scope', () => {
    it.each([
        ['https://a.b.user.github.io/project', 'user.github.io'],
        ['https://GOOGLE.com./search', 'google.com'],
        ['http://10.0.0.1:8080/path', '10.0.0.1'],
        ['http://[2001:db8::1]/path', '2001:db8::1'],
        ['http://intranet/path', 'intranet'],
        ['https://例え.jp/path', 'xn--r8jz45g.jp'],
    ])('previews %s as %s', (url, site) => {
        expect(validateBrowserApprovalUrl(url)).toEqual({ site });
        expect(browserApprovalSite(url)).toBe(site);
    });
});
