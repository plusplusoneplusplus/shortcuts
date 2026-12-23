//! The networks one account of which can be connected to the Messages view: how
//! each signs in and what it can do. coc's twin is `messaging/chat-networks.ts`.

use std::collections::BTreeMap;
use std::sync::Arc;

use coc_api::v1::MessagingProvider;
use coc_native_core::schedules::js_trim;
use messaging_core::{ErrorCode, MessagingClient, MessagingError};
use serde::{Deserialize, Serialize};
use slack::{SlackClient, SlackOptions};
use telegram_user::{
    CodeSent, Device, SignIn, SignInOptions, SignInStep, TelegramSession, TelegramUserClient,
};

use crate::services::{Code, ConnectError};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Network {
    Slack,
    Telegram,
}

/// Where the networks are; tests name their stand-ins.
#[derive(Clone, Default)]
pub struct Addresses {
    pub slack_api_url: Option<String>,
    pub telegram_mock: Option<String>,
}

/// What a sign-in waits for from the person; the hint is their own.
#[derive(Clone)]
pub enum Question {
    Code { sent_to: &'static str },
    Password { hint: String },
}

/// A sign-in under way.
#[derive(Clone)]
pub struct Pending {
    pub question: Question,
    sign_in: Arc<SignIn>,
}

pub enum Step {
    /// What to keep. Never log it.
    Secret(String),
    Ask(Pending),
}

/// The fields of one answer from the network's Admin page.
pub type Fields = BTreeMap<String, String>;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SlackTokens {
    token: String,
    app_token: String,
}

fn refuse(message: impl Into<String>) -> ConnectError {
    ConnectError::new(Code::InvalidArgument, message)
}

/// The named fields, each there; an answer with any other field is refused.
fn fields_of<const N: usize>(
    fields: &Fields,
    names: [&str; N],
    missing: &str,
) -> Result<[String; N], ConnectError> {
    let values = names
        .map(|name| fields.get(name).map(|value| js_trim(value).to_owned()).unwrap_or_default());
    let known = fields.keys().all(|name| names.contains(&name.as_str()));
    if !known || values.iter().any(String::is_empty) {
        return Err(refuse(missing));
    }
    Ok(values)
}

/// How the account's list of devices names CoC.
fn device() -> Device {
    Device { name: "CoC".into(), app_version: "1".into() }
}

impl Network {
    pub const ALL: [Network; 2] = [Network::Slack, Network::Telegram];

    /// Names its files, and starts the ids of its conversations.
    pub fn id(self) -> &'static str {
        match self {
            Network::Slack => "slack",
            Network::Telegram => "telegram",
        }
    }

    /// As people know it.
    pub fn name(self) -> &'static str {
        match self {
            Network::Slack => "Slack",
            Network::Telegram => "Telegram",
        }
    }

    pub fn provider(self) -> MessagingProvider {
        match self {
            Network::Slack => MessagingProvider::Slack,
            Network::Telegram => MessagingProvider::Telegram,
        }
    }

    pub fn of_provider(provider: i32) -> Option<Self> {
        Self::ALL.into_iter().find(|network| network.provider() as i32 == provider)
    }

    /// The one a conversation or team id belongs to; `None` for Teams.
    pub fn of_id(id: &str) -> Option<Self> {
        let (start, _) = id.split_once('/')?;
        Self::ALL.into_iter().find(|network| network.id() == start)
    }

    /// Replies form threads, which belong to their first message; elsewhere a
    /// reply quotes its message.
    pub fn threads(self) -> bool {
        self == Network::Slack
    }

    /// The account is in a workspace with channels.
    pub fn channels(self) -> bool {
        self == Network::Slack
    }

    /// Others can see the account typing.
    pub fn typing(self) -> bool {
        self == Network::Telegram
    }

    /// The network keeps a list of sign-ins, which disconnecting takes CoC off.
    pub fn signs_out(self) -> bool {
        self == Network::Telegram
    }

    /// Shown when the network refuses the kept secret at a connect.
    fn refused(self) -> &'static str {
        match self {
            Network::Slack => "Slack refused these tokens. Copy both again from your Slack app.",
            Network::Telegram => "Telegram did not accept this sign-in. Start again.",
        }
    }

    /// Why connecting failed: `InvalidArgument` when the network refused the secret.
    pub fn connect_failure(self, error: &MessagingError) -> ConnectError {
        use ErrorCode::{Authentication, Configuration, Invalid, Permission, Storage};
        let name = self.name();
        match error.code {
            Authentication | Permission | Invalid | Configuration => refuse(self.refused()),
            Storage => ConnectError::new(
                Code::Unavailable,
                format!("Could not open the saved {name} messages on this server"),
            ),
            _ => ConnectError::new(Code::Unavailable, format!("Could not reach {name}")),
        }
    }

    /// Signs in with a kept secret.
    pub async fn connect(
        self,
        secret: &str,
        addresses: &Addresses,
    ) -> messaging_core::Result<Arc<dyn MessagingClient>> {
        match self {
            Network::Slack => {
                let tokens: SlackTokens = serde_json::from_str(secret)
                    .map_err(|_| MessagingError::new(ErrorCode::Configuration))?;
                let mut options = SlackOptions::new(tokens.token);
                options.app_token = Some(tokens.app_token);
                if let Some(url) = &addresses.slack_api_url {
                    options.base_url = url.clone();
                }
                Ok(Arc::new(SlackClient::connect(options).await?))
            }
            Network::Telegram => {
                let session = TelegramSession::from_secret(secret)?;
                Ok(Arc::new(TelegramUserClient::connect(&session, &device()).await?))
            }
        }
    }

    /// Hands the person's answer to the sign-in: the one under way, or a new one.
    pub async fn sign_in(
        self,
        pending: Option<Pending>,
        fields: Fields,
        addresses: &Addresses,
    ) -> Result<Step, ConnectError> {
        match (self, pending) {
            (Network::Slack, _) => slack_tokens(&fields),
            (Network::Telegram, None) => telegram_phone(&fields, addresses).await,
            (Network::Telegram, Some(pending)) => telegram_answer(pending, fields).await,
        }
    }
}

