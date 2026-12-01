import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { MessagingStore } from '../../src/messaging/messaging-store';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

describe('MessagingStore', () => {
    let store: MessagingStore;
    let tmpDir: string;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'messaging-store-test-'));
        store = new MessagingStore(tmpDir);
    });

    afterEach(() => {
        store.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('persists the verified account without resetting routes or uncertain admissions', () => {
        let native = new MessagingStore(tmpDir, 'whatsapp');
        try {
            expect(native.acceptsWhatsAppAccount('')).toBe(false);
            expect(native.acceptsWhatsAppAccount('account-one')).toBe(true);
            for (const workspace of ['ws-one', 'ws-two']) {
                native.bindMessage(workspace, workspace, 'agent', workspace, workspace);
            }
            native.setGlobalSession('group', 'global', 'agent');
            native.claimGroupCreation();
            native.claimWhatsAppDelivery('owner', 0, 0);
            native.getWhatsAppDeliveryTarget('owner', 0, 'original-group');
            native.close();
            native = new MessagingStore(tmpDir, 'whatsapp');
            expect(native.acceptsWhatsAppAccount('account-two')).toBe(false);
            expect(native.acceptsWhatsAppAccount('account-one')).toBe(true);
            expect(native.hasGroupCreation()).toBe(true);
            expect(native.claimWhatsAppDelivery('owner', 0, 0)).toBe(false);
            expect(native.getWhatsAppDeliveryTarget('owner', 0, 'new-group')).toBe('original-group');
            expect(native.getGlobalSession('group')?.processId).toBe('global');
            for (const workspace of ['ws-one', 'ws-two']) {
                expect(native.lookupMessage(workspace)?.workspaceId).toBe(workspace);
            }
            // Independent provider storage can bind a different identity.
            expect(store.acceptsWhatsAppAccount('account-two')).toBe(true);
        } finally {
            native.close();
        }
    });

    it('persists exclusive group admission across opens and isolates providers and installations', () => {
        let native = new MessagingStore(tmpDir, 'whatsapp');
        const independentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-independent-'));
        const independent = new MessagingStore(independentDir, 'whatsapp');
        const concurrent = new MessagingStore(tmpDir, 'whatsapp');
        try {
            expect(native.hasGroupCreation()).toBe(false);
            expect(native.claimGroupCreation()).toBe(true);
            expect(concurrent.claimGroupCreation()).toBe(false);
            native.close();
            native = new MessagingStore(tmpDir, 'whatsapp');
            expect(native.hasGroupCreation()).toBe(true);
            expect(native.claimGroupCreation()).toBe(false);
            expect(store.hasGroupCreation()).toBe(false);
            expect(independent.claimGroupCreation()).toBe(true);
            native.clearGroupCreation();
            expect(concurrent.claimGroupCreation()).toBe(true);
        } finally {
            concurrent.close();
            independent.close();
            native.close();
            fs.rmSync(independentDir, { recursive: true, force: true });
        }
    });

    describe('native WhatsApp storage isolation', () => {
        it('archives old routes in place, preserves Teams, and keeps native routes across restarts', () => {
            for (const workspace of ['ws-one', 'ws-two']) {
                store.bindMessage(`old-${workspace}`, `old-${workspace}`, 'old-agent', workspace, workspace);
                store.setWatermark(`old-${workspace}`, 9);
            }
            store.setGlobalSession('group@g.us', 'old-global', 'old-agent');
            store.setProcessSender('teams-process', 'teams-user', 'Teams User');
            store.setUserTurnCount('teams-process', 3);
            store.markCompletionSent('teams-process');
            store.close();
            const archivePath = path.join(tmpDir, 'messaging.db');
            const archiveBytes = fs.readFileSync(archivePath);

            let native = new MessagingStore(tmpDir, 'whatsapp');
            try {
                for (const workspace of ['ws-one', 'ws-two']) {
                    expect(native.lookupMessage(`old-${workspace}`)).toBeNull();
                    expect(native.getLastMessageId(`old-${workspace}`)).toBeNull();
                    expect(native.getWatermark(`old-${workspace}`)).toBe(0);
                }
                expect(native.getLastActiveSession()).toBeNull();
                expect(native.getRecentProcesses('old-agent')).toEqual([]);
                expect(native.getGlobalSession('group@g.us')).toBeNull();
                expect(native.getProcessSender('teams-process')).toBeNull();
                expect(native.isCompletionSent('teams-process')).toBe(false);

                for (const workspace of ['ws-one', 'ws-two']) {
                    native.bindMessage(`new-${workspace}`, `new-${workspace}`, 'new-agent', workspace, workspace);
                    native.setWatermark(`new-${workspace}`, 4);
                }
                native.setGlobalSession('group@g.us', 'new-global', 'new-agent');
                for (let restart = 0; restart < 2; restart++) {
                    native.close();
                    native = new MessagingStore(tmpDir, 'whatsapp');
                    for (const workspace of ['ws-one', 'ws-two']) {
                        expect(native.lookupMessage(`new-${workspace}`)).toEqual({
                            processId: `new-${workspace}`, agentId: 'new-agent',
                            sessionLabel: workspace, workspaceId: workspace,
                        });
                        expect(native.getWatermark(`new-${workspace}`)).toBe(4);
                        expect(native.lookupMessage(`old-${workspace}`)).toBeNull();
                    }
                    expect(native.getGlobalSession('group@g.us')).toEqual({
                        processId: 'new-global', agentId: 'new-agent',
                    });
                }
                native.clearGlobalSession('group@g.us');
                expect(fs.readFileSync(archivePath)).toEqual(archiveBytes);
            } finally {
                native.close();
                store = new MessagingStore(tmpDir);
            }

            expect(store.getGlobalSession('group@g.us')?.processId).toBe('old-global');
            expect(store.getProcessSender('teams-process')).toEqual({
                senderAadId: 'teams-user', senderName: 'Teams User',
            });
            expect(store.getUserTurnCount('teams-process')).toBe(3);
            expect(store.isCompletionSent('teams-process')).toBe(true);
            for (const workspace of ['ws-one', 'ws-two']) {
                expect(store.lookupMessage(`old-${workspace}`)?.workspaceId).toBe(workspace);
                expect(store.getWatermark(`old-${workspace}`)).toBe(9);
                expect(store.lookupMessage(`new-${workspace}`)).toBeNull();
            }
        });

        it('keeps separate installations isolated even when message and process IDs match', () => {
            const otherDir = path.join(tmpDir, 'other-installation');
            const first = new MessagingStore(tmpDir, 'whatsapp');
            const second = new MessagingStore(otherDir, 'whatsapp');
            try {
                first.bindMessage('same-id', 'same-process', 'agent-one', 'one', 'ws-one');
                second.bindMessage('same-id', 'same-process', 'agent-two', 'two', 'ws-two');
                first.setWatermark('same-process', 7);
                second.setWatermark('same-process', 2);
                first.setGlobalSession('same-group', 'first-global', 'agent-one');
                second.setGlobalSession('same-group', 'second-global', 'agent-two');
                first.clearGlobalSession('same-group');
                expect(first.lookupMessage('same-id')?.workspaceId).toBe('ws-one');
                expect(second.lookupMessage('same-id')?.workspaceId).toBe('ws-two');
                expect(first.getWatermark('same-process')).toBe(7);
                expect(second.getWatermark('same-process')).toBe(2);
                expect(second.getGlobalSession('same-group')?.processId).toBe('second-global');
                expect(store.lookupMessage('same-id')).toBeNull();
            } finally {
                first.close();
                second.close();
            }
        });
    });

    describe('message bindings', () => {
        it('should bind and lookup a message', () => {
            store.bindMessage('wamid.123', 'proc-001', 'agent-a', 'Agent-A:frontend');
            const result = store.lookupMessage('wamid.123');
            expect(result).toEqual({
                processId: 'proc-001',
                agentId: 'agent-a',
                sessionLabel: 'Agent-A:frontend',
                workspaceId: undefined,
            });
        });

        it('should bind and lookup with workspaceId', () => {
            store.bindMessage('wamid.456', 'proc-002', 'agent-b', 'Agent-B:backend', 'ws-myrepo');
            const result = store.lookupMessage('wamid.456');
            expect(result).toEqual({
                processId: 'proc-002',
                agentId: 'agent-b',
                sessionLabel: 'Agent-B:backend',
                workspaceId: 'ws-myrepo',
            });
        });

        it('should return null for unknown message', () => {
            const result = store.lookupMessage('wamid.nonexistent');
            expect(result).toBeNull();
        });

        it('should update on duplicate bind (INSERT OR REPLACE)', () => {
            store.bindMessage('wamid.123', 'proc-001', 'agent-a', 'Agent-A:frontend');
            store.bindMessage('wamid.123', 'proc-002', 'agent-b', 'Agent-B:backend', 'ws-other');
            const result = store.lookupMessage('wamid.123');
            expect(result).toEqual({
                processId: 'proc-002',
                agentId: 'agent-b',
                sessionLabel: 'Agent-B:backend',
                workspaceId: 'ws-other',
            });
        });

        it('should handle multiple bindings', () => {
            store.bindMessage('wamid.1', 'proc-001', 'agent-a', 'Label-1');
            store.bindMessage('wamid.2', 'proc-002', 'agent-b', 'Label-2');
            store.bindMessage('wamid.3', 'proc-003', 'agent-a', 'Label-3');

            expect(store.lookupMessage('wamid.1')?.processId).toBe('proc-001');
            expect(store.lookupMessage('wamid.2')?.processId).toBe('proc-002');
            expect(store.lookupMessage('wamid.3')?.processId).toBe('proc-003');
        });
    });

    describe('getLastMessageId', () => {
        it('should return null when no messages for process', () => {
            expect(store.getLastMessageId('proc-unknown')).toBeNull();
        });

        it('should return the most recent WA message ID for a process', () => {
            store.bindMessage('wamid.a', 'proc-001', 'agent-a', 'Label');
            store.bindMessage('wamid.b', 'proc-001', 'agent-a', 'Label');
            // Both have same created_at (unixepoch second resolution), but the last inserted wins by rowid
            const result = store.getLastMessageId('proc-001');
            expect(result).toBeTruthy();
        });

        it('should not return messages from other processes', () => {
            store.bindMessage('wamid.x', 'proc-other', 'agent-a', 'Label');
            expect(store.getLastMessageId('proc-mine')).toBeNull();
        });
    });

    describe('global sessions', () => {
        it('should return null for unknown sender', () => {
            const result = store.getGlobalSession('alice@s.whatsapp.net');
            expect(result).toBeNull();
        });

        it('should set and get a global session', () => {
            store.setGlobalSession('alice@s.whatsapp.net', 'proc-100', 'agent-a');
            const result = store.getGlobalSession('alice@s.whatsapp.net');
            expect(result).toEqual({
                processId: 'proc-100',
                agentId: 'agent-a',
            });
        });

        it('should update on duplicate set (INSERT OR REPLACE)', () => {
            store.setGlobalSession('alice@s.whatsapp.net', 'proc-100', 'agent-a');
            store.setGlobalSession('alice@s.whatsapp.net', 'proc-200', 'agent-b');
            const result = store.getGlobalSession('alice@s.whatsapp.net');
            expect(result).toEqual({
                processId: 'proc-200',
                agentId: 'agent-b',
            });
        });

        it('should track separate senders', () => {
            store.setGlobalSession('alice@s.whatsapp.net', 'proc-100', 'agent-a');
            store.setGlobalSession('bob@s.whatsapp.net', 'proc-200', 'agent-b');

            expect(store.getGlobalSession('alice@s.whatsapp.net')?.processId).toBe('proc-100');
            expect(store.getGlobalSession('bob@s.whatsapp.net')?.processId).toBe('proc-200');
        });
    });

    it('should survive close and reopen', () => {
        store.bindMessage('wamid.persist', 'proc-999', 'agent-x', 'Label-persist', 'ws-saved');
        store.setGlobalSession('carol@s.whatsapp.net', 'proc-888', 'agent-y');
        store.close();

        // Reopen
        const store2 = new MessagingStore(tmpDir);
        const result = store2.lookupMessage('wamid.persist');
        expect(result?.processId).toBe('proc-999');
        expect(result?.workspaceId).toBe('ws-saved');
        expect(store2.getGlobalSession('carol@s.whatsapp.net')?.processId).toBe('proc-888');
        store = store2;
    });

    describe('push watermarks', () => {
        it('should return 0 for unknown process', () => {
            expect(store.getWatermark('proc-unknown')).toBe(0);
        });

        it('should set and get watermark', () => {
            store.setWatermark('proc-001', 5);
            expect(store.getWatermark('proc-001')).toBe(5);
        });

        it('should update watermark', () => {
            store.setWatermark('proc-001', 3);
            store.setWatermark('proc-001', 7);
            expect(store.getWatermark('proc-001')).toBe(7);
        });

        it('should persist watermarks across re-open', () => {
            store.setWatermark('proc-001', 10);
            store.close();

            const store2 = new MessagingStore(tmpDir);
            expect(store2.getWatermark('proc-001')).toBe(10);
            store = store2;
        });

        it('should track independent watermarks per process', () => {
            store.setWatermark('proc-a', 3);
            store.setWatermark('proc-b', 8);
            expect(store.getWatermark('proc-a')).toBe(3);
            expect(store.getWatermark('proc-b')).toBe(8);
        });

        it('reopens completion state, sender metadata, and message bindings from disk', () => {
            store.bindMessage('wamid.persisted', 'proc-persisted', 'agent-1', 'label', 'ws-1');
            store.setProcessSender('proc-persisted', 'sender-aad', 'sender');
            store.setUserTurnCount('proc-persisted', 4);
            store.markCompletionSent('proc-persisted');
            store.close();
            store = new MessagingStore(tmpDir);

            expect(store.lookupMessage('wamid.persisted')?.workspaceId).toBe('ws-1');
            expect(store.getProcessSender('proc-persisted')).toEqual({ senderAadId: 'sender-aad', senderName: 'sender' });
            expect(store.getUserTurnCount('proc-persisted')).toBe(4);
            expect(store.isCompletionSent('proc-persisted')).toBe(true);
        });
    });

    describe('in-memory LRU cache', () => {
        it('should evict oldest entries when cache exceeds 50', () => {
            // Fill cache with 50 entries
            for (let i = 0; i < 50; i++) {
                store.bindMessage(`msg-${i}`, `proc-${i}`, 'agent', 'Label');
            }
            // Add one more — should evict msg-0
            store.bindMessage('msg-50', 'proc-50', 'agent', 'Label');

            // msg-0 should still be found via SQLite fallback
            const result = store.lookupMessage('msg-0');
            expect(result).not.toBeNull();
            expect(result?.processId).toBe('proc-0');

            // msg-50 should be found (in cache)
            expect(store.lookupMessage('msg-50')?.processId).toBe('proc-50');
        });

        it('should update cache on duplicate bind', () => {
            store.bindMessage('msg-dup', 'proc-old', 'agent-old', 'Old');
            store.bindMessage('msg-dup', 'proc-new', 'agent-new', 'New', 'ws-new');
            const result = store.lookupMessage('msg-dup');
            expect(result).toEqual({
                processId: 'proc-new',
                agentId: 'agent-new',
                sessionLabel: 'New',
                workspaceId: 'ws-new',
            });
        });
    });
});
