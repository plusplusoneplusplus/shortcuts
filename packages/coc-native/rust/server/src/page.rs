//! Shows the dashboard in the browser once `coc serve` answers, when no `coc`
//! script does it (`commands/open-browser.ts`).

use std::net::{Ipv4Addr, SocketAddr};

use crate::services::file_writes::start_apart;

/// Open the dashboard of the server that listens on `address`, or say where it is.
pub fn open(address: SocketAddr) {
    let url = url(address);
    let (program, args) = if cfg!(windows) {
        ("rundll32.exe", vec!["url.dll,FileProtocolHandler".to_owned(), url.clone()])
    } else if cfg!(target_os = "macos") {
        ("open", vec![url.clone()])
    } else {
        ("xdg-open", vec![url.clone()])
    };
    let browser = start_apart(program, &args);
    tokio::spawn(async move {
        let opened = match browser {
            Ok(mut browser) => browser.wait().await.is_ok_and(|ended| ended.success()),
            Err(_) => false,
        };
        if !opened {
            eprintln!("Could not open browser automatically. Open {url} manually.");
        }
    });
}

/// The dashboard's page, by the name browsers know this computer by.
fn url(address: SocketAddr) -> String {
    if address.ip().is_unspecified() || address.ip() == Ipv4Addr::LOCALHOST {
        return format!("http://localhost:{}", address.port());
    }
    format!("http://{address}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_this_computer_localhost() {
        let url = |address: &str| url(address.parse().unwrap());
        for here in ["127.0.0.1:4000", "0.0.0.0:4000", "[::]:4000"] {
            assert_eq!(url(here), "http://localhost:4000");
        }
        assert_eq!(url("[::1]:4000"), "http://[::1]:4000");
        assert_eq!(url("192.0.2.7:80"), "http://192.0.2.7:80");
    }
}
