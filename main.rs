//! Does ending an old process tree by PID hit a process started just then?
use std::io::{Read, Write};
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle};
use std::os::windows::process::CommandExt;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU32, Ordering::SeqCst};
use std::thread;
use std::time::{Duration, Instant};

#[repr(C)] #[derive(Default, Clone, Copy)] struct FT { l: u32, h: u32 }
#[repr(C)] struct Entry { size: u32, a: u32, pid: u32, heap: usize, m: u32, t: u32, ppid: u32, p: i32, f: u32, name: [u16; 260] }
#[link(name = "kernel32")] extern "system" {
    fn CreateToolhelp32Snapshot(f: u32, p: u32) -> RawHandle;
    fn Process32FirstW(s: RawHandle, e: *mut Entry) -> i32;
    fn Process32NextW(s: RawHandle, e: *mut Entry) -> i32;
    fn OpenProcess(a: u32, i: i32, p: u32) -> RawHandle;
    fn TerminateProcess(h: RawHandle, c: u32) -> i32;
    fn GetProcessTimes(h: RawHandle, a: *mut FT, b: *mut FT, c: *mut FT, d: *mut FT) -> i32;
    fn GetSystemTimePreciseAsFileTime(t: *mut FT);
}
fn n(t: FT) -> u64 { (t.h as u64) << 32 | t.l as u64 }
fn now() -> u64 { let mut t = FT::default(); unsafe { GetSystemTimePreciseAsFileTime(&mut t) }; n(t) }
fn list() -> Vec<(u32, u32)> { unsafe {
    let s = OwnedHandle::from_raw_handle(CreateToolhelp32Snapshot(2, 0));
    let mut e: Entry = std::mem::zeroed(); e.size = std::mem::size_of::<Entry>() as u32;
    let mut v = vec![]; let mut ok = Process32FirstW(s.as_raw_handle(), &mut e);
    while ok != 0 { v.push((e.pid, e.ppid)); ok = Process32NextW(s.as_raw_handle(), &mut e); } v } }
fn open(pid: u32) -> Option<(OwnedHandle, u64)> { unsafe {
    let h = OpenProcess(0x1 | 0x1000 | 0x100000, 0, pid); if h.is_null() { return None }
    let h = OwnedHandle::from_raw_handle(h); let [mut a, mut b, mut c, mut d] = [FT::default(); 4];
    (GetProcessTimes(h.as_raw_handle(), &mut a, &mut b, &mut c, &mut d) != 0).then(|| (h, n(a))) } }
fn end_held(root: u32) {
    let Some(top) = open(root) else { return };
    let mut held = vec![(root, top)];
    for _ in 0..4 {
        let asked = now(); let rows = list(); let before = held.len(); let mut i = 0;
        while i < held.len() {
            let (pid, born) = (held[i].0, held[i].1 .1);
            for (child, parent) in &rows {
                if *parent != pid || held.iter().any(|h| h.0 == *child) { continue }
                if let Some(p) = open(*child) { if p.1 >= born && p.1 <= asked { held.push((*child, p)); } }
            }
            i += 1;
        }
        for (_, (h, _)) in &held { unsafe { TerminateProcess(h.as_raw_handle(), 1); } }
        if held.len() == before { break }
    }
}

const LEAVES: usize = 45;
fn run(role: &str) -> Child {
    Command::new(std::env::current_exe().unwrap()).arg(role).stdin(Stdio::piped()).stdout(Stdio::null())
        .stderr(Stdio::null()).creation_flags(0x0800_0000).spawn().unwrap()
}
fn main() {
    match std::env::args().nth(1).as_deref() {
        Some("leaf") => { let _ = std::io::stdin().read_to_end(&mut vec![]); return }
        // As an agent's wrapper: it ends once its program has.
        Some("launcher") => { let _ = Command::new(std::env::current_exe().unwrap()).arg("leaf").status(); std::process::exit(1) }
        Some("new") => { let _ = std::io::stdin().read_to_end(&mut vec![]); return }
        Some("root") => {
            // Its leaves end by themselves once its own input ends; it stays.
            let leaves: Vec<Child> = (0..LEAVES).map(|_| run("launcher")).collect();
            // Killed; then the input of all its leaves ends at once.
            thread::sleep(Duration::from_secs(60)); drop(leaves); return }
        _ => {}
    }
    let mode: &str = std::env::args().nth(1).unwrap().leak(); for _ in 0..4 {
        static gone: AtomicU32 = AtomicU32::new(0); let (tries, dead, trees) = (AtomicU32::new(0), AtomicU32::new(0), AtomicU32::new(0));
        let until = Instant::now() + Duration::from_secs(100);
        thread::scope(|s| { for _ in 0..1 { s.spawn(|| while Instant::now() < until {
            let mut old = run("root"); let pid = old.id();
            let born = Instant::now();
            while { let rows = list(); let kids: Vec<u32> = rows.iter().filter(|r| r.1 == pid).map(|r| r.0).collect(); kids.len() < LEAVES || kids.iter().any(|k| !rows.iter().any(|r| r.1 == *k)) } && born.elapsed() < Duration::from_secs(10) { thread::sleep(Duration::from_millis(20)); }
            let killer = thread::spawn(move || {
                let mut said = String::new();
                if mode == "taskkill" {
                    let o = Command::new("taskkill").args(["/pid", &pid.to_string(), "/T", "/F"]).creation_flags(0x0800_0000).output().unwrap();
                    said = String::from_utf8_lossy(&o.stdout).into_owned();
                    gone.fetch_add(String::from_utf8_lossy(&o.stderr).matches("no running instance").count() as u32, SeqCst);
                } else { end_held(pid) }
                let _ = old.kill(); let _ = old.wait(); said });
            let killer_ends = &killer;
            let mut new: Vec<Child> = thread::scope(|s| {
                let starts: Vec<_> = (0..4).map(|_| s.spawn(move || {
                    let mut new = vec![];
                    while !killer_ends.is_finished() && new.len() < 60 { new.push(run("new")); }
                    new })).collect();
                starts.into_iter().flat_map(|s| s.join().unwrap()).collect() });
            let said = killer.join().unwrap(); thread::sleep(Duration::from_millis(50));
            trees.fetch_add(1, SeqCst);
            for c in &mut new {
                tries.fetch_add(1, SeqCst);
                if let Some(st) = c.try_wait().unwrap() { dead.fetch_add(1, SeqCst);
                    let id = format!("PID {} ", c.id());
                    let line = said.lines().find(|l| l.contains(&id)).unwrap_or("(not named by taskkill)");
                    println!("{mode}: a new process {} ended with {:?}; root {pid}; taskkill said: {line}", c.id(), st.code()); }
            }
            for mut c in new { drop(c.stdin.take()); let _ = c.wait(); }
        }); } });
        println!("RESULT {mode}: {} trees ended, {} new processes, {} of them killed; {} PIDs were free when taskkill came to them", trees.load(SeqCst), tries.load(SeqCst), dead.load(SeqCst), gone.load(SeqCst));
        let _ = std::io::stdout().flush();
    }
}
