#!/usr/bin/env node

/**
 * CoC (Copilot of Copilot) CLI Entry Point
 *
 * Usage:
 *   coc serve            Start the CoC server and dashboard
 */

import { createProgram, EXIT_CODES } from './cli';
import { printError } from './logger';

async function main(): Promise<void> {
    try {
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
