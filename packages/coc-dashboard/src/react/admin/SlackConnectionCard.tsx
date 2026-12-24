/** Connects one Slack account to the Messages view with the tokens of an app the person makes in their workspace. */

import { useState } from 'react';
import { AccountConnectionCard, SignInForm, type AccountForm } from './AccountConnectionCard';
import { SLACK_APP_MANIFEST } from './slackAppManifest';
import { copyToClipboard } from '../utils/format';
import { tr } from '../../i18n';
import { Tr } from '../../i18n/Tr';

export function SlackConnectionCard() {
    return <AccountConnectionCard network="slack" description={tr('admin.readAndAnswerSlackInMessages')} form={form => <SlackForm {...form} />} />;
}

function SlackForm({ status, busy, submit, fail }: AccountForm) {
    const [copied, setCopied] = useState(false);
    const copySettings = () => copyToClipboard(SLACK_APP_MANIFEST).then(() => setCopied(true), fail);
    return <SignInForm network="slack" busy={busy} submit={submit} action={tr('common.connect')} fields={[
        { name: 'token', label: tr('admin.slackUserToken'), hint: tr('admin.slackUserTokenHint'), placeholder: 'xoxp-…', secret: true },
        { name: 'appToken', label: tr('admin.slackAppLevelToken'), hint: <Tr k="admin.slackAppLevelTokenHint" tags={{ code: <code /> }} />, placeholder: 'xapp-…', secret: true },
    ]}>
        {status.status === 'not-configured' && <>
            <p className="ar-whatsapp-hint">{tr('admin.createASlackAppFromTheseSettings')}</p>
            <div className="ar-whatsapp-actions">
                <button type="button" className="ar-btn ar-btn-secondary" onClick={() => void copySettings()}>
                    {copied ? tr('common.copied') : tr('admin.copyAppSettings')}
                </button>
                <a className="ar-btn ar-btn-secondary" href="https://api.slack.com/apps?new_app=1" target="_blank" rel="noreferrer">{tr('admin.openSlack')}</a>
            </div>
        </>}
    </SignInForm>;
}
