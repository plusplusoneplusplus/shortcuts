//! A second storage provider, in memory: what one takes at the least. Unlike
//! at OneDrive, its sign-in page shows a code that the person enters in CoC.

use std::path::Path;
use std::sync::{Arc, Mutex, MutexGuard};

use async_trait::async_trait;
use coc_native_core::cloud_storage::{
    Audience, CloudStorage, Link, Owner, Storage, StorageError, StorageErrorKind, Stored, Upload,
};
use coc_server::storage_accounts::provider::{
    Asked, Connects, Provider, SignInPage, SignedIn, StorageApp, Waiting,
};
use serde_json::{json, Value};
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

const ID: &str = "memory";
pub const PAGE: &str = "https://memory.example/sign-in";

/// Someone with an account. The page shows them `code`.
pub struct Person {
    pub login: &'static str,
    pub code: &'static str,
    audiences: &'static [Audience],
}

pub const PERSONAL: Person =
    Person { login: "ada@memory.example", code: "home", audiences: &[Audience::Anyone] };
pub const WORK: Person = Person {
    login: "ada@work.example",
    code: "work",
    audiences: &[Audience::Organization, Audience::Anyone],
};

struct File {
    id: String,
    name: String,
    bytes: Vec<u8>,
    links: Vec<Link>,
}

#[derive(Default)]
pub struct State {
    made: usize,
    signed_in: Vec<&'static str>,
    files: Vec<File>,
    pub fail_links: bool,
    pub fail_deletes: bool,
}

impl State {
    fn new_id(&mut self) -> String {
        self.made += 1;
        self.made.to_string()
    }

    fn file(&mut self, id: &str) -> Stored<&mut File> {
        let found = self.files.iter_mut().find(|file| file.id == id);
        found.ok_or_else(|| StorageError::new(StorageErrorKind::NotFound, "No such file"))
    }

    pub fn names(&self) -> Vec<String> {
        self.files.iter().map(|file| file.name.clone()).collect()
    }

    pub fn opened(&self, url: &str) -> Option<Vec<u8>> {
        let shown = |file: &&File| file.links.iter().any(|link| link.url == url);
        self.files.iter().find(shown).map(|file| file.bytes.clone())
    }

    pub fn sign_everyone_out(&mut self) {
        self.signed_in.clear();
    }
}

/// What the provider keeps, whichever server asks.
#[derive(Clone, Default)]
pub struct Memory(Arc<Mutex<State>>);

impl Memory {
    pub fn state(&self) -> MutexGuard<'_, State> {
        self.0.lock().unwrap()
    }
}

#[async_trait]
impl StorageApp for Memory {
    fn is_mock(&self) -> bool {
        true
    }

    async fn open(&self, _: &Path) -> Result<Arc<dyn Provider>, String> {
        Ok(Arc::new(self.clone()))
    }
}

fn person(code: &str) -> Option<&'static Person> {
    [&PERSONAL, &WORK].into_iter().find(|person| person.code == code)
}

#[async_trait]
impl Provider for Memory {
    fn id(&self) -> &'static str {
        ID
    }

    fn name(&self) -> &'static str {
        "Memory"
    }

    fn connects(&self) -> Connects<'_> {
        Connects::SignIn(self)
    }

    async fn storage(&self, account: &str, credential: &Value) -> Stored<Storage> {
        let owner = credential["code"].as_str().and_then(person).unwrap();
        Ok(Arc::new(Account { id: account.to_owned(), owner, memory: self.clone() }))
    }

    async fn forget(&self, credential: &Value) -> Result<(), String> {
        self.state().signed_in.retain(|code| credential["code"] != *code);
        Ok(())
    }
}

#[async_trait]
impl SignInPage for Memory {
    async fn sign_in(&self) -> Result<Asked, String> {
        let waiting = Box::new(self.clone());
        Ok(Asked { page: PAGE.to_owned(), user_code: None, expires_at: 4_000_000_000_000, waiting })
    }
}

#[async_trait]
impl Waiting for Memory {
    async fn finish(
        self: Box<Self>,
        code: oneshot::Receiver<String>,
        cancel: &CancellationToken,
    ) -> Result<SignedIn, String> {
        let entered = tokio::select! {
            entered = code => entered.unwrap_or_default(),
            () = cancel.cancelled() => return Err("Cancelled".to_owned()),
        };
        let person = person(&entered).ok_or("That isn't the code. Start again.")?;
        self.state().signed_in.push(person.code);
        Ok(SignedIn { id: person.login.to_owned(), credential: json!({ "code": person.code }) })
    }
}

struct Account {
    id: String,
    owner: &'static Person,
    memory: Memory,
}

impl Account {
    fn state(&self) -> Stored<MutexGuard<'_, State>> {
        let state = self.memory.state();
        if state.signed_in.contains(&self.owner.code) {
            return Ok(state);
        }
        Err(StorageError::new(StorageErrorKind::SignIn, "Memory needs you to sign in again"))
    }
}

fn unavailable() -> StorageError {
    StorageError::new(StorageErrorKind::Unavailable, "Memory can't be reached")
}

#[async_trait]
impl CloudStorage for Account {
    fn provider(&self) -> &'static str {
        ID
    }

    fn account(&self) -> &str {
        &self.id
    }

    async fn owner(&self) -> Stored<Owner> {
        drop(self.state()?);
        Ok(Owner { login: self.owner.login.to_owned(), name: "Ada".to_owned() })
    }

    async fn audiences(&self) -> Stored<Vec<Audience>> {
        Ok(self.owner.audiences.to_vec())
    }

    async fn upload(&self, file: &Upload) -> Stored<String> {
        let mut state = self.state()?;
        let id = state.new_id();
        let name = format!("{}.{}", file.title, file.extension);
        let (bytes, links) = (file.bytes.clone(), Vec::new());
        state.files.push(File { id: id.clone(), name, bytes, links });
        Ok(id)
    }

    async fn replace(&self, file_id: &str, _: &str, bytes: &[u8]) -> Stored<()> {
        self.state()?.file(file_id)?.bytes = bytes.to_vec();
        Ok(())
    }

    async fn create_link(&self, file_id: &str, audience: Audience) -> Stored<Link> {
        let mut state = self.state()?;
        if state.fail_links {
            return Err(unavailable());
        }
        let id = state.new_id();
        let url = format!("https://memory.example/{id}");
        let link = Link { url, id, audience, expires_at: None };
        state.file(file_id)?.links.push(link.clone());
        Ok(link)
    }

    async fn remove_link(&self, file_id: &str, link_id: &str) -> Stored<()> {
        let mut state = self.state()?;
        if let Ok(file) = state.file(file_id) {
            file.links.retain(|link| link.id != link_id);
        }
        Ok(())
    }

    async fn delete(&self, file_id: &str) -> Stored<()> {
        let mut state = self.state()?;
        if state.fail_deletes {
            return Err(unavailable());
        }
        state.files.retain(|file| file.id != file_id);
        Ok(())
    }
}
