/** What coc-server posts into a chat about a thread's finished run (`rust/core/src/sandboxes/run_reports.rs`). */
import { runSandboxOpSync, type ThreadResultReport } from '@plusplusoneplusplus/coc-native';
import type { ThreadRunReport } from '../../src/server/sandboxes/remote-project-chats';

export const threadRunReceipt = (report: ThreadRunReport): string => runSandboxOpSync('reports.receipt', report);

export const buildThreadResult = (report: ThreadRunReport): ThreadResultReport => runSandboxOpSync('reports.result', report);

/** The chat's turn: fixed instructions, then the result as JSON. */
export const threadResultContent = (result: ThreadResultReport): string => runSandboxOpSync('reports.content', result);
