//! Keeps starting processes that only wait for their input to end, and tells which were ended by someone else.
use std::io::Read;
use std::os::windows::process::CommandExt;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
fn main() {
    if std::env::args().nth(1).as_deref() == Some("new") { let _ = std::io::stdin().read_to_end(&mut vec![]); return }
    let until = Instant::now() + Duration::from_secs(std::env::args().nth(1).unwrap().parse().unwrap());
    let mut alive: std::collections::VecDeque<(Instant, Child)> = Default::default();
    let (mut started, mut killed) = (0, 0);
    while Instant::now() < until {
        started += 1;
        alive.push_back((Instant::now(), Command::new(std::env::current_exe().unwrap()).arg("new").stdin(Stdio::piped())
            .stdout(Stdio::null()).stderr(Stdio::null()).creation_flags(0x0800_0000).spawn().unwrap()));
        std::thread::sleep(Duration::from_millis(10));
        while alive.front().is_some_and(|(at, _)| at.elapsed() > Duration::from_millis(400)) {
            let (at, mut child) = alive.pop_front().unwrap();
            if let Some(status) = child.try_wait().unwrap() {
                killed += 1;
                println!("KILLED {} code {:?} seen {} ms after its start, at {}", child.id(), status.code(), at.elapsed().as_millis(), SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis());
            } else { drop(child.stdin.take()); let _ = child.wait(); }
        }
    }
    println!("BYSTANDER started {started}, killed by others {killed}");
}
