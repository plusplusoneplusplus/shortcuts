import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ChromiumProcess } from '../../../src/server/server-browser/chromium-process';

// The stand-ins for Chromium are shell scripts.
describe.skipIf(process.platform === 'win32')('a Chromium that cannot start', () => {
    let dir: string;
    beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-chromium-test-')); });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    async function startError(script: string): Promise<string> {
        const executable = path.join(dir, 'chromium');
        fs.writeFileSync(executable, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
        return ChromiumProcess.start({ executable, onEvent: () => {}, onExit: () => {} }).then(() => 'started', (error: Error) => error.message);
    }

    it('names the blocked sandbox and its fix, and never suggests running without it', async () => {
        const message = await startError(`echo '[1:1:FATAL] No usable sandbox! You can try using --no-sandbox.' >&2
i=0; while [ $i -lt 100 ]; do echo '#0 0x0000000000000000 a line of a long stack trace' >&2; i=$((i+1)); done; kill -ABRT $$`);
        expect(message).toContain(path.join(dir, 'chromium'));
        expect(message).toContain('AppArmor profile');
        expect(message).toContain('Install Google Chrome');
        expect(message).not.toContain('--no-sandbox');
    });

    it('passes on what Chromium said about anything else', async () => {
        expect(await startError("echo 'error while loading shared libraries: libnss3.so' >&2; exit 127"))
            .toBe('Chromium stopped (exit code 127): error while loading shared libraries: libnss3.so');
    });
});
