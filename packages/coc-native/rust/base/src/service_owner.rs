//! Which process answers each Connect service's RPCs: the Node server
//! (`node`, the default for every service) or the Rust front `coc-server`
//! (`server`).
//!
//! The switch is per service, read once by `coc-server` at start from
//! `COC_SERVICE_OWNER_<SERVICE>=node|server`, `<SERVICE>` being the proto
//! service name in upper snake case (`SettingService` is
//! `COC_SERVICE_OWNER_SETTING_SERVICE`). Values are read like store owners
//! ([`StoreOwner::parse`]): unset or empty means `node`, unless `coc-server`
//! has it on by default (`rust/server/src/owner_defaults.rs`), and anything
//! other than `node` or `server` is an error.
//!
//! When a service is `server`, `coc-server` answers the methods of that
//! service it has a Rust handler for and still proxies every other method to
//! Node. A handler moves to Rust only when every store it writes is owned by
//! `server` (`store_owner`), so one store never has two writers.
//!
//! `server` for a service `coc-server` has no handler for is an error too: a
//! misspelt name or a service that has not moved would otherwise change
//! nothing without a word.

use std::fmt;

use crate::store_owner::StoreOwner;

/// Every service owner variable starts with this.
pub const ENV_PREFIX: &str = "COC_SERVICE_OWNER_";

/// The services that only `coc-server` answers: the Node server has no code for
/// them, so `=node` is refused, and it passes their calls on (coc's
/// `server/rpc/in-coc-server.ts`).
pub const ONLY_IN_SERVER: &[&str] = &[
    "AutomationService",
    "ChatService",
    "CommentService",
    "EventService",
    "ExtensionService",
    "FileService",
    "GitService",
    "MessagingService",
    "ProjectService",
    "PullRequestService",
    "SandboxService",
    "ServerService",
    "SettingService",
    "WorkItemService",
];

/// The variable that sets `service`'s owner: `SettingService` →
/// `COC_SERVICE_OWNER_SETTING_SERVICE`.
pub fn env_var(service: &str) -> String {
    let mut name = String::from(ENV_PREFIX);
    let mut previous: Option<char> = None;
    for c in service.chars() {
        if c.is_ascii_uppercase()
            && previous.is_some_and(|p| p.is_ascii_lowercase() || p.is_ascii_digit())
        {
            name.push('_');
        }
        name.push(c.to_ascii_uppercase());
        previous = Some(c);
    }
    name
}

/// A bad `COC_SERVICE_OWNER_*` variable.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ServiceOwnerConfigError {
    /// The value is not `node` or `server`.
    BadValue { variable: String, value: String },
    /// `node` for one of [`ONLY_IN_SERVER`].
    NotInNode { variable: String },
    /// `server` for a service `coc-server` has no Rust handler for.
    NotServed { variable: String, served: Vec<String> },
}

impl fmt::Display for ServiceOwnerConfigError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ServiceOwnerConfigError::BadValue { variable, value } => write!(
                f,
                "{variable}={value:?} is not a service owner (expected `node` or `server`)"
            ),
            ServiceOwnerConfigError::NotInNode { variable } => write!(
                f,
                "{variable}=node can't be used: only coc-server has this service. Remove the setting"
            ),
            ServiceOwnerConfigError::NotServed { variable, served } => {
                write!(f, "{variable}=server, but coc-server has no handler for that service")?;
                if served.is_empty() {
                    write!(f, " (it serves none yet)")
                } else {
                    write!(f, " (it serves: {})", served.join(", "))
                }
            }
        }
    }
}

impl std::error::Error for ServiceOwnerConfigError {}

/// The services `coc-server` answers itself; every other service is Node's.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ServiceOwners {
    server: Vec<String>,
}

impl ServiceOwners {
    /// Read every `COC_SERVICE_OWNER_*` variable in `vars` (the process
    /// environment, as `(name, value)` pairs). `served` names the services
    /// `coc-server` has Rust handlers for, by proto name (`SettingService`).
    pub fn from_vars(
        served: &[&str],
        vars: impl IntoIterator<Item = (String, String)>,
    ) -> Result<Self, ServiceOwnerConfigError> {
        let mut vars: Vec<(String, String)> =
            vars.into_iter().filter(|(name, _)| name.starts_with(ENV_PREFIX)).collect();
        // Report the same variable first whatever order the environment has.
        vars.sort();
        let mut server = Vec::new();
        for (variable, value) in vars {
            let Some(owner) = StoreOwner::parse(&value) else {
                return Err(ServiceOwnerConfigError::BadValue { variable, value });
            };
            if owner == StoreOwner::Node {
                let given = !value.trim().is_empty();
                if given && ONLY_IN_SERVER.iter().any(|service| env_var(service) == variable) {
                    return Err(ServiceOwnerConfigError::NotInNode { variable });
                }
                continue;
            }
            match served.iter().find(|service| env_var(service) == variable) {
                Some(service) => server.push((*service).to_owned()),
                None => {
                    return Err(ServiceOwnerConfigError::NotServed {
                        variable,
                        served: served.iter().map(|s| env_var(s)).collect(),
                    })
                }
            }
        }
        Ok(Self { server })
    }

