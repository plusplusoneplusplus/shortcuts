import * as os from 'os';
import * as path from 'path';

export function resolveHomePath(input: string): string {
    return input.startsWith('~') ? path.join(os.homedir(), input.slice(1)) : path.resolve(input);
}

/** CLI option, environment, saved setting, then the home directory default. */
export function resolveDataDir(explicit?: string, saved?: string): string {
    return resolveHomePath(explicit || process.env.COC_DATA_DIR || saved || '~/.coc');
}
