//! The mock OneDrive's accounts, as [`OneDrive`].

use std::sync::Arc;

use async_trait::async_trait;
use mock_onedrive::{MockOneDrive, Person};
use parking_lot::Mutex;

use super::onedrive::OneDrive;
use super::{Stored, TokenSource};

struct Tokens {
    mock: MockOneDrive,
    who: &'static Person,
    last: Mutex<Option<String>>,
}

#[async_trait]
impl TokenSource for Tokens {
    async fn token(&self, renew: bool) -> Stored<String> {
        let mut last = self.last.lock();
        if renew {
            *last = None;
        }
        Ok(last.get_or_insert_with(|| self.mock.state().access_token(self.who)).clone())
    }
}

pub async fn mock() -> MockOneDrive {
    MockOneDrive::start(0).await.unwrap()
}

pub fn drive_of(mock: &MockOneDrive, who: &'static Person) -> OneDrive {
    let tokens = Tokens { mock: mock.clone(), who, last: Mutex::default() };
    let graph = format!("{}/v1.0", mock.address());
    OneDrive::at(&graph, who.object_id, Arc::new(tokens)).unwrap()
}
