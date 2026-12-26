//! The Windows job that holds what a child process starts, so a stop ends all
//! of it. A process tree is not enough: Git's shell starts a program through a
//! process that ends at once, so the program has no parent that still runs.
//! Used by scripts (coc-server) and Git calls (`git`).

use std::ffi::c_void;
use std::io;

type Handle = *mut c_void;

#[link(name = "kernel32")]
extern "system" {
    fn CreateJobObjectW(security: *const c_void, name: *const u16) -> Handle;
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
    /// No process may leave it: Git's shell takes what it starts out of a job
    /// that allows that.
    ///
    /// # Safety
    /// `handle` must be an open handle to a process, valid for this call.
    pub unsafe fn of(handle: Handle) -> io::Result<Self> {
        // SAFETY: both arguments may be null.
        let job = Self(unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) });
        if job.0.is_null() {
            return Err(io::Error::last_os_error());
        }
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
