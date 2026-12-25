//! Which process runs each agent provider's chat turns: the Node server
//! (`node`) or the Rust front `coc-server` (`server`). `coc-server` gives
//! itself those its `owner_defaults` lists; without it every turn is Node's.
//!
//! The switch is per provider, read once per process from
//! `COC_TURN_OWNER_<PROVIDER>=node|server` (`COC_TURN_OWNER_ACP`,
//! `COC_TURN_OWNER_CLAUDE`, `COC_TURN_OWNER_CODEX`,
//! `COC_TURN_OWNER_COPILOT`), like the
//! store owners (`store_owner`, whose [`StoreOwner::parse`] reads the
//! values): unset or empty means `node`, any other value than `node` or
//! `server` is an error, and a `COC_TURN_OWNER_*` variable for a provider
//! that has no switch is an error too, so a typo never silently changes
//! nothing. `coc-server`'s Node child inherits its environment, so both read
//! the same owners.
//!
//! When a provider is `server`, Node's executor still decides everything
//! about a turn (prompt, tools, warm clients, writing the turn), but the
//! turn itself (the provider's process and protocol, and the translation of
//! its events) runs in `coc-server`, which Node asks over the internal
//! channel (`rust/server/src/codex_turns.rs`, `acp_turns.rs`, `copilot_turns.rs`). Node never runs such a turn
//! in-process: when `coc-server` cannot run it, the turn fails.

use std::fmt;
use std::sync::OnceLock;

use crate::store_owner::StoreOwner;

/// Every turn owner variable starts with this.
pub const ENV_PREFIX: &str = "COC_TURN_OWNER_";

/// The providers whose turns have an owner switch.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum TurnProvider {
    /// Agents speaking the Agent Client Protocol (Freehand).
    Acp,
    /// Claude (the Claude Code CLI in stream-json mode).
    Claude,
    /// Codex (`codex app-server`).
    Codex,
    /// GitHub Copilot (`copilot --headless --stdio`).
    Copilot,
}

impl TurnProvider {
    pub const ALL: [TurnProvider; 4] =
        [TurnProvider::Acp, TurnProvider::Claude, TurnProvider::Codex, TurnProvider::Copilot];

    /// The id used in the environment and the TS API.
    pub fn as_str(self) -> &'static str {
        match self {
            TurnProvider::Acp => "acp",
            TurnProvider::Codex => "codex",
            TurnProvider::Claude => "claude",
            TurnProvider::Copilot => "copilot",
        }
    }

    /// The variable that sets this provider's turn owner.
    pub fn env_var(self) -> String {
        format!("{ENV_PREFIX}{}", self.as_str().to_ascii_uppercase())
    }

    pub fn parse(id: &str) -> Option<TurnProvider> {
        TurnProvider::ALL.into_iter().find(|provider| provider.as_str() == id)
    }
}

impl fmt::Display for TurnProvider {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// A bad `COC_TURN_OWNER_*` variable.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum TurnOwnerConfigError {
    /// The value is not `node` or `server`.
    BadValue { variable: String, value: String },
    /// No provider has this switch.
    Unknown { variable: String },
}

impl fmt::Display for TurnOwnerConfigError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            TurnOwnerConfigError::BadValue { variable, value } => {
                write!(f, "{variable}={value:?} is not a turn owner (expected `node` or `server`)")
            }
            TurnOwnerConfigError::Unknown { variable } => {
                let known: Vec<String> = TurnProvider::ALL.iter().map(|p| p.env_var()).collect();
                write!(f, "{variable} is not a turn owner switch (known: {})", known.join(", "))
            }
        }
    }
}

impl std::error::Error for TurnOwnerConfigError {}

/// Every provider's turn owner.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TurnOwners {
    owners: [(TurnProvider, StoreOwner); TurnProvider::ALL.len()],
}

impl Default for TurnOwners {
    /// Every turn in Node.
    fn default() -> Self {
        Self { owners: TurnProvider::ALL.map(|provider| (provider, StoreOwner::Node)) }
    }
}

impl TurnOwners {
    /// Read every `COC_TURN_OWNER_*` variable in `vars` (`(name, value)`
    /// pairs, the process environment).
    pub fn from_vars(
        vars: impl IntoIterator<Item = (String, String)>,
    ) -> Result<Self, TurnOwnerConfigError> {
        let mut vars: Vec<(String, String)> = vars
            .into_iter()
            .filter(|(name, _)| name.to_ascii_uppercase().starts_with(ENV_PREFIX))
            .collect();
        // Report the same variable first whatever order the environment has.
        vars.sort();
        let mut owners = Self::default();
        for (variable, value) in vars {
            let Some(slot) = owners.owners.iter_mut().find(|(p, _)| p.env_var() == variable) else {
                return Err(TurnOwnerConfigError::Unknown { variable });
            };
            slot.1 = StoreOwner::parse(&value)
                .ok_or(TurnOwnerConfigError::BadValue { variable, value })?;
        }
        Ok(owners)
    }

