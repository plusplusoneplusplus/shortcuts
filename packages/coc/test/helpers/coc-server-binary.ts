/** The built coc-server. No import from the test runner, so the Playwright fixtures can use it too. */
import * as fs from 'fs';
import * as path from 'path';
import { cocServerBinaryCandidates } from '@plusplusoneplusplus/coc-native';

const RUST_TARGET = path.resolve(__dirname, '../../../coc-native/rust/target');
const EXE = process.platform === 'win32' ? '.exe' : '';

/** The file changed last, so an old build never hides a new one. */
export function newestFile(candidates: readonly string[]): string | undefined {
    return candidates.filter(file => fs.existsSync(file))
        .map(file => ({ file, changed: fs.statSync(file).mtimeMs }))
        .sort((a, b) => b.changed - a.changed)[0]?.file;
}

/** `COC_SERVER_BIN`, else the newest build: `cargo build`'s, or `npm run build:native`'s in packages/coc-native. */
export function findCocServerBinary(): string | undefined {
    const fromEnv = process.env.COC_SERVER_BIN?.trim();
    if (fromEnv) {return fs.existsSync(fromEnv) ? fromEnv : undefined;}
    const cargo = ['debug', 'release'].map(profile => path.join(RUST_TARGET, profile, `coc-server${EXE}`));
    return newestFile([...cargo, ...cocServerBinaryCandidates()]);
}
