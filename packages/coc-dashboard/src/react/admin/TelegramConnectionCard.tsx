/** Connects one personal Telegram account to the Messages view: the person's own API ID, then the code and password Telegram asks for. */

import { AccountConnectionCard, SignInForm, type AccountForm } from './AccountConnectionCard';
import { tr } from '../../i18n';

export function TelegramConnectionCard() {
    return <AccountConnectionCard network="telegram" description={tr('admin.readAndAnswerTelegramInMessages')} form={form => <TelegramForm {...form} />} />;
}

function whereCodeIs(sentTo: string): string {
    if (sentTo === 'app') {return tr('admin.telegramCodeInApp');}
    if (sentTo === 'sms') {return tr('admin.telegramCodeBySms');}
    if (sentTo === 'call') {return tr('admin.telegramCodeByCall');}
    return tr('admin.telegramCodeElsewhere');
}

function TelegramForm({ status: { question }, busy, submit }: AccountForm) {
    if (!question) {
        return <SignInForm key="start" network="telegram" busy={busy} submit={submit} action={tr('admin.telegramSendCode')} fields={[
            { name: 'apiId', label: tr('admin.telegramApiId'), inputMode: 'numeric' },
            { name: 'apiHash', label: tr('admin.telegramApiHash'), secret: true },
            { name: 'phone', label: tr('admin.telegramPhone'), hint: tr('admin.telegramPhoneHint'), inputMode: 'tel' },
        ]}>
            <p className="ar-whatsapp-hint">{tr('admin.telegramCreateApp')}</p>
            <div className="ar-whatsapp-actions">
                <a className="ar-btn ar-btn-secondary" href="https://my.telegram.org/apps" target="_blank" rel="noreferrer">{tr('admin.openMyTelegram')}</a>
            </div>
        </SignInForm>;
    }
    return <SignInForm key={question.ask} network="telegram" busy={busy} submit={submit} action={tr('common.connect')} fields={[question.ask === 'code'
        ? { name: 'code', label: tr('admin.telegramCode'), hint: whereCodeIs(question.sentTo), inputMode: 'numeric' }
        : { name: 'password', label: tr('admin.telegramPassword'), hint: question.hint && tr('admin.telegramPasswordHint', { hint: question.hint }), secret: true }]}
    secondary={<button type="button" className="ar-btn ar-btn-secondary" disabled={busy} onClick={() => void submit({ cancel: true })}>{tr('admin.telegramStartAgain')}</button>} />;
}
