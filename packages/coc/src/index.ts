#!/usr/bin/env node

/**
 * The `coc` command. coc-server runs every command
 * (packages/coc-native/rust/server); this process starts it and waits.
 */

import { runRustCli } from './commands/rust-cli';
import { serve } from './commands/serve';
import { printError } from './logger';

async function main(): Promise<void> {
    try {
        process.exit(await (process.argv[2] === 'serve' ? serve() : runRustCli()));
    } catch (error) {
        printError(error instanceof Error ? error.message : String(error));
        process.exit(1);
    }
}

void main();
