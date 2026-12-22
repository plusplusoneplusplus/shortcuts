import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** Replace a helper without changing the executable file currently in use. */
export function replaceBinary(source, destination) {
    const temporary = path.join(path.dirname(destination), `.${path.basename(destination)}.${randomUUID()}.tmp`);
    const fd = fs.openSync(temporary, 'wx');
    fs.closeSync(fd);
    try {
        fs.copyFileSync(source, temporary);
        if (process.platform !== 'win32') fs.chmodSync(temporary, 0o755);
        try {
            fs.renameSync(temporary, destination);
        } catch (error) {
            if (process.platform === 'win32' && ['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) {
                throw new Error(
                    `Could not replace ${destination}. On Windows, stop the running helper and retry.`,
                    { cause: error },
                );
            }
            throw error;
        }
    } finally {
        fs.rmSync(temporary, { force: true });
    }
}
