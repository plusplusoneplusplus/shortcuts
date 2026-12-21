import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/** Overrides the search with an exact executable. */
export const BROWSER_PATH_ENV = 'COC_BROWSER_PATH';

const LINUX_COMMANDS = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge'];

/** Playwright's own Chromium builds, newest revision first. */
function playwrightCandidates(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, home: string): string[] {
    const root = env.PLAYWRIGHT_BROWSERS_PATH || (platform === 'darwin' ? path.join(home, 'Library', 'Caches', 'ms-playwright')
        : platform === 'win32' ? path.join(env.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local'), 'ms-playwright')
            : path.join(home, '.cache', 'ms-playwright'));
    let revisions: string[];
    try { revisions = fs.readdirSync(root).filter(name => /^chromium-\d+$/.test(name)); } catch { return []; }
    revisions.sort((a, b) => Number(b.slice(9)) - Number(a.slice(9)));
    return revisions.flatMap(revision => {
        const dir = path.join(root, revision);
        let builds: string[];
        try { builds = fs.readdirSync(dir).filter(name => name.startsWith('chrome-')); } catch { return []; }
        return builds.flatMap(build => platform === 'darwin'
            ? [path.join(dir, build, 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
                path.join(dir, build, 'Chromium.app', 'Contents', 'MacOS', 'Chromium')]
            : [path.join(dir, build, platform === 'win32' ? 'chrome.exe' : 'chrome')]);
    });
}

function candidates(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, home: string): string[] {
    const installed = platform === 'darwin'
        ? ['Google Chrome', 'Chromium', 'Microsoft Edge'].flatMap(name =>
            [path.join('/Applications', `${name}.app`, 'Contents', 'MacOS', name), path.join(home, 'Applications', `${name}.app`, 'Contents', 'MacOS', name)])
        : platform === 'win32'
            ? [env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.LOCALAPPDATA].filter((dir): dir is string => !!dir).flatMap(dir =>
                [path.join(dir, 'Google', 'Chrome', 'Application', 'chrome.exe'), path.join(dir, 'Microsoft', 'Edge', 'Application', 'msedge.exe')])
            : LINUX_COMMANDS.flatMap(name => (env.PATH ?? '').split(path.delimiter).filter(Boolean).map(dir => path.join(dir, name)));
    return [...installed, ...playwrightCandidates(platform, env, home)];
}

function isExecutable(file: string): boolean {
    try {
        fs.accessSync(file, fs.constants.X_OK);
        return fs.statSync(file).isFile();
    } catch { return false; }
}

/** The Chrome or Chromium installed on this machine; throws a message saying how to get one. */
export function findChromium(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string {
    const override = env[BROWSER_PATH_ENV];
    if (override) {
        if (isExecutable(override)) return override;
        throw new Error(`${BROWSER_PATH_ENV} does not point to an executable file: ${override}`);
    }
    const found = candidates(platform, env, home).find(isExecutable);
    if (found) return found;
    throw new Error('No Chrome or Chromium found on this server. Install one, for example with '
        + `"npx playwright install --with-deps chromium", or set ${BROWSER_PATH_ENV} to its path.`);
}
