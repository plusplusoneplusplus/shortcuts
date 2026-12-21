/**
 * `src/agents` (the former coc-agent-sdk package) stays a leaf of the coc
 * package: it may import its own files, Node built-ins, npm packages and the
 * workspace packages below coc, but never the server or the CLI.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const AGENTS_DIR = path.resolve(__dirname, '../../src/agents');
const ALLOWED_WORKSPACE = new Set(['coc-core', 'coc-shared', 'coc-native', 'forge']);
const SPECIFIER = /(?:from\s+|import\s*\(\s*|require\s*\(\s*)['"]([^'"]+)['"]/g;

function sourceFiles(dir: string): string[] {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) return sourceFiles(full);
        return entry.name.endsWith('.ts') ? [full] : [];
    });
}

function violations(): string[] {
    const found: string[] = [];
    for (const file of sourceFiles(AGENTS_DIR)) {
        const text = fs.readFileSync(file, 'utf8');
        for (const match of text.matchAll(SPECIFIER)) {
            const specifier = match[1];
            const where = `${path.relative(AGENTS_DIR, file)} -> ${specifier}`;
            if (specifier.startsWith('.')) {
                const target = path.resolve(path.dirname(file), specifier);
                if (target !== AGENTS_DIR && !target.startsWith(AGENTS_DIR + path.sep)) found.push(where);
            } else if (specifier.startsWith('@plusplusoneplusplus/')) {
                const name = specifier.slice('@plusplusoneplusplus/'.length).split('/')[0];
                if (!ALLOWED_WORKSPACE.has(name)) found.push(where);
            }
        }
    }
    return found;
}

describe('src/agents boundary', () => {
    it('finds the agent sources', () => {
        expect(sourceFiles(AGENTS_DIR).length).toBeGreaterThan(50);
    });

    it('imports nothing from the rest of coc or from packages above it', () => {
        expect(violations()).toEqual([]);
    });
});
