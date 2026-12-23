/** The Admin card of one chat account for the Messages view: who is connected, or the form that connects one. */

import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { ConnectError } from '@connectrpc/connect';
import type { JsonObject } from '@bufbuild/protobuf';
import { CHAT_NETWORKS, MessagingService, type AccountNetwork } from '@plusplusoneplusplus/coc-api';
import { SettingsCard } from './SettingsCard';
import { useAdminServer } from './adminTarget';
import { getAdminTabLabel } from './adminNavigation';
import { createRpcClient } from '../api/rpc';
import { startLiveRead } from '../api/liveRead';
import { getMessagingStore } from '../features/messages/messagingStore';
import { tr } from '../../i18n';

export interface AccountStatus {
    status: 'not-configured' | 'signed-out' | 'connecting' | 'ready';
    error: string | null;
    workspaceName: string | null;
    displayName: string | null;
    /** What the sign-in in progress waits for. */
    question: { ask: 'code'; sentTo: string } | { ask: 'password'; hint: string } | null;
}

export interface AccountForm {
    status: AccountStatus;
    busy: boolean;
    /** Sends one step of the sign-in. Whether the server took it. */
    submit(config: JsonObject): Promise<boolean>;
    fail(error: unknown): void;
}

const messageOf = (error: unknown) => ConnectError.from(error).rawMessage;

export function AccountConnectionCard({ network, description, form }: {
    network: AccountNetwork;
    description: string;
    /** Shown while no account is connected, or its sign-in has ended. */
    form: (form: AccountForm) => ReactNode;
}) {
    const { provider } = CHAT_NETWORKS[network];
    const admin = useAdminServer();
    const client = useMemo(() => createRpcClient(MessagingService, { apiBase: admin.rawApiBase, fetch: admin.fetch }), [admin]);
    const [status, setStatus] = useState<AccountStatus | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    /** Answers to reads that began before the latest change, or outlived the card, are dropped. */
    const turn = useRef(0);

    const load = useCallback(async () => {
        const mine = turn.current;
        try {
            const next = (await client.getMessagingConnection({ provider })).status as unknown as AccountStatus;
            if (mine === turn.current) {setStatus(next);}
        } catch (err) {
            if (mine === turn.current) {setError(messageOf(err));}
        }
    }, [client, provider]);

    useEffect(() => {
        const live = startLiveRead({ read: load, everyMs: 5000, inAdmin: true });
        return () => {
            turn.current++;
            live.stop();
        };
    }, [load]);

    const submit = async (config: JsonObject): Promise<boolean> => {
        turn.current++;
        setBusy(true);
        setError(null);
        try {
            const next = (await client.updateMessagingConnection({ provider, config })).status as unknown as AccountStatus;
            setStatus(next);
            // The Messages view shows the connected server's networks.
            if (!admin.isRemote) {void getMessagingStore().accountChanged(next.status !== 'not-configured');}
            return true;
        } catch (err) {
            setError(messageOf(err));
            void load();
            return false;
        } finally {
            setBusy(false);
        }
    };

    const problem = error ?? status?.error;
    return <SettingsCard title={getAdminTabLabel(network)} description={description} data-testid={`${network}-connection-card`}>
        <div className="ar-whatsapp">
            {problem && <p role="alert" className="ar-whatsapp-error">{problem}</p>}
            {!status && !problem && <p role="status">{tr('common.loading')}</p>}
            {status && status.status !== 'not-configured' && <div className="ar-whatsapp-overview">
                <div>
                    <strong>{status.workspaceName || status.displayName}</strong>
                    {status.workspaceName && <p className="ar-whatsapp-hint">{status.displayName}</p>}
                </div>
                <button type="button" className="ar-btn ar-btn-danger-outline" disabled={busy}
                    onClick={() => void submit({ enabled: false })}>{tr('admin.disconnect')}</button>
            </div>}
            {(status?.status === 'not-configured' || status?.status === 'signed-out')
                && form({ status, busy, submit, fail: err => setError(messageOf(err)) })}
        </div>
    </SettingsCard>;
}

/** One labelled answer of a sign-in form. */
export interface SignInField {
    name: string;
    label: string;
    hint?: ReactNode;
    placeholder?: string;
    /** Hides what is typed. */
    secret?: boolean;
    inputMode?: 'numeric' | 'tel';
}

/** Asks for every field at once; what was typed stays until the server takes it. */
export function SignInForm({ network, fields, busy, submit, action, children, secondary }: {
    network: AccountNetwork;
    fields: SignInField[];
    busy: boolean;
    submit: AccountForm['submit'];
    action: string;
    /** Shown above the fields. */
    children?: ReactNode;
    /** Shown beside the submit button. */
    secondary?: ReactNode;
}) {
    const [values, setValues] = useState<Record<string, string>>({});
    const answers = Object.fromEntries(fields.map(({ name }) => [name, values[name]?.trim() ?? '']));
    const onSubmit = async (event: FormEvent) => {
        event.preventDefault();
        if (await submit(answers)) {setValues({});}
    };
    return <form className="grid gap-2.5" onSubmit={event => void onSubmit(event)}>
        {children}
        {fields.map(({ name, label, hint, placeholder, secret, inputMode }) => {
            const id = `${network}-${name}`;
            return <div key={name} className="grid gap-2.5">
                <label className="ar-whatsapp-label" htmlFor={id}>{label}</label>
                <input id={id} type={secret ? 'password' : 'text'} inputMode={inputMode} autoComplete="off" placeholder={placeholder} className="ar-input"
                    aria-describedby={hint ? `${id}-hint` : undefined} value={values[name] ?? ''} disabled={busy}
                    onChange={event => { const { value } = event.target; setValues(current => ({ ...current, [name]: value })); }} />
                {hint && <p id={`${id}-hint`} className="ar-whatsapp-hint">{hint}</p>}
            </div>;
        })}
        <div className="ar-whatsapp-actions">
            <button type="submit" className="ar-btn ar-btn-primary" disabled={busy || Object.values(answers).some(value => !value)}>
                {busy ? tr('admin.connecting2') : action}
            </button>
            {secondary}
        </div>
    </form>;
}
