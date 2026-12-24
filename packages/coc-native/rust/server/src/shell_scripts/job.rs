//! The Windows job that holds a script's processes. A process tree is not
//! enough to end them: Git's shell starts a program through a process that
//! ends at once, so the program has no parent that still runs.

use std::ffi::c_void;
use std::io;

type Handle = *mut c_void;

/// `JOBOBJECT_EXTENDED_LIMIT_INFORMATION`, of which only the flags are used.
#[repr(C)]
#[derive(Default)]
struct Limits {
    times: [i64; 2],
    flags: u32,
    working_set: [usize; 2],
    active_processes: u32,
    affinity: usize,
    classes: [u32; 2],
    io: [u64; 6],
    memory: [usize; 4],
}

const EXTENDED_LIMITS: i32 = 9;
/// What asks to be started outside the job still can be.
const BREAKAWAY_OK: u32 = 0x800;

#[link(name = "kernel32")]
extern "system" {
    fn CreateJobObjectW(security: *const c_void, name: *const u16) -> Handle;
    fn SetInformationJobObject(job: Handle, kind: i32, limits: *const Limits, size: u32) -> i32;
    fn AssignProcessToJobObject(job: Handle, process: Handle) -> i32;
    fn TerminateJobObject(job: Handle, code: u32) -> i32;
    fn CloseHandle(handle: Handle) -> i32;
}

fn checked(done: i32) -> io::Result<()> {
    if done == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

pub struct Job(Handle);

// SAFETY: a job handle may be used from any thread.
unsafe impl Send for Job {}
unsafe impl Sync for Job {}

impl Job {
    /// A job with the process of `handle`, and all that it starts from now on.
    pub fn of(handle: Handle) -> io::Result<Self> {
        // SAFETY: both arguments may be null.
        let job = Self(unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) });
        if job.0.is_null() {
            return Err(io::Error::last_os_error());
        }
        let limits = Limits { flags: BREAKAWAY_OK, ..Limits::default() };
        let size = std::mem::size_of::<Limits>() as u32;
        // SAFETY: the job is open, and `limits` is what the kind asks for.
        checked(unsafe { SetInformationJobObject(job.0, EXTENDED_LIMITS, &limits, size) })?;
        // SAFETY: both handles are open.
        checked(unsafe { AssignProcessToJobObject(job.0, handle) })?;
        Ok(job)
    }

    /// Ends every process in the job.
    pub fn end(&self) -> io::Result<()> {
        // SAFETY: the job is open.
        checked(unsafe { TerminateJobObject(self.0, 1) })
    }
}

impl Drop for Job {
    fn drop(&mut self) {
        // SAFETY: open until now; null is refused.
        unsafe { CloseHandle(self.0) };
    }
}
