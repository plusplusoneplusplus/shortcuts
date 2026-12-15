/** Teams connectivity status the admin dashboard renders (IC3 own commands, reactions, outbound compliance). */

export type TeamsIc3FailureStage = 'setup' | 'connect' | 'notifications' | 'selfRead' | 'chatRead' | 'discovery' | 'messageProcessing';

/** Outbound compliance gate outcome: blocked by policy, or the check itself failed. */
export interface TeamsOutboundComplianceFailure {
    state: 'blocked' | 'failed';
    reason: string;
    checkedAt: string;
}

/** Trouter push-notification channel status. */
export interface TeamsTrouterStatus {
    state: 'disabled' | 'connecting' | 'registered' | 'retrying' | 'stopped';
    error: { code: string; message: string } | null;
}

export interface TeamsIc3ConnectivityStatus {
    state: 'disabled' | 'connecting' | 'connected' | 'degraded' | 'error' | 'stopped';
    lastCheckedAt?: string;
    lastConnectedAt?: string;
    error?: string;
    errorAt?: string;
    errorStage?: TeamsIc3FailureStage;
    errorHttpStatus?: number;
    outboundCompliance?: TeamsOutboundComplianceFailure;
    trouter: TeamsTrouterStatus;
}
