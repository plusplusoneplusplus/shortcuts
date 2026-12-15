/**
 * SettingService repo instructions: the `.github/coc/instructions*.md` files
 * in a repo checkout (base, ask, autopilot).
 */

import * as fs from 'fs';
import * as path from 'path';
import { Code, ConnectError, type ServiceImpl } from '@connectrpc/connect';
import type { SettingService } from '@plusplusoneplusplus/coc-api';
import type { RepoInstructions } from '@plusplusoneplusplus/coc-api';
import { INSTRUCTION_DIR, type ProcessStore } from '@plusplusoneplusplus/forge';

const MODES = ['base', 'ask', 'autopilot'] as const;
type Mode = typeof MODES[number];

const FILE: Record<Mode, string> = {
    base: 'instructions.md',
    ask: 'instructions-ask.md',
    autopilot: 'instructions-autopilot.md',
};

async function readMode(root: string, mode: Mode): Promise<string | undefined> {
    try {
        return await fs.promises.readFile(path.join(root, INSTRUCTION_DIR, FILE[mode]), 'utf-8');
    } catch {
        return undefined;
    }
}

async function readAll(root: string): Promise<Partial<RepoInstructions>> {
    const entries = await Promise.all(MODES.map(async m => [m, await readMode(root, m)] as const));
    return Object.fromEntries(entries.filter(([, v]) => v !== undefined));
}

type Rpcs = Pick<ServiceImpl<typeof SettingService>, 'getRepoInstructions' | 'updateRepoInstructions'>;

export function createRepoInstructionRpcs(store: Pick<ProcessStore, 'getWorkspaces'> | undefined): Rpcs {
    const rootOf = async (repoId: string): Promise<string> => {
        if (!repoId) {throw new ConnectError('repo_id is required', Code.InvalidArgument);}
        if (!store) {throw new ConnectError('repo instructions are not available on this server', Code.Unimplemented);}
        const ws = (await store.getWorkspaces()).find(w => w.id === repoId);
        if (!ws) {throw new ConnectError(`Unknown repo: ${repoId}`, Code.NotFound);}
        return ws.rootPath;
    };
    return {
        async getRepoInstructions(req) {
            return { instructions: await readAll(await rootOf(req.repoId)) };
        },

        async updateRepoInstructions(req) {
            const root = await rootOf(req.repoId);
            const mask = req.updateMask?.paths ?? [];
            const unknown = mask.filter(p => !(MODES as readonly string[]).includes(p));
            if (mask.length === 0 || unknown.length > 0) {
                throw new ConnectError(`update_mask must name base, ask or autopilot${unknown.length ? ` (got ${unknown.join(', ')})` : ''}`, Code.InvalidArgument);
            }
            const dir = path.join(root, INSTRUCTION_DIR);
            for (const mode of mask as Mode[]) {
                const file = path.join(dir, FILE[mode]);
                const content = req.instructions?.[mode];
                if (content === undefined) {
                    await fs.promises.rm(file, { force: true });
                } else {
                    await fs.promises.mkdir(dir, { recursive: true });
                    await fs.promises.writeFile(file, content, 'utf-8');
                }
            }
            return { instructions: await readAll(root) };
        },
    };
}
