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
//!
//! With no Node server (`without_node`) nobody else can have a part, so all are
//! coc-server's but those of [`LEFT_OUT`], which are off, and `=node` stops the start.

use coc_base::service_owner::{self, env_var, ServiceOwners};
use coc_base::store_owner::{self, StoreId, StoreOwners};
use coc_base::turn_owner::{TurnOwners, TurnProvider};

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
    StoreId::AgentTools,
    StoreId::ToolScripts,
    StoreId::McpClient,
    StoreId::PageSockets,
    StoreId::ServerBrowser,
    StoreId::Accounts,
    StoreId::CanvasExtensions,
    StoreId::TeamsConnection,
    StoreId::TeamsChats,
    StoreId::Whatsapp,
    StoreId::AccountChats,
    StoreId::Messaging,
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
    "PullRequestService",
    "MessagingService",
];
/// The agents whose chat turns run here.
const TURNS: &[TurnProvider] = &[TurnProvider::Codex, TurnProvider::Copilot, TurnProvider::Claude];

/// What stays off without a Node server too, until it was tried with real
/// phones and agents: the ways in for phones, and Freehand.
const LEFT_OUT: &[&str] =
    &["COC_STORE_OWNER_PAIRINGS", "COC_STORE_OWNER_PHONE_PORTS", "COC_TURN_OWNER_ACP"];

/// The switch of every default.
pub fn switches(without_node: bool) -> Vec<String> {
    if !without_node {
        let stores = STORES.iter().map(|store| store.env_var());
        let services = SERVICES.iter().map(|service| env_var(service));
        return stores.chain(services).chain(TURNS.iter().map(|turns| turns.env_var())).collect();
    }
    every_switch().filter(|switch| !LEFT_OUT.contains(&switch.as_str())).collect()
}

fn every_switch() -> impl Iterator<Item = String> {
    let stores = StoreId::ALL.into_iter().map(StoreId::env_var);
    let services = services::SERVED.iter().map(|service| env_var(service));
    stores.chain(services).chain(TurnProvider::ALL.into_iter().map(TurnProvider::env_var))
}

/// Set the switch of every default. Call it before any thread starts.
pub fn take(without_node: bool) -> Result<(), String> {
    let set = |name: &str| std::env::var_os(name).map(|v| v.to_string_lossy().into_owned());
    if without_node {
        refuse_node(set)?;
    }
    for switch in to_set(switches(without_node), set) {
        std::env::set_var(switch, "server");
    }
    Ok(())
}

/// The error of a server without Node that is told to leave parts to Node.
fn refuse_node(set: impl Fn(&str) -> Option<String>) -> Result<(), String> {
    let is_node = |value: String| value.trim().eq_ignore_ascii_case("node");
    let kept: Vec<_> = every_switch().filter(|name| set(name).is_some_and(is_node)).collect();
    if kept.is_empty() {
        return Ok(());
    }
    let kept = kept.join(", ");
    Err(format!("this CoC server runs without Node, which can't have the parts set to `node`. Remove {kept}"))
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
        let turns = TurnProvider::ALL.into_iter().map(TurnProvider::env_var);
        let turns = turns.filter_map(|name| value(&name).map(|value| (name, value)));
        let turns = TurnOwners::from_vars(turns);
        let (Ok(stores), Ok(services), Ok(turns)) = (StoreOwners::from_env(value), services, turns)
        else {
            // A bad value stops the start right after this, with its own message.
            return defaults;
        };
        let without_its_need = crate::unmet_needs(&stores, &services, &turns)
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
    const TOOLS: &str = "COC_STORE_OWNER_AGENT_TOOLS";
    const CLAUDE: &str = "COC_TURN_OWNER_CLAUDE";
    const CODEX: &str = "COC_TURN_OWNER_CODEX";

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
        assert_eq!(with(&[(DATABASE, "node")]), [CHATS, RUNS, SCHEDULES]);
        assert_eq!(with(&[(QUEUE, "node")]), [CHATS, RUNS, DATABASE, SCHEDULES]);
        assert_eq!(with(&[(CHATS, "node")]), [RUNS, QUEUE, DATABASE, SCHEDULES]);
    }

    #[test]
    fn turns_stay_in_node_with_their_tools_or_one_agent_at_a_time() {
        let set = |name: &str, value: &str| {
            let defaults = [TOOLS, CLAUDE, CODEX, DATABASE].map(str::to_owned).to_vec();
            to_set(defaults, |asked| (asked == name).then(|| value.to_owned()))
        };
        assert_eq!(set("", ""), [TOOLS, CLAUDE, CODEX, DATABASE]);
        assert_eq!(set(TOOLS, "node"), [DATABASE]);
        assert_eq!(set(CLAUDE, "node"), [TOOLS, CODEX, DATABASE]);
    }

    #[test]
    fn without_node_all_is_on_but_what_is_left_out() {
        let all = switches(true);
        assert!(switches(false).iter().all(|switch| all.contains(switch)));
        for left_out in LEFT_OUT {
            assert!(!all.contains(&(*left_out).to_owned()));
        }
        let every = StoreId::ALL.len() + services::SERVED.len() + TurnProvider::ALL.len();
        assert_eq!(all.len() + LEFT_OUT.len(), every, "LEFT_OUT names a switch that is gone");
        // Nothing that is on needs what is left out.
        assert_eq!(to_set(all.clone(), |_| None), all);
    }

    #[test]
    fn without_node_no_part_can_be_left_to_node() {
        let refuse = |vars: &[(&str, &str)]| {
            refuse_node(|name| vars.iter().find(|(k, _)| *k == name).map(|(_, v)| (*v).to_owned()))
        };
        assert_eq!(refuse(&[(QUEUE, "server"), (RUNS, " "), (CHATS, "rust")]), Ok(()));
        let kept = [(QUEUE, " Node "), (CHATS, "node"), (LEFT_OUT[0], "node"), (RUNS, "server")];
        let error = refuse(&kept).unwrap_err();
        for (switch, value) in kept {
            assert_eq!(error.contains(switch), value != "server", "{switch}: {error}");
        }
    }

    /// Schedule runs are only here, so they stay and the start refuses their missing queue.
    #[test]
    fn a_part_that_only_this_server_has_stays() {
        assert!(only_here(RUNS) && !only_here(QUEUE));
        assert!(
            only_here("COC_SERVICE_OWNER_COMMENT_SERVICE")
                && !only_here("COC_SERVICE_OWNER_MESSAGING_SERVICE")
        );
        assert!(with(&[(QUEUE, "node")]).contains(&RUNS.to_owned()));
    }

    /// The start refuses these itself, and names the switch.
    #[test]
    fn a_switch_that_somebody_set_wrong_is_left_alone() {
        assert_eq!(with(&[(DATABASE, "node"), (QUEUE, "server")]), [CHATS, RUNS, SCHEDULES]);
        assert_eq!(with(&[(DATABASE, "rust")]), [CHATS, RUNS, QUEUE, SCHEDULES]);
    }
}
