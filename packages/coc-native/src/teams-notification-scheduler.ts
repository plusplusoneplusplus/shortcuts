import { loadNativeSdksAddon, NativeAddonLoadError } from './loader';

export interface TeamsReadHints {
    rootMessageIds: readonly string[];
    reconcile: boolean;
    signal?: AbortSignal;
}

/** The part of a Trouter wake the scheduler reads. */
export interface TeamsWake {
    cause: 'message' | 'message-loss' | 'disconnect' | 'overflow';
    conversationId?: string;
    rootMessageId?: string;
}

interface NativeScheduler {
    start(): void;
    stop(): void;
    wake(cause: string, rootMessageId?: string): void;
}
type NativeSchedulerConstructor = new (
    scan: (hints: { rootMessageIds: string[]; reconcile: boolean }) => Promise<{ success: boolean; retryAt: number }>,
) => NativeScheduler;

function loadNativeScheduler(): NativeSchedulerConstructor {
    const addon = loadNativeSdksAddon() as { NativeNotificationScheduler?: NativeSchedulerConstructor };
    if (typeof addon.NativeNotificationScheduler !== 'function') {
        throw new NativeAddonLoadError(
            '@plusplusoneplusplus/coc-native: the SDK addon does not export the notification scheduler.\n' +
                'The binary predates it — rebuild it with `npm run build:native:sdks -w packages/coc-native`.',
        );
    }
    return addon.NativeNotificationScheduler;
}

/** Bounded wake mailbox; Rust owns the timer, single-flight reads and the completion-relative fallback. */
export class TeamsNotificationScheduler {
    private readonly lifetime = new AbortController();
    private readonly native: NativeScheduler;

    constructor(scan: (hints: TeamsReadHints) => Promise<{ success: boolean; retryAt: number }>) {
        const Native = loadNativeScheduler();
        this.native = new Native(async hints => {
            try {
                return await scan({ ...hints, signal: this.lifetime.signal });
            } catch {
                console.error('[teams-notification] Reconciliation callback failed; retrying');
                return { success: false, retryAt: 0 };
            }
        });
    }

    start(): void { this.native.start(); }

    stop(): void {
        this.lifetime.abort();
        this.native.stop();
    }

    wake(wake: TeamsWake): void {
        this.native.wake(wake.cause, wake.rootMessageId);
    }
}
