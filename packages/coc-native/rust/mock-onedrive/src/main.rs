//! `cargo run -p mock-onedrive [-- <port>]`

const PORT: u16 = 4590;

#[tokio::main]
async fn main() -> std::io::Result<()> {
    let port = match std::env::args().nth(1) {
        Some(port) => port.parse().map_err(|_| std::io::Error::other("the port is no number"))?,
        None => PORT,
    };
    let mock = mock_onedrive::MockOneDrive::start(port).await?;
    println!("Mock OneDrive: {}", mock.address());
    println!("Start CoC with {}={} to use it.", mock_onedrive::ENV, mock.address());
    std::future::pending().await
}
