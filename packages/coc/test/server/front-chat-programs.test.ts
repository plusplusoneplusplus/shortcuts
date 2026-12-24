import { describe, expect, it, vi } from 'vitest';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { ResolvedCLIConfig } from '@plusplusoneplusplus/coc-shared/coc';
import { canvasExtensionsFrontRegistration } from '../../src/server/canvas-extensions/front-registration';
import { chatTerminalFrontRegistration } from '../../src/server/processes/process-resume-handler';

/** What coc-server's RunCommand and LaunchTerminal ask Node for. */
describe('chat programs for coc-server', () => {
    const body = { workspaceId: 'w', chatId: 'c', name: 'note', args: '' };
    const open = (runCommand: Parameters<typeof canvasExtensionsFrontRegistration>[0]['canvasExtensions']['runCommand'], send = vi.fn(), request: object = body) => ({
        send,
        stop: canvasExtensionsFrontRegistration({
            dataDir: '/data', store: {} as ProcessStore, config: () => ({}) as ResolvedCLIConfig, canvasExtensions: { runCommand },
        }).streams!['canvas-command'](request as Record<string, unknown>, send),
    });

    it('answers how a command went', async () => {
        const done = open(async () => true);
        await vi.waitFor(() => expect(done.send).toHaveBeenCalledWith({ handled: true }));
        const failed = open(async () => { throw new Error('no such luck'); });
        await vi.waitFor(() => expect(failed.send).toHaveBeenCalledWith({ error: 'no such luck' }));
    });

    it('cancels a command whose caller is gone', () => {
        const runCommand = vi.fn(() => new Promise<boolean>(() => undefined));
        const { stop } = open(runCommand);
        const [, , , , signal] = runCommand.mock.calls[0] as unknown as [string, string, string, string, AbortSignal];
        expect(signal.aborted).toBe(false);
        stop!();
        expect(signal.aborted).toBe(true);
    });

    it('refuses a body without a chat', () => {
        const runCommand = vi.fn();
        expect(open(runCommand, vi.fn(), { ...body, chatId: undefined }).stop).toBeUndefined();
        expect(runCommand).not.toHaveBeenCalled();
    });

    it('says which agent a terminal starts, or why none', async () => {
        const ask = (defaultAgent: Parameters<typeof chatTerminalFrontRegistration>[0]['defaultAgent']) =>
            chatTerminalFrontRegistration({ defaultAgent }).queries!['terminal-launch']({});
        expect(await ask(async () => 'codex')).toEqual({ known: { provider: 'codex', folder: process.cwd() } });
        expect(await ask(async () => { throw new Error('no quota'); })).toEqual({ error: 'no quota' });
    });
});
