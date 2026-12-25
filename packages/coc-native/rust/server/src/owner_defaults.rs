//! What coc-server owns when nobody says who does.
//!
//! [`take`] turns the defaults into the switches they stand for, in this
//! process's environment and before anything reads one. The Node server
//! inherits them, so both processes have the same owners; a Node server
//! without coc-server in front has none of them and owns everything itself.
//!
//! `=node` keeps a part in Node, and then the defaults that need that part
//! stay there too.

use coc_base::service_owner::{env_var, ServiceOwners};
use coc_base::store_owner::{StoreId, StoreOwners};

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
];
const SERVICES: &[&str] = &[
    "SettingService",
    "FileService",
    "CommentService",
    "AutomationService",
    "WorkItemService",
    "GitService",
];

/// The switch of every default.
pub fn switches() -> Vec<String> {
    let stores = STORES.iter().map(|store| store.env_var());
    stores.chain(SERVICES.iter().map(|service| env_var(service))).collect()
}

/// Those that are coc-server's too when no Node server runs: Node would do
/// them unasked, so nothing would say that they are missing.
const WITHOUT_NODE: &[StoreId] = &[StoreId::TurnAfter];

/// Set the switch of every default. Call it before any thread starts.
pub fn take(without_node: bool) {
    let more = if without_node { WITHOUT_NODE } else { &[] };
    let defaults = switches().into_iter().chain(more.iter().map(|store| store.env_var())).collect();
    let set = |name: &str| std::env::var_os(name).map(|v| v.to_string_lossy().into_owned());
    for switch in to_set(defaults, set) {
        std::env::set_var(switch, "server");
    }
}

/// Those of `defaults` that nobody set and that have what they need.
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
        assert_eq!(with(&[(DATABASE, "node")]), [SCHEDULES]);
        assert_eq!(with(&[(QUEUE, "node")]), [CHATS, DATABASE, SCHEDULES]);
        assert_eq!(with(&[(CHATS, "node")]), [RUNS, QUEUE, DATABASE, SCHEDULES]);
    }

    /// The start refuses these itself, and names the switch.
    #[test]
    fn a_switch_that_somebody_set_wrong_is_left_alone() {
        assert_eq!(with(&[(DATABASE, "node"), (QUEUE, "server")]), [SCHEDULES]);
        assert_eq!(with(&[(DATABASE, "rust")]), [CHATS, RUNS, QUEUE, SCHEDULES]);
    }
}
