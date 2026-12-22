/** Native updater dialog hooks, testable without loading Electron. */
import type { MessageBoxOptions } from 'electron';
import { pickDownloadUrl, type ReleaseInfo, type UpdatePrompt } from './update-check';
import { validateBrowserUrl } from './browser-view-policy';
import { tr } from './i18n';

export function createUpdateDialogs(
    showMessageBox: (options: MessageBoxOptions) => Promise<{ response: number }>,
    openBrowser: (url: string) => Promise<void>,
) {
    async function openDownload(url: string): Promise<void> {
        try {
            const checked = validateBrowserUrl(url);
            if (!checked.ok) {
                throw new Error(tr('update.invalidUrl'));
            }
            await openBrowser(checked.url);
        } catch (error) {
            await showMessageBox({
                type: 'error', title: tr('update.browserFailed'),
                message: tr('update.browserFailedMessage'),
                detail: error instanceof Error ? error.message : String(error),
                buttons: [tr('app.ok')], noLink: true,
            });
        }
    }
    return {
        openDownload,
        async promptUpdate(prompt: UpdatePrompt, actions: {
            startUpdate(): Promise<void>;
            skipVersion(version: string): void;
        }): Promise<void> {
            const { response } = await showMessageBox({
                type: 'info', title: prompt.title, message: prompt.message,
                detail: prompt.detail, buttons: prompt.buttons,
                defaultId: 0, cancelId: prompt.buttons.length - 1, noLink: true,
            });
            switch (prompt.actions[response]) {
                case 'update':
                    await actions.startUpdate();
                    break;
                case 'downloadInstaller':
                    await openDownload(prompt.downloadUrl);
                    break;
                case 'skip':
                    actions.skipVersion(prompt.version);
                    break;
            }
        },
        async promptRestart(release: ReleaseInfo): Promise<boolean> {
            const { response } = await showMessageBox({
                type: 'info', title: tr('update.ready'),
                message: tr('update.readyMessage', { version: release.version }),
                detail: tr('update.readyDetail'),
                buttons: [tr('update.restart'), tr('update.later'), tr('update.downloadInstaller')],
                defaultId: 0, cancelId: 1, noLink: true,
            });
            if (response === 2) {
                await openDownload(pickDownloadUrl(release, process.platform));
            }
            return response === 0;
        },
        async confirmRunningTasks(count: number): Promise<boolean> {
            const { response } = await showMessageBox({
                type: 'warning', title: tr('update.runningTasks'),
                message: tr('update.runningTasksMessage', { count }),
                detail: tr('update.runningTasksDetail'),
                buttons: [tr('update.restart'), tr('app.cancel')],
                defaultId: 1, cancelId: 1, noLink: true,
            });
            return response === 0;
        },
        async promptError(reason: string): Promise<boolean> {
            const { response } = await showMessageBox({
                type: 'error', title: tr('update.failed'),
                message: tr('update.failedMessage'), detail: reason,
                buttons: [tr('update.downloadInstaller'), tr('update.later')],
                defaultId: 0, cancelId: 1, noLink: true,
            });
            return response === 0;
        },
    };
}
