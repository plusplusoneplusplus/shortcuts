/**
 * Test helpers that run raw JSONL text through the native transcript parsers
 * (`@plusplusoneplusplus/coc-native`) by way of a temp file, so parser tests
 * can stay written against strings.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { NativeTranscriptStore, readCopilotSessionState } from '@plusplusoneplusplus/coc-native';
import type { ReconstructedConversationTurn } from '../../src/server/native-copilot-sessions/types';

async function withTempFile<T>(name: string, raw: string, read: (dir: string, file: string) => Promise<T>): Promise<T> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-native-transcript-test-'));
    try {
        const file = path.join(dir, name);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, raw);
        return await read(dir, file);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

const claude = new NativeTranscriptStore<ReconstructedConversationTurn>({ format: 'claude' });
const codex = new NativeTranscriptStore<ReconstructedConversationTurn>({ format: 'codex' });

/** Reconstruct Claude Code transcript JSONL text. */
export function parseClaudeTranscript(raw: string): Promise<ReconstructedConversationTurn[] | null> {
    return withTempFile('t.jsonl', raw, (_dir, file) => claude.readConversation(file));
}

/** Reconstruct Codex rollout JSONL text. */
export function parseCodexRollout(raw: string): Promise<ReconstructedConversationTurn[] | null> {
    return withTempFile('rollout-t.jsonl', raw, (_dir, file) => codex.readConversation(file));
}

/** Reconstruct GitHub Copilot `events.jsonl` text. */
export function reconstructTurns(raw: string): Promise<ReconstructedConversationTurn[] | null> {
    return withTempFile(path.join('s', 'events.jsonl'), raw, dir =>
        readCopilotSessionState<ReconstructedConversationTurn>(dir, 's'));
}
