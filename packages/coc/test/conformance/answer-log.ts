import { createHash } from 'crypto';
import { expect } from 'vitest';

/** One answer as a snapshot keeps it: times and `folders` (this machine's paths, longest first) named, a long body by its hash. */
export function loggedAnswer(name: string, status: number, body: string, folders: Record<string, string> = {}): string {
    const plain = (text: string) => {
        for (const [folder, as] of Object.entries(folders)) {
            for (const written of [folder, encodeURIComponent(folder)]) {text = text.replaceAll(written, as);}
        }
        return text.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, 'TIME').replace(/"mtimeMs":[\d.]+/g, '"mtimeMs":0').replace(/"revision":"\d{10,}[\d.]*"/g, '"revision":"TIME"');
    };
    const text = plain(body);
    return `${plain(name)} | ${status} ${text.length > 1500 ? `${text.length} characters, ${createHash('sha256').update(text).digest('hex')}` : text}`;
}

/**
 * Compares the log with the test's snapshot, except on Windows, whose paths
 * differ. There the snapshot counts as checked: an unused one fails the run.
 */
export function expectLogged(log: unknown): void {
    if (process.platform !== 'win32') {
        expect(log).toMatchSnapshot();
        return;
    }
    const { snapshotState, currentTestName } = expect.getState();
    snapshotState.markSnapshotsAsCheckedForTest(currentTestName!);
}