    /// This process's environment through [`ServiceOwners::from_vars`]. A
    /// variable whose name is not Unicode cannot be one of ours; one of ours
    /// whose value is not Unicode is a bad value.
    pub fn from_env(served: &[&str]) -> Result<Self, ServiceOwnerConfigError> {
        let vars = std::env::vars_os().filter_map(|(name, value)| {
            let name = name.into_string().ok()?;
            Some((name, value.to_string_lossy().into_owned()))
        });
        Self::from_vars(served, vars)
    }

    pub fn owner(&self, service: &str) -> StoreOwner {
        if self.server.iter().any(|s| s == service) {
            StoreOwner::Server
        } else {
            StoreOwner::Node
        }
    }

    /// The services owned by `server`, in variable-name order.
    pub fn server_owned(&self) -> impl Iterator<Item = &str> {
        self.server.iter().map(String::as_str)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SERVED: &[&str] = &["SettingService"];

    fn owners(vars: &[(&str, &str)]) -> Result<ServiceOwners, ServiceOwnerConfigError> {
        ServiceOwners::from_vars(
            SERVED,
            vars.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())),
        )
    }

    #[test]
    fn names_variables_in_upper_snake_case() {
        assert_eq!(env_var("SettingService"), "COC_SERVICE_OWNER_SETTING_SERVICE");
        assert_eq!(env_var("ServerService"), "COC_SERVICE_OWNER_SERVER_SERVICE");
        assert_eq!(env_var("PullRequestService"), "COC_SERVICE_OWNER_PULL_REQUEST_SERVICE");
        assert_eq!(env_var("V2Service"), "COC_SERVICE_OWNER_V2_SERVICE");
    }

    #[test]
    fn everything_is_node_by_default() {
        let o = owners(&[("PATH", "/bin"), ("COC_STORE_OWNER_SQLITE", "server")]).unwrap();
        assert_eq!(o, ServiceOwners::default());
        assert_eq!(o.owner("SettingService"), StoreOwner::Node);
        assert_eq!(o.server_owned().count(), 0);
    }

    #[test]
    fn server_moves_a_served_service() {
        let o = owners(&[("COC_SERVICE_OWNER_SETTING_SERVICE", " Server ")]).unwrap();
        assert_eq!(o.owner("SettingService"), StoreOwner::Server);
        assert_eq!(o.owner("ServerService"), StoreOwner::Node);
        assert_eq!(o.server_owned().collect::<Vec<_>>(), ["SettingService"]);
        let o = owners(&[("COC_SERVICE_OWNER_SETTING_SERVICE", "")]).unwrap();
        assert_eq!(o.owner("SettingService"), StoreOwner::Node);
    }

    #[test]
    fn node_is_accepted_for_any_service() {
        let o = owners(&[
            ("COC_SERVICE_OWNER_PEER_SERVICE", "node"),
            ("COC_SERVICE_OWNER_SETING_SERVICE", "NODE"),
        ])
        .unwrap();
        assert_eq!(o, ServiceOwners::default());
    }

    #[test]
    fn node_is_refused_for_a_service_without_code_there() {
        for service in ONLY_IN_SERVER {
            let variable = env_var(service);
            let error = owners(&[(&variable, "node")]).unwrap_err();
            assert_eq!(error, ServiceOwnerConfigError::NotInNode { variable: variable.clone() });
            assert!(error.to_string().starts_with(&format!("{variable}=node can't be used")));
            assert_eq!(owners(&[(&variable, " ")]).unwrap(), ServiceOwners::default());
        }
    }

    #[test]
    fn bad_values_are_errors() {
        let error = owners(&[("COC_SERVICE_OWNER_SETTING_SERVICE", "rust")]).unwrap_err();
        assert_eq!(
            error,
            ServiceOwnerConfigError::BadValue {
                variable: "COC_SERVICE_OWNER_SETTING_SERVICE".into(),
                value: "rust".into(),
            }
        );
        assert!(error.to_string().contains("expected `node` or `server`"), "{error}");
        // A bad value is reported even for a service nothing serves.
        assert!(matches!(
            owners(&[("COC_SERVICE_OWNER_CHAT_SERVICE", "yes")]),
            Err(ServiceOwnerConfigError::BadValue { .. })
        ));
    }

    #[test]
    fn server_for_an_unserved_service_is_an_error() {
        let error = owners(&[("COC_SERVICE_OWNER_SERVER_SERVICE", "server")]).unwrap_err();
        assert_eq!(
            error,
            ServiceOwnerConfigError::NotServed {
                variable: "COC_SERVICE_OWNER_SERVER_SERVICE".into(),
                served: vec!["COC_SERVICE_OWNER_SETTING_SERVICE".into()],
            }
        );
        assert!(
            error.to_string().contains("it serves: COC_SERVICE_OWNER_SETTING_SERVICE"),
            "{error}"
        );
        let none = ServiceOwners::from_vars(
            &[],
            [("COC_SERVICE_OWNER_SETTING_SERVICE".to_owned(), "server".to_owned())],
        )
        .unwrap_err();
        assert!(none.to_string().ends_with("(it serves none yet)"), "{none}");
    }

    #[test]
    fn errors_name_the_first_variable_by_name() {
        let error = owners(&[
            ("COC_SERVICE_OWNER_Z_SERVICE", "bad"),
            ("COC_SERVICE_OWNER_A_SERVICE", "bad"),
        ])
        .unwrap_err();
        assert!(
            matches!(error, ServiceOwnerConfigError::BadValue { ref variable, .. } if variable == "COC_SERVICE_OWNER_A_SERVICE")
        );
    }
}
