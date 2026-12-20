//! Start the child in a private job at creation time. Stable Command cannot yet
//! pass PROC_THREAD_ATTRIBUTE_JOB_LIST, so use CreateProcessW for this launch.

use std::ffi::{OsStr, OsString};
use std::fs::File;
use std::io;
use std::mem::{size_of, size_of_val, zeroed};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::ptr::{null, null_mut};
use std::sync::{Arc, Mutex};

use windows_sys::Win32::Foundation::{SetHandleInformation, HANDLE_FLAG_INHERIT, WAIT_OBJECT_0};
use windows_sys::Win32::System::JobObjects::*;
use windows_sys::Win32::System::Threading::*;

use super::{pump, ChildHandle, SpawnSpec};

pub struct OsChild {
    // Dropping the only job handle also stops the child on early return.
    job: OwnedHandle,
    process: OwnedHandle,
    pid: u32,
}

impl ChildHandle for OsChild {
    fn pid(&self) -> u32 {
        self.pid
    }

    fn is_alive(&mut self) -> bool {
        // SAFETY: the process handle is owned for the duration of the wait.
        unsafe { WaitForSingleObject(self.process.as_raw_handle(), 0) != WAIT_OBJECT_0 }
    }

    fn kill(&mut self) -> crate::Result<()> {
        // SAFETY: both handles belong to this launch and remain open until drop.
        unsafe {
            if TerminateJobObject(self.job.as_raw_handle(), 1) == 0 {
                let error = io::Error::last_os_error();
                if self.is_alive() {
                    return Err(error.into());
                }
            }
            if WaitForSingleObject(self.process.as_raw_handle(), INFINITE) != WAIT_OBJECT_0 {
                return Err(io::Error::last_os_error().into());
            }
        }
        Ok(())
    }
}

fn create_job() -> io::Result<OwnedHandle> {
    // SAFETY: unnamed, non-inheritable job. Adopt its handle once on success.
    unsafe {
        let raw = CreateJobObjectW(null(), null());
        if raw.is_null() {
            return Err(io::Error::last_os_error());
        }
        let job = OwnedHandle::from_raw_handle(raw);
        let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = zeroed();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if SetInformationJobObject(
            raw,
            JobObjectExtendedLimitInformation,
            (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            size_of_val(&limits) as u32,
        ) == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(job)
    }
}

struct Attributes(Vec<usize>);

impl Drop for Attributes {
    fn drop(&mut self) {
        // SAFETY: the list was initialized in place and its backing allocation is live.
        unsafe { DeleteProcThreadAttributeList(self.0.as_mut_ptr().cast()) }
    }
}

impl OsChild {
    pub(super) fn spawn(spec: &SpawnSpec, log: &Arc<Mutex<File>>) -> io::Result<Self> {
        let program = wide(&spec.program)?;
        let cwd = wide(&spec.cwd)?;
        let mut command = command_line(spec)?;
        let env = environment(&spec.envs)?;
        let job = create_job()?;
        let jobs = [job.as_raw_handle()];
        let stdin = File::open("NUL")?;
        let (out, stdout) = io::pipe()?;
        let (err, stderr) = io::pipe()?;
        let handles = [
            stdin.as_raw_handle(),
            stdout.as_raw_handle(),
            stderr.as_raw_handle(),
        ];

        // SAFETY: the attribute list has pointer-aligned storage of the requested
        // size. Both handle arrays and their owners outlive the list. Only the
        // three stdio handles are inheritable, never the job handle.
        let child = unsafe {
            for handle in handles {
                if SetHandleInformation(handle, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT) == 0 {
                    return Err(io::Error::last_os_error());
                }
            }
            let mut bytes = 0;
            InitializeProcThreadAttributeList(null_mut(), 2, 0, &mut bytes);
            if bytes == 0 {
                return Err(io::Error::last_os_error());
            }
            let mut storage = vec![0usize; bytes.div_ceil(size_of::<usize>())];
            let list = storage.as_mut_ptr().cast();
            if InitializeProcThreadAttributeList(list, 2, 0, &mut bytes) == 0 {
                return Err(io::Error::last_os_error());
            }
            let _attributes = Attributes(storage);
            for (kind, values) in [
                (PROC_THREAD_ATTRIBUTE_JOB_LIST, jobs.as_slice()),
                (PROC_THREAD_ATTRIBUTE_HANDLE_LIST, handles.as_slice()),
            ] {
                if UpdateProcThreadAttribute(
                    list,
                    0,
                    kind as usize,
                    values.as_ptr().cast(),
                    size_of_val(values),
                    null_mut(),
                    null(),
                ) == 0
                {
                    return Err(io::Error::last_os_error());
                }
            }

            // All strings are terminated UTF-16. The command line is writable
            // and the environment ends in two NULs. Adopt both returned handles.
            let mut startup: STARTUPINFOEXW = zeroed();
            startup.StartupInfo.cb = size_of_val(&startup) as u32;
            startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
            startup.StartupInfo.hStdInput = handles[0];
            startup.StartupInfo.hStdOutput = handles[1];
            startup.StartupInfo.hStdError = handles[2];
            startup.lpAttributeList = list;
            let mut info: PROCESS_INFORMATION = zeroed();
            if CreateProcessW(
                program.as_ptr(),
                command.as_mut_ptr(),
                null(),
                null(),
                1,
                CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT | EXTENDED_STARTUPINFO_PRESENT,
                env.as_ptr().cast(),
                cwd.as_ptr(),
                (&raw const startup).cast(),
                &mut info,
            ) == 0
            {
                return Err(io::Error::last_os_error());
            }
            drop(OwnedHandle::from_raw_handle(info.hThread));
            Self {
                job,
                process: OwnedHandle::from_raw_handle(info.hProcess),
                pid: info.dwProcessId,
            }
        };
        drop((stdin, stdout, stderr));
        pump(out, Arc::clone(log), spec.secrets.clone());
        pump(err, Arc::clone(log), spec.secrets.clone());
        Ok(child)
    }
}

fn wide(value: impl AsRef<OsStr>) -> io::Result<Vec<u16>> {
    let mut w: Vec<_> = value.as_ref().encode_wide().collect();
    if w.contains(&0) {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    w.push(0);
    Ok(w)
}

// slskd takes only switches and Windows paths. Quote each argument, doubling
// trailing backslashes before the closing quote. Quotes cannot occur in paths.
fn command_line(spec: &SpawnSpec) -> io::Result<Vec<u16>> {
    let mut cmd = OsString::from("\"");
    cmd.push(&spec.program);
    cmd.push("\"");
    for arg in &spec.args {
        if arg.contains('"') {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        cmd.push(" \"");
        cmd.push(arg);
        cmd.push(&arg[arg.trim_end_matches('\\').len()..]);
        cmd.push("\"");
    }
    wide(cmd)
}

fn environment(overlay: &[(String, String)]) -> io::Result<Vec<u16>> {
    let mut vars: Vec<_> = std::env::vars_os().collect();
    for (name, value) in overlay {
        vars.retain(|(key, _)| !key.eq_ignore_ascii_case(OsStr::new(name)));
        vars.push((name.into(), value.into()));
    }
    vars.sort_by_cached_key(|(key, _)| key.to_string_lossy().to_uppercase());
    let mut block = Vec::new();
    if vars.is_empty() {
        block.push(0);
    }
    for (mut name, value) in vars {
        name.push("=");
        name.push(value);
        block.extend(wide(name)?);
    }
    block.push(0);
    Ok(block)
}
