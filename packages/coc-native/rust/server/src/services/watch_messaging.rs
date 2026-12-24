//! The `messages` target of `EventService.Watch`: what happens in the Teams
//! chats and in the connected accounts, as one stream whose unread totals add
//! up. The Node implementation is `createMessagingWatchHandler` in coc's
//! `server/rpc/messaging-service.ts` with `withAccountEvents` around it.

use coc_api::v1::WatchMessagesResponse;

use crate::account_chats::{AccountChats, WatchedAccounts};
use crate::teams_chats::{TeamsChats, WatchedTeams};

pub struct WatchedMessaging {
    teams: WatchedTeams,
    accounts: WatchedAccounts,
    teams_unread: u32,
    accounts_unread: u32,
}

impl WatchedMessaging {
    /// Follows both; also says what a new viewer sees first.
    pub fn open(teams: &TeamsChats, accounts: &AccountChats) -> (Self, Vec<WatchMessagesResponse>) {
        let (teams, accounts) = (teams.follow(), accounts.follow());
        let (states, status) = (accounts.first(), teams.first());
        let mut watched = Self { teams, accounts, teams_unread: 0, accounts_unread: 0 };
        let mut first = watched.of_accounts(states);
        first.extend(status.map(|event| watched.of_teams(event)));
        (watched, first)
    }

    pub async fn next(&mut self) -> Vec<WatchMessagesResponse> {
        tokio::select! {
            biased;
            events = self.accounts.next() => self.of_accounts(events),
            event = self.teams.next() => vec![self.of_teams(event)],
        }
    }

    fn of_teams(&mut self, event: WatchMessagesResponse) -> WatchMessagesResponse {
        self.teams_unread = event.total_unread;
        self.with_total(event)
    }

    fn of_accounts(&mut self, events: Vec<WatchMessagesResponse>) -> Vec<WatchMessagesResponse> {
        let add = |event: WatchMessagesResponse| {
            self.accounts_unread = event.total_unread;
            self.with_total(event)
        };
        events.into_iter().map(add).collect()
    }

    fn with_total(&self, event: WatchMessagesResponse) -> WatchMessagesResponse {
        let total_unread = self.teams_unread + self.accounts_unread;
        WatchMessagesResponse { total_unread, ..event }
    }
}
