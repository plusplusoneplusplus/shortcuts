//! Folders that only this user can open, for the locks and account files
//! beside a sign-in.

use std::io;
use std::path::Path;

/// Makes `folder` and lets only this user open it, also when it is there
/// already. On Windows its access list is replaced, with whatever was granted
/// before; no program is started for it, because a busy machine can take more
/// than ten seconds to start PowerShell.
pub fn make_private(folder: &Path) -> io::Result<()> {
    system::create(folder)?;
    if !std::fs::symlink_metadata(folder)?.is_dir() {
        return Err(io::ErrorKind::NotADirectory.into());
    }
    system::restrict(folder)
}

#[cfg(unix)]
mod system {
    use super::*;
    use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};

    pub fn create(folder: &Path) -> io::Result<()> {
        std::fs::DirBuilder::new().recursive(true).mode(0o700).create(folder)
    }

    pub fn restrict(folder: &Path) -> io::Result<()> {
        // SAFETY: it only reads the process's user id.
        if std::fs::symlink_metadata(folder)?.uid() != unsafe { libc::getuid() } {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        std::fs::set_permissions(folder, std::fs::Permissions::from_mode(0o700))
    }
}

#[cfg(windows)]
mod system {
    use super::*;
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;
    use std::ptr;

    /// `GetCurrentProcessToken()`: a constant that needs no closing.
    const PROCESS_TOKEN: isize = -4;
    const TOKEN_USER: i32 = 1;
    const ACL_REVISION: u32 = 2;
    /// `OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE`: files and folders inside get it too.
    const INHERITED_INSIDE: u32 = 0x1 | 0x2;
    const FILE_ALL_ACCESS: u32 = 0x001F_01FF;
    const SE_FILE_OBJECT: i32 = 1;
    /// `DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION`: the
    /// list is replaced, and nothing is inherited from the parent folder.
    const PROTECTED_LIST: u32 = 0x4 | 0x8000_0000;

    #[link(name = "advapi32")]
    extern "system" {
        fn GetTokenInformation(
            token: isize,
            class: i32,
            info: *mut c_void,
            size: u32,
            needed: *mut u32,
        ) -> i32;
        fn InitializeAcl(acl: *mut c_void, size: u32, revision: u32) -> i32;
        fn AddAccessAllowedAceEx(
            acl: *mut c_void,
            revision: u32,
            flags: u32,
            access: u32,
            sid: *const c_void,
        ) -> i32;
        fn SetNamedSecurityInfoW(
            name: *const u16,
            kind: i32,
            what: u32,
            owner: *const c_void,
            group: *const c_void,
            dacl: *const c_void,
            sacl: *const c_void,
        ) -> u32;
    }

    fn done(result: i32) -> io::Result<()> {
        if result == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    pub fn create(folder: &Path) -> io::Result<()> {
        std::fs::create_dir_all(folder)
    }

    pub fn restrict(folder: &Path) -> io::Result<()> {
        // A user id takes at most 68 bytes, so both buffers have room to
        // spare; `u64` keeps them aligned.
        let mut user = [0u64; 32];
        let mut list = [0u64; 32];
        let size = size_of_val(&user) as u32;
        let name = std::path::absolute(folder)?;
        let name: Vec<u16> = name.as_os_str().encode_wide().chain([0]).collect();
        // SAFETY: every pointer is to a live buffer of the size given with it.
        // `TOKEN_USER` starts with the pointer to the user's id, which lies in
        // the same buffer, and `name` ends with a zero.
        unsafe {
            let mut needed = 0;
            let info = user.as_mut_ptr().cast();
            done(GetTokenInformation(PROCESS_TOKEN, TOKEN_USER, info, size, &mut needed))?;
            let sid = *user.as_ptr().cast::<*const c_void>();
            let list = list.as_mut_ptr().cast();
            done(InitializeAcl(list, size, ACL_REVISION))?;
            done(AddAccessAllowedAceEx(
                list,
                ACL_REVISION,
                INHERITED_INSIDE,
                FILE_ALL_ACCESS,
                sid,
            ))?;
            let none = ptr::null();
            match SetNamedSecurityInfoW(
                name.as_ptr(),
                SE_FILE_OBJECT,
                PROTECTED_LIST,
                none,
                none,
                list,
                none,
            ) {
                0 => Ok(()),
                code => Err(io::Error::from_raw_os_error(code as i32)),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    fn mode(folder: &Path) -> u32 {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(folder).unwrap().permissions().mode() & 0o777
    }

    #[cfg(unix)]
    #[test]
    fn closes_new_and_old_folders_to_others() {
        use std::os::unix::fs::PermissionsExt;
        let root = tempfile::tempdir().unwrap();
        let folder = root.path().join("a").join("b");
        make_private(&folder).unwrap();
        assert_eq!(mode(&folder), 0o700);
        std::fs::set_permissions(&folder, std::fs::Permissions::from_mode(0o755)).unwrap();
        make_private(&folder).unwrap();
        assert_eq!(mode(&folder), 0o700);
    }

    /// The access list as `icacls` shows it: one `name:(…)(…)` for each grant.
    #[cfg(windows)]
    fn grants(path: &Path) -> Vec<String> {
        let shown = std::process::Command::new("icacls").arg(path).output().unwrap();
        assert!(shown.status.success());
        let shown = String::from_utf8_lossy(&shown.stdout).into_owned();
        shown.lines().filter_map(|line| Some(line[line.find(":(")? + 1..].to_owned())).collect()
    }

    #[cfg(windows)]
    #[test]
    fn closes_new_and_old_folders_to_others() {
        let root = tempfile::tempdir().unwrap();
        let folder = root.path().join("a b").join("ü");
        make_private(&folder).unwrap();
        assert_eq!(grants(&folder), ["(OI)(CI)(F)"]);
        let granted = std::process::Command::new("icacls")
            .arg(&folder)
            .args(["/grant", "*S-1-1-0:(OI)(CI)F"])
            .output()
            .unwrap();
        assert!(granted.status.success());
        assert_eq!(grants(&folder).len(), 2);
        make_private(&folder).unwrap();
        assert_eq!(grants(&folder), ["(OI)(CI)(F)"]);
        let file = folder.join("account.json");
        std::fs::write(&file, "{}").unwrap();
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "{}");
        assert_eq!(grants(&file), ["(I)(F)"]);
    }

    #[test]
    fn refuses_what_is_no_folder() {
        let root = tempfile::tempdir().unwrap();
        let file = root.path().join("file");
        std::fs::write(&file, "").unwrap();
        assert!(make_private(&file).is_err());
        #[cfg(unix)]
        {
            let link = root.path().join("link");
            std::os::unix::fs::symlink(root.path(), &link).unwrap();
            assert!(make_private(&link).is_err());
        }
    }
}
