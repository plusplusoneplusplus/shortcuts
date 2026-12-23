/**
 * Provides colored console output for the CLI.
 */

// ============================================================================
// ANSI Color Codes
// ============================================================================

const COLORS = {
    reset: '\x1b[0m',
    bold: '\x1b[1m',
    dim: '\x1b[2m',

    red: '\x1b[31m',
    green: '\x1b[32m',
    yellow: '\x1b[33m',
    blue: '\x1b[34m',
    magenta: '\x1b[35m',
    cyan: '\x1b[36m',
    gray: '\x1b[90m',

    bgRed: '\x1b[41m',
    bgGreen: '\x1b[42m',
    bgYellow: '\x1b[43m',
} as const;

// ============================================================================
// Color Helpers
// ============================================================================

let colorEnabled = true;

export function setColorEnabled(enabled: boolean): void {
    colorEnabled = enabled;
}

export function isColorEnabled(): boolean {
    return colorEnabled;
}

function colorize(color: string, text: string): string {
    if (!colorEnabled) { return text; }
    return `${color}${text}${COLORS.reset}`;
}

export function red(text: string): string { return colorize(COLORS.red, text); }
export function green(text: string): string { return colorize(COLORS.green, text); }
export function yellow(text: string): string { return colorize(COLORS.yellow, text); }
export function blue(text: string): string { return colorize(COLORS.blue, text); }
export function cyan(text: string): string { return colorize(COLORS.cyan, text); }
export function gray(text: string): string { return colorize(COLORS.gray, text); }
export function bold(text: string): string { return colorize(COLORS.bold, text); }
export function dim(text: string): string { return colorize(COLORS.dim, text); }
export function magenta(text: string): string { return colorize(COLORS.magenta, text); }

// ============================================================================
// Symbols (cross-platform)
// ============================================================================

const isWindows = process.platform === 'win32';

export const SYMBOLS = {
    success: isWindows ? '√' : '✓',
    error: isWindows ? '×' : '✗',
    warning: isWindows ? '‼' : '⚠',
    info: isWindows ? 'i' : 'ℹ',
    arrow: isWindows ? '>' : '→',
    bullet: isWindows ? '*' : '•',
} as const;

// ============================================================================
// Print Helpers (user-facing output)
// ============================================================================

/**
 * Print a success message to stderr
 */
export function printSuccess(message: string): void {
    process.stderr.write(`${green(SYMBOLS.success)} ${message}\n`);
}

/**
 * Print an error message to stderr
 */
export function printError(message: string): void {
    process.stderr.write(`${red(SYMBOLS.error)} ${message}\n`);
}

/**
 * Print a warning message to stderr
 */
export function printWarning(message: string): void {
    process.stderr.write(`${yellow(SYMBOLS.warning)} ${message}\n`);
}

/**
 * Print an info message to stderr
 */
export function printInfo(message: string): void {
    process.stderr.write(`${blue(SYMBOLS.info)} ${message}\n`);
}

/**
 * Print a header/title to stderr
 */
export function printHeader(title: string): void {
    process.stderr.write(`\n${bold(title)}\n`);
}

/**
 * Print a key-value pair to stderr
 */
export function printKeyValue(key: string, value: string): void {
    process.stderr.write(`  ${gray(key + ':')} ${value}\n`);
}
