/**
 * A coc-server that runs without a Node server (`COC_SERVER_WITHOUT_NODE`), with everything of it on
 * and the fake Copilot and Claude CLIs of other tests as its agents.
 */
import * as fs from 'fs';
import * as path from 'path';
import { writeFakeProgram } from '../helpers/fake-program';
import { everythingInRust } from '../helpers/rust-switches';
import { startRustFront, type RustFront } from './targets';

const FAKE_COPILOT = path.resolve(__dirname, '../../../coc-native/rust/core/tests/fixtures/copilot/fake-cli.cjs');
const FAKE_CLAUDE = path.resolve(__dirname, '../fixtures/claude-remote/fake-claude.cjs');

/**
 * Start one with its files in `dir`: `data`, the folder `repo` for the repo `repo`, whose settings are
 * `preferences`, and `cli.log` and `claude.log` with what the CLIs got.
 * `config` is added to its settings, `env` to its environment.
 */
export function startWithoutNode(dir: string, repo: string, preferences: object = {}, config = '', env: Record<string, string> = {}): Promise<RustFront> {
    for (const folder of [`data/repos/${repo}`, 'repo', 'home', 'node_modules/@plusplusoneplusplus/forge/resources']) {fs.mkdirSync(path.join(dir, folder), { recursive: true });}
    const platform = `${process.platform}-${process.arch}`;
    const programs = [
        [path.join(dir, 'node_modules/@github', `copilot-sdk-${platform}`, 'prebuilds', platform, 'copilot-runtime'), FAKE_COPILOT],
        [path.join(dir, 'node_modules/@anthropic-ai', `claude-agent-sdk-${platform}`, 'claude'), FAKE_CLAUDE],
    ];
    for (const [program, script] of programs) {
        // Windows can't write one that an agent of a server just killed still runs.
        if (!fs.existsSync(program) && !fs.existsSync(`${program}.exe`)) {writeFakeProgram(program, script);}
    }
    const entry = path.join(dir, 'entry.cjs');
    fs.writeFileSync(entry, 'throw new Error("this test runs without Node");\n');
    fs.writeFileSync(path.join(dir, 'data/config.yaml'), 'defaultProvider: copilot\nclaude:\n  enabled: true\ndangerousCommandGuard:\n  enabled: true\nskills:\n  autoUpdate: false\n  defaultSkills: []\n' + (config.includes('terminal:') ? '' : 'terminal:\n  enabled: false\n') + config);
    fs.writeFileSync(path.join(dir, `data/repos/${repo}/preferences.json`), JSON.stringify(preferences));
    return startRustFront('127.0.0.1', {
        ...everythingInRust(),
        COC_SERVER_WITHOUT_NODE: '1',
        HOME: path.join(dir, 'home'),
        USERPROFILE: path.join(dir, 'home'),
        COPILOT_GITHUB_TOKEN: 'fake',
        FAKE_COPILOT_LOG: path.join(dir, 'cli.log'),
        FAKE_COPILOT_LAST_LINE: '1',
        ANTHROPIC_API_KEY: 'fake',
        FAKE_CLAUDE_LOG: path.join(dir, 'claude.log'),
        FAKE_CLAUDE_LAST_LINE: '1',
        ...env,
    }, false, path.join(dir, 'data'), [], entry);
}

/**
 * One for a suite about files: with its data in `dataDir` and this machine's own home folder, and without agents.
 * The folder goes with the server.
 */
export async function startFilesServer(dataDir: string): Promise<Pick<RustFront, 'url' | 'kill' | 'close'>> {
    fs.writeFileSync(path.join(dataDir, 'config.yaml'), 'terminal:\n  enabled: false\nskills:\n  autoUpdate: false\n  defaultSkills: []\n');
    const entry = path.join(dataDir, 'entry.cjs');
    fs.writeFileSync(entry, 'throw new Error("this test runs without Node");\n');
    return startRustFront('127.0.0.1', { ...everythingInRust(), COC_SERVER_WITHOUT_NODE: '1' }, false, dataDir, [], entry);
}
