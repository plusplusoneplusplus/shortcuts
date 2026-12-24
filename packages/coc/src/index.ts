#!/usr/bin/env node

/**
 * CoC (Copilot of Copilot) CLI Entry Point
 *
 * Usage:
 *   coc serve            Start the CoC server and dashboard
 */

// Only what every command needs is loaded here: `coc serve` through
// coc-server never loads the CLI (commands/serve-launcher.ts), nor does a
// command coc-server has (commands/rust-cli.ts).
import { printError } from './logger';
import { runRustCli, usesRustCli } from './commands/rust-cli';
import { runServeLauncher, usesServeLauncher } from './commands/serve-launcher';
import { EXIT_CODES } from './exit-codes';

async function main(): Promise<void> {
    try {
        if (usesServeLauncher(process.argv, process.env)) {
            const exitCode = await runServeLauncher();
            if (exitCode !== undefined) {process.exit(exitCode);}
        }
        if (usesRustCli(process.argv, process.env)) {process.exit(await runRustCli());}
        const { createProgram } = await import('./cli');
        const program = createProgram();
        await program.parseAsync(process.argv);
    } catch (error) {
        if (error instanceof Error) {
            printError(error.message);
        } else {
            printError(String(error));
        }
        process.exit(EXIT_CODES.EXECUTION_ERROR);
    }
}

main();
