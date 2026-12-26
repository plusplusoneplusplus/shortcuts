/** What the `coc` script itself says to the user, on stderr. */
const isWindows = process.platform === 'win32';

export function printError(message: string): void {
    process.stderr.write(`\x1b[31m${isWindows ? '×' : '✗'}\x1b[0m ${message}\n`);
}

export function printInfo(message: string): void {
    process.stderr.write(`\x1b[34m${isWindows ? 'i' : 'ℹ'}\x1b[0m ${message}\n`);
}
