import type { BrowserWindow, MessageBoxOptions, MessageBoxReturnValue } from 'electron';

type OwnerWindow = Pick<BrowserWindow, 'isDestroyed' | 'isVisible' | 'isMinimized' | 'once'>;

export interface MessageBoxHost<W extends OwnerWindow> {
    platform: NodeJS.Platform;
    /** The main window, or else the splash window. */
    getWindow(): W | null;
    /** Shows the main window, and makes it again when it was closed. */
    bringBack(): void;
    show(options: MessageBoxOptions, window?: W): Promise<MessageBoxReturnValue>;
}

/**
 * Shows the app's own message boxes. On macOS, Electron runs a box without a
 * window synchronously: until it is answered the main process does nothing
 * else, such as starting the server again. So there a box belongs to a window
 * that people can see, which is brought back first when it is closed, hidden
 * or minimized.
 */
export function createMessageBox<W extends OwnerWindow>(
    host: MessageBoxHost<W>,
): (options: MessageBoxOptions) => Promise<MessageBoxReturnValue> {
    return async options => {
        if (host.platform !== 'darwin') {return host.show(options);}
        if (!canAsk(host.getWindow())) {host.bringBack();}
        const window = host.getWindow();
        if (!window || window.isDestroyed()) {return host.show(options);}
        // A window that was made again is hidden until its page can paint.
        if (!window.isVisible()) {
            await new Promise<void>(resolve => {
                window.once('show', () => resolve());
                window.once('restore', () => resolve());
                window.once('closed', () => resolve());
            });
            if (window.isDestroyed()) {return { response: options.cancelId ?? 0, checkboxChecked: false };}
        }
        return host.show(options, window);
    };
}

function canAsk(window: OwnerWindow | null): boolean {
    return !!window && !window.isDestroyed() && window.isVisible() && !window.isMinimized();
}
