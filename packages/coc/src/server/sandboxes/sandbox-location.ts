/**
 * Where sandboxes and Git worktree sets are made (`sandboxes.location`,
 * Admin > Sandboxes). Empty means `<dataDir>/sandboxes`. A leading `~` is the
 * user's home folder; a relative path is taken from the data directory.
 */

import * as os from 'os';
import * as path from 'path';

export function resolveSandboxLocation(dataDir: string, location: string | undefined): string {
    const value = (location ?? '').trim();
    if (!value) {return path.join(dataDir, 'sandboxes');}
    if (value === '~') {return os.homedir();}
    if (value.startsWith('~/') || value.startsWith('~\\')) {return path.join(os.homedir(), value.slice(2));}
    return path.resolve(dataDir, value);
}
