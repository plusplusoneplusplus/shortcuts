//! What coc-server owns when nobody says who does.
//!
//! [`take`] turns the defaults into the switches they stand for, in this
//! process's environment and before anything reads one. The Node server
//! inherits them, so both processes have the same owners; a Node server
//! without coc-server in front has none of them and owns everything itself.
//!
//! `=node` keeps a part in Node, and then the defaults that need that part
//! stay there too. Where Node has no code for one of those, the start refuses
//! the `=node`.

use coc_base::service_owner::{self, env_var, ServiceOwners};
use coc_base::store_owner::{self, StoreId, StoreOwners};

use crate::services;

/// The parts that are coc-server's, one line each.
const STORES: &[StoreId] = &[
    StoreId::Sqlite,
    StoreId::Settings,
    StoreId::Comments,
    StoreId::Schedules,
    StoreId::WebPages,
    StoreId::Terminals,
    StoreId::Logs,
    StoreId::GitStatus,
    StoreId::ChatSkills,
    StoreId::AgentCatalog,
    StoreId::PrWatches,
    StoreId::Voice,
    StoreId::McpSignIns,
    StoreId::Projects,
    StoreId::Queue,
    StoreId::ScheduleRuns,
    StoreId::ProjectReplies,
    StoreId::Dreams,
    StoreId::LanguageServers,
    StoreId::Sandboxes,
    StoreId::RunningWork,
    StoreId::GitOps,
    StoreId::ChatTimers,
    StoreId::NotesSync,
    StoreId::ChatDelivery,
    StoreId::RemoteServers,
    StoreId::PeerChannel,
    StoreId::TurnAfter,
];
const SERVICES: &[&str] = &[
    "SettingService",
    "FileService",
    "CommentService",
    "AutomationService",
    "WorkItemService",
    "GitService",
    "ChatService",
    "ProjectService",
    "SandboxService",
    "ServerService",
    "EventService",
    "ExtensionService",
];

/// The switch of every default.
pub fn switches() -> Vec<String> {
    let stores = STORES.iter().map(|store| store.env_var());
    stores.chain(SERVICES.iter().map(|service| env_var(service))).collect()
}

/// Set the switch of every default. Call it before any thread starts.
pub fn take() {
    let set = |name: &str| std::env::var_os(name).map(|v| v.to_string_lossy().into_owned());
    for switch in to_set(switches(), set) {
        std::env::set_var(switch, "server");
    }
}

/// Whether Node has no code for the part of this switch.
fn only_here(switch: &str) -> bool {
    store_owner::ONLY_IN_SERVER.iter().any(|store| store.env_var() == switch)
        || service_owner::ONLY_IN_SERVER.iter().any(|service| env_var(service) == switch)
}

/// Those of `defaults` that nobody set and that have what they need, or that
/// Node cannot take.
fn to_set(mut defaults: Vec<String>, set: impl Fn(&str) -> Option<String>) -> Vec<String> {
    defaults.retain(|name| set(name).is_none_or(|value| value.trim().is_empty()));
    loop {
        let value = |name: &str| match defaults.iter().any(|switch| switch == name) {
            true => Some("server".to_owned()),
            false => set(name),
        };
        let services = services::SERVED.iter().map(|service| env_var(service));
        let services = services.filter_map(|name| value(&name).map(|value| (name, value)));
        let services = ServiceOwners::from_vars(services::SERVED, services);
        let (Ok(stores), Ok(services)) = (StoreOwners::from_env(value), services) else {
            // A bad value stops the start right after this, with its own message.
            return defaults;
        };
        let without_its_need = crate::unmet_needs(&stores, &services)
            .filter(|unmet| !only_here(&unmet.switch))
            .find_map(|unmet| defaults.iter().position(|switch| *switch == unmet.switch));
        match without_its_need {
            Some(index) => defaults.remove(index),
            None => return defaults,
        };
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const DATABASE: &str = "COC_STORE_OWNER_SQLITE";
    const QUEUE: &str = "COC_STORE_OWNER_QUEUE";
    const RUNS: &str = "COC_STORE_OWNER_SCHEDULE_RUNS";
    const SCHEDULES: &str = "COC_STORE_OWNER_SCHEDULES";
    const CHATS: &str = "COC_SERVICE_OWNER_CHAT_SERVICE";

    fn with(vars: &[(&str, &str)]) -> Vec<String> {
        let defaults = [CHATS, RUNS, QUEUE, DATABASE, SCHEDULES].map(str::to_owned).to_vec();
        to_set(defaults, |name| vars.iter().find(|(k, _)| *k == name).map(|(_, v)| (*v).to_owned()))
    }

    #[test]
    fn an_unset_or_empty_switch_gets_its_default() {
        assert_eq!(with(&[]), [CHATS, RUNS, QUEUE, DATABASE, SCHEDULES]);
        assert_eq!(with(&[(QUEUE, " ")]), with(&[]));
        assert_eq!(with(&[(QUEUE, "server")]), [CHATS, RUNS, DATABASE, SCHEDULES]);
    }

    #[test]
    fn what_needs_a_part_kept_in_node_stays_there_too() {
        assert_eq!(with(&[(DATABASE, "node")]), [RUNS, SCHEDULES]);
        assert_eq!(with(&[(QUEUE, "node")]), [CHATS, RUNS, DATABASE, SCHEDULES]);
        assert_eq!(with(&[(CHATS, "node")]), [RUNS, QUEUE, DATABASE, SCHEDULES]);
    }

    /// Schedule runs are only here, so they stay and the start refuses their missing queue.
    #[test]
    fn a_part_that_only_this_server_has_stays() {
        assert!(only_here(RUNS) && !only_here(QUEUE));
        assert!(only_here("COC_SERVICE_OWNER_COMMENT_SERVICE") && !only_here(CHATS));
        assert!(with(&[(QUEUE, "node")]).contains(&RUNS.to_owned()));
    }

    /// The start refuses these itself, and names the switch.
    #[test]
    fn a_switch_that_somebody_set_wrong_is_left_alone() {
        assert_eq!(with(&[(DATABASE, "node"), (QUEUE, "server")]), [RUNS, SCHEDULES]);
        assert_eq!(with(&[(DATABASE, "rust")]), [CHATS, RUNS, QUEUE, SCHEDULES]);
    }
}