fn slack_tokens(fields: &Fields) -> Result<Step, ConnectError> {
    let [token, app_token] =
        fields_of(fields, ["token", "appToken"], "Provide a user token and an app-level token")?;
    let starts = |token: &str, start: &str| {
        token
            .strip_prefix(start)
            .is_some_and(|rest| !rest.is_empty() && !rest.contains(char::is_whitespace))
    };
    if !starts(&token, "xoxp-") {
        return Err(refuse("The user token starts with xoxp-"));
    }
    if !starts(&app_token, "xapp-") {
        return Err(refuse("The app-level token starts with xapp-"));
    }
    let tokens = serde_json::to_string(&SlackTokens { token, app_token });
    Ok(Step::Secret(tokens.expect("two texts are JSON")))
}

/// The phone number: Telegram sends a code to it.
async fn telegram_phone(fields: &Fields, addresses: &Addresses) -> Result<Step, ConnectError> {
    let [api_id, api_hash, phone] = fields_of(
        fields,
        ["apiId", "apiHash", "phone"],
        "Provide the API ID, the API hash and your phone number",
    )?;
    let api_id = api_id.parse().ok().filter(|id: &i32| *id > 0);
    let api_id = api_id.ok_or_else(|| refuse("The API ID is a number"))?;
    let number = phone.strip_prefix('+').filter(|rest| {
        let part = |c: char| c.is_ascii_digit() || c.is_whitespace() || "()-".contains(c);
        !rest.is_empty() && rest.chars().all(part)
    });
    let number = number
        .ok_or_else(|| refuse("Write the phone number with its country code, such as +44"))?;
    let digits: String = number.chars().filter(char::is_ascii_digit).collect();
    let options = SignInOptions {
        api_id,
        api_hash,
        phone: format!("+{digits}"),
        device: device(),
        mock: addresses.telegram_mock.clone(),
    };
    let sign_in = SignIn::start(options).await.map_err(|error| match error.code {
        ErrorCode::Invalid => refuse("Telegram does not know this phone number"),
        ErrorCode::Configuration => {
            refuse("Telegram refused the API ID or API hash. Copy both again.")
        }
        _ => telegram_failure(&error),
    })?;
    let sent_to = match sign_in.code_sent() {
        CodeSent::App => "app",
        CodeSent::Sms => "sms",
        CodeSent::Call => "call",
        CodeSent::Email => "email",
    };
    let question = Question::Code { sent_to };
    Ok(Step::Ask(Pending { question, sign_in: Arc::new(sign_in) }))
}

/// The code, or the password of an account that has one.
async fn telegram_answer(pending: Pending, mut fields: Fields) -> Result<Step, ConnectError> {
    let sign_in = pending.sign_in;
    let step = match pending.question {
        Question::Code { .. } => {
            let [code] = fields_of(&fields, ["code"], "Enter the code from Telegram")?;
            sign_in.code(&code).await.map_err(|error| match error.code {
                ErrorCode::Invalid => refuse("This code is not right"),
                ErrorCode::Timeout => refuse("This code has expired. Start again."),
                ErrorCode::NotFound => refuse("This phone number has no Telegram account"),
                _ => telegram_failure(&error),
            })
        }
        Question::Password { .. } => {
            // Spaces can be part of a password.
            let password = fields.remove("password").unwrap_or_default();
            if password.is_empty() || !fields.is_empty() {
                return Err(refuse("Enter your Telegram password"));
            }
            sign_in.password(&password).await.map_err(|error| match error.code {
                ErrorCode::Invalid => refuse("This password is not right"),
                _ => telegram_failure(&error),
            })
        }
    };
    Ok(match step? {
        SignInStep::Done(session) => Step::Secret(session.to_secret()),
        SignInStep::Password { hint } => {
            let question = Question::Password { hint: hint.unwrap_or_default() };
            Step::Ask(Pending { question, sign_in })
        }
    })
}

/// Why Telegram refused a step, where the step has no words of its own.
fn telegram_failure(error: &MessagingError) -> ConnectError {
    match error.code {
        ErrorCode::RateLimited => {
            let minutes = error.retry_after_ms.unwrap_or(0).div_ceil(60_000).max(1);
            let unit = if minutes == 1 { "minute" } else { "minutes" };
            let message = format!(
                "Telegram limits how often you can sign in. Try again in {minutes} {unit}."
            );
            ConnectError::new(Code::ResourceExhausted, message)
        }
        ErrorCode::Unsupported => refuse("CoC can't complete this kind of sign-in"),
        _ => Network::Telegram.connect_failure(error),
    }
}