    /// This process's environment through [`TurnOwners::from_vars`].
    pub fn from_env() -> Result<Self, TurnOwnerConfigError> {
        let vars = std::env::vars_os().filter_map(|(name, value)| {
            let name = name.into_string().ok()?;
            Some((name, value.to_string_lossy().into_owned()))
        });
        Self::from_vars(vars)
    }

    pub fn owner(&self, provider: TurnProvider) -> StoreOwner {
        self.owners.iter().find(|(p, _)| *p == provider).map_or(StoreOwner::Node, |(_, o)| *o)
    }

    /// `(provider, owner)` for every provider, in [`TurnProvider::ALL`] order.
    pub fn iter(&self) -> impl Iterator<Item = (TurnProvider, StoreOwner)> + '_ {
        self.owners.iter().copied()
    }
}

/// This process's turn owners, read from the environment on first use and
/// fixed from then on (Node removes the switches from its environment once
/// read, `coc/src/server/owner-switches.ts`).
pub fn process_turn_owners() -> Result<&'static TurnOwners, TurnOwnerConfigError> {
    static OWNERS: OnceLock<Result<TurnOwners, TurnOwnerConfigError>> = OnceLock::new();
    OWNERS.get_or_init(TurnOwners::from_env).as_ref().map_err(Clone::clone)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn owners(vars: &[(&str, &str)]) -> Result<TurnOwners, TurnOwnerConfigError> {
        TurnOwners::from_vars(vars.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())))
    }

    #[test]
    fn every_turn_is_node_by_default() {
        let o = owners(&[("PATH", "/bin"), ("COC_STORE_OWNER_SQLITE", "server")]).unwrap();
        assert_eq!(o, TurnOwners::default());
        assert_eq!(o.owner(TurnProvider::Codex), StoreOwner::Node);
        assert_eq!(o.owner(TurnProvider::Copilot), StoreOwner::Node);
    }

    #[test]
    fn server_moves_a_provider() {
        let o = owners(&[("COC_TURN_OWNER_CODEX", " Server ")]).unwrap();
        assert_eq!(o.owner(TurnProvider::Codex), StoreOwner::Server);
        assert_eq!(o.owner(TurnProvider::Acp), StoreOwner::Node);
        let o = owners(&[("COC_TURN_OWNER_ACP", "server")]).unwrap();
        assert_eq!(o.owner(TurnProvider::Acp), StoreOwner::Server);
        assert_eq!(o.owner(TurnProvider::Codex), StoreOwner::Node);
        let o = owners(&[("COC_TURN_OWNER_CODEX", "")]).unwrap();
        assert_eq!(o.owner(TurnProvider::Codex), StoreOwner::Node);
        let listed: Vec<_> = o.iter().map(|(p, _)| p.as_str()).collect();
        assert_eq!(listed, ["acp", "claude", "codex", "copilot"]);
        for provider in [TurnProvider::Claude, TurnProvider::Copilot] {
            let o = owners(&[(&provider.env_var(), "server")]).unwrap();
            assert_eq!(o.owner(provider), StoreOwner::Server);
            assert_eq!(o.owner(TurnProvider::Codex), StoreOwner::Node);
        }
    }

    #[test]
    fn bad_values_and_unknown_providers_are_errors() {
        let error = owners(&[("COC_TURN_OWNER_CODEX", "rust")]).unwrap_err();
        assert_eq!(
            error,
            TurnOwnerConfigError::BadValue {
                variable: "COC_TURN_OWNER_CODEX".into(),
                value: "rust".into()
            }
        );
        assert!(error.to_string().contains("expected `node` or `server`"), "{error}");
        let error = owners(&[("COC_TURN_OWNER_GEMINI", "server")]).unwrap_err();
        assert_eq!(
            error.to_string(),
            "COC_TURN_OWNER_GEMINI is not a turn owner switch (known: COC_TURN_OWNER_ACP, COC_TURN_OWNER_CLAUDE, COC_TURN_OWNER_CODEX, COC_TURN_OWNER_COPILOT)"
        );
        // Node strips the switches case-insensitively, so a lower-case one is ours too.
        assert!(owners(&[("coc_turn_owner_codex", "server")]).is_err());
    }

    #[test]
    fn ids_round_trip() {
        for provider in TurnProvider::ALL {
            assert_eq!(TurnProvider::parse(provider.as_str()), Some(provider));
        }
        assert_eq!(TurnProvider::Acp.env_var(), "COC_TURN_OWNER_ACP");
        assert_eq!(TurnProvider::Codex.env_var(), "COC_TURN_OWNER_CODEX");
        assert_eq!(TurnProvider::Claude.env_var(), "COC_TURN_OWNER_CLAUDE");
        assert_eq!(TurnProvider::Copilot.env_var(), "COC_TURN_OWNER_COPILOT");
    }
}
