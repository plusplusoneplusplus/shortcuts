import { exec } from 'child_process';
import { printInfo } from '../logger';

/**
 * Open the default browser to the given URL.
 * Cross-platform: uses `open` on macOS, `start` on Windows, `xdg-open` on Linux.
 */
export function openBrowser(url: string): void {
    const platform = process.platform;
    let command: string;

    if (platform === 'darwin') {
        command = `open "${url}"`;
    } else if (platform === 'win32') {
        command = `start "" "${url}"`;
    } else {
        command = `xdg-open "${url}"`;
    }

    exec(command, (error: Error | null) => {
        if (error) {
            printInfo(`Could not open browser automatically. Open ${url} manually.`);
        }
    });
}
