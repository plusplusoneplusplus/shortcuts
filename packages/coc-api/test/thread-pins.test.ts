/**
 * Thread pins on the wire: a sandbox chat's pin time and its pending
 * question batch, a sandbox thread's pin and a project's pinned threads
 * each keep their own field, in binary and in JSON.
 */

import { describe, it, expect } from 'vitest';
import { create, fromBinary, fromJson, toBinary, toJson } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { ProjectSchema, SandboxChatSchema, SandboxThreadSchema } from '../src/index';

const at = timestampFromDate(new Date('2026-12-18T06:00:00Z'));

describe('thread pins on the wire', () => {
    it('keeps a sandbox chat\'s pin apart from its pending question batch', () => {
        const chat = create(SandboxChatSchema, { chatId: 'c1', pendingQuestions: 1, pendingQuestionBatch: 'batch-1', pinnedAt: at });
        const decoded = fromBinary(SandboxChatSchema, toBinary(SandboxChatSchema, chat));
        expect(decoded.pendingQuestionBatch).toBe('batch-1');
        expect(decoded.pinnedAt).toEqual(at);
        const json = toJson(SandboxChatSchema, chat) as Record<string, unknown>;
        expect(json).toMatchObject({ pendingQuestionBatch: 'batch-1', pinnedAt: '2026-12-18T06:00:00Z' });
        expect(fromJson(SandboxChatSchema, json).pinnedAt).toEqual(at);
    });

    it('carries a sandbox thread\'s pin and its sandbox chats\' pins', () => {
        const thread = create(SandboxThreadSchema, {
            id: 'l1', pinnedAt: at,
            sandboxChats: [create(SandboxChatSchema, { chatId: 'c2', pendingQuestionBatch: 'batch-2' })],
        });
        const decoded = fromBinary(SandboxThreadSchema, toBinary(SandboxThreadSchema, thread));
        expect(decoded.pinnedAt).toEqual(at);
        expect(decoded.sandboxChats[0].pinnedAt).toBeUndefined();
        expect(decoded.sandboxChats[0].pendingQuestionBatch).toBe('batch-2');
    });

    it('carries a project\'s pinned threads by thread id', () => {
        const project = create(ProjectSchema, { id: 'group-p', pinnedThreads: { 'sandbox:l1': { pinnedAt: at } } });
        const decoded = fromBinary(ProjectSchema, toBinary(ProjectSchema, project));
        expect(Object.keys(decoded.pinnedThreads)).toEqual(['sandbox:l1']);
        expect(decoded.pinnedThreads['sandbox:l1']?.pinnedAt).toEqual(at);
    });
});
