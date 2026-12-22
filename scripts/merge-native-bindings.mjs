#!/usr/bin/env node
/**
 * Git merge driver for `packages/coc-native/src/native-bindings.ts`.
 *
 * The file is generated: one blank-line-separated block per `#[napi]` item,
 * in a fixed order. Two branches that each add an item next to the same
 * neighbour conflict under git's line merge, although nothing really clashes.
 * This driver merges per block instead, keyed by the declared name:
 *
 * - a block only one side added is inserted after its nearest earlier block
 *   that the result already has;
 * - a block one side changed (or removed) and the other left alone takes that
 *   side's version;
 * - a block both sides changed differently is a real conflict: the file is
 *   left with standard conflict markers there and the driver exits 1.
 *
 * Regenerating with `npm run build:native` stays the source of truth; CI
 * fails on any diff from it. Enable it once per clone:
 *
 *   git config merge.native-bindings.name "napi bindings block merge"
 *   git config merge.native-bindings.driver "node scripts/merge-native-bindings.mjs %O %A %B"
 *
 * Without that config, git ignores the attribute and merges lines as usual.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

const DECLARATION = /^export (?:declare )?(?:const enum|enum|class|function|interface|type|const) (\w+)/m;

/** Split into the header and keyed blocks; null when the shape is unexpected. */
export function parseBindings(text) {
    const parts = text.split('\n\n');
    const header = parts.shift();
    const seen = new Map();
    const blocks = [];
    for (const body of parts) {
        const match = DECLARATION.exec(body);
        if (!match) {
            return null;
        }
        const count = seen.get(match[1]) ?? 0;
        seen.set(match[1], count + 1);
        blocks.push({ key: `${match[1]}#${count}`, body });
    }
    return { header, blocks };
}

/**
 * Block-level three-way merge. Returns `{ text, conflicts }`; `text` is null
 * when a file doesn't have the generated shape (the caller then leaves git's
 * own merge to report it).
 */
export function mergeBindings(baseText, oursText, theirsText) {
    const base = parseBindings(baseText);
    const ours = parseBindings(oursText);
    const theirs = parseBindings(theirsText);
    if (!base || !ours || !theirs) {
        return { text: null, conflicts: 0 };
    }
    const baseMap = new Map(base.blocks.map(b => [b.key, b.body]));
    baseMap.set('#header', base.header);
    const theirsMap = new Map(theirs.blocks.map(b => [b.key, b.body]));
    const oursKeys = new Set(ours.blocks.map(b => b.key));
    let conflicts = 0;

    const pick = (key, mine, other) => {
        const was = baseMap.get(key);
        if (mine === other) return mine;
        if (other === was) return mine;
        if (mine === was) return other;
        conflicts++;
        return `<<<<<<< ours\n${mine ?? ''}\n=======\n${other ?? ''}\n>>>>>>> theirs`;
    };

    // Our order, with each block merged against theirs.
    const result = [];
    for (const { key, body } of ours.blocks) {
        const merged = pick(key, body, theirsMap.get(key));
        if (merged !== undefined) {
            result.push({ key, body: merged });
        }
    }
    // Their additions (absent from ours) go after their nearest earlier block.
    let anchor = -1;
    for (const { key, body } of theirs.blocks) {
        const at = result.findIndex(b => b.key === key);
        if (at >= 0) {
            anchor = at;
            continue;
        }
        if (oursKeys.has(key)) {
            continue; // we removed it
        }
        const merged = pick(key, undefined, body);
        if (merged === undefined) {
            continue; // they kept a block we deleted unchanged
        }
        // Blocks only we added sit in the same gap: keep the generator's
        // name order among them.
        const name = key.split('#')[0].toLowerCase();
        while (anchor + 1 < result.length) {
            const next = result[anchor + 1].key;
            if (baseMap.has(next) || theirsMap.has(next) || next.split('#')[0].toLowerCase() > name) break;
            anchor++;
        }
        result.splice(anchor + 1, 0, { key, body: merged });
        anchor++;
    }
    const header = pick('#header', ours.header, theirs.header);
    return { text: [header, ...result.map(b => b.body)].join('\n\n'), conflicts };
}

function main([basePath, oursPath, theirsPath]) {
    const { text, conflicts } = mergeBindings(
        fs.readFileSync(basePath, 'utf8'),
        fs.readFileSync(oursPath, 'utf8'),
        fs.readFileSync(theirsPath, 'utf8'),
    );
    if (text === null) {
        // Not the generated shape: fall back to git's own line merge.
        try {
            execFileSync('git', ['merge-file', oursPath, basePath, theirsPath], { stdio: 'ignore' });
            return 0;
        } catch {
            return 1;
        }
    }
    fs.writeFileSync(oursPath, text);
    return conflicts === 0 ? 0 : 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
    process.exitCode = main(process.argv.slice(2));
}
