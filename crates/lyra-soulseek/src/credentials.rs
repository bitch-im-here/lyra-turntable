//! Secret storage for the Soulseek plugin.
//!
//! Three secrets exist: the Soulseek **username** and **password** the user types
//! in the UI, and the slskd **API key** Lyra generates. They are stored at rest in
//! the **Windows Credential Manager** (generic credentials under
//! `Lyra Turntable/Soulseek/*`), never written to the repo, a config file, or a
//! log, and only ever handed to the slskd child process as environment variables.
//!
//! The store is a trait so tests (and non-Windows CI) use an in-memory
//! implementation and never touch the real OS vault.

use std::collections::HashMap;
use std::sync::Mutex;

use crate::error::{Error, Result};

/// Credential-store target names (the "key" within the store).
pub const TARGET_USERNAME: &str = "Lyra Turntable/Soulseek/Username";
pub const TARGET_PASSWORD: &str = "Lyra Turntable/Soulseek/Password";
pub const TARGET_API_KEY: &str = "Lyra Turntable/Soulseek/ApiKey";

/// The Soulseek account credentials (never logged, never serialised to disk).
#[derive(Clone)]
pub struct Credentials {
    pub username: String,
    pub password: String,
}

impl std::fmt::Debug for Credentials {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // Never print the password; redact both to be safe.
        f.debug_struct("Credentials")
            .field("username", &"[REDACTED]")
            .field("password", &"[REDACTED]")
            .finish()
    }
}

/// A secret store keyed by target name.
pub trait CredentialStore: Send + Sync {
    /// Store `secret` under `target`, overwriting any existing value.
    fn set(&self, target: &str, secret: &str) -> Result<()>;
    /// Read the secret at `target`, or `None` if it is not set.
    fn get(&self, target: &str) -> Result<Option<String>>;
    /// Delete the secret at `target` (no error if it is already absent).
    fn delete(&self, target: &str) -> Result<()>;
}

/// Convenience helpers over any [`CredentialStore`].
pub trait SoulseekSecrets: CredentialStore {
    /// Store the Soulseek username + password.
    fn set_credentials(&self, creds: &Credentials) -> Result<()> {
        self.set(TARGET_USERNAME, &creds.username)?;
        self.set(TARGET_PASSWORD, &creds.password)
    }
    /// Read the Soulseek credentials, if both parts are present.
    fn credentials(&self) -> Result<Option<Credentials>> {
        match (self.get(TARGET_USERNAME)?, self.get(TARGET_PASSWORD)?) {
            (Some(username), Some(password)) => Ok(Some(Credentials { username, password })),
            _ => Ok(None),
        }
    }
    /// Remove the stored Soulseek credentials.
    fn clear_credentials(&self) -> Result<()> {
        self.delete(TARGET_USERNAME)?;
        self.delete(TARGET_PASSWORD)
    }
    /// Store the generated slskd API key.
    fn set_api_key(&self, key: &str) -> Result<()> {
        self.set(TARGET_API_KEY, key)
    }
    /// Read the stored slskd API key, generating + storing a new one if absent.
    fn api_key_or_create(&self) -> Result<String> {
        if let Some(k) = self.get(TARGET_API_KEY)? {
            if !k.is_empty() {
                return Ok(k);
            }
        }
        let k = crate::config::generate_api_key()?;
        self.set_api_key(&k)?;
        Ok(k)
    }
}

impl<T: CredentialStore + ?Sized> SoulseekSecrets for T {}

/// An in-memory store for tests and non-Windows builds. Secrets live only in
/// process memory and are dropped with the process.
#[derive(Default)]
pub struct MemoryCredentialStore {
    map: Mutex<HashMap<String, String>>,
}

impl CredentialStore for MemoryCredentialStore {
    fn set(&self, target: &str, secret: &str) -> Result<()> {
        self.map
            .lock()
            .unwrap()
            .insert(target.to_string(), secret.to_string());
        Ok(())
    }
    fn get(&self, target: &str) -> Result<Option<String>> {
        Ok(self.map.lock().unwrap().get(target).cloned())
    }
    fn delete(&self, target: &str) -> Result<()> {
        self.map.lock().unwrap().remove(target);
        Ok(())
    }
}

/// The real Windows Credential Manager store (generic credentials).
#[cfg(windows)]
pub struct WindowsCredentialStore;

#[cfg(windows)]
impl CredentialStore for WindowsCredentialStore {
    fn set(&self, target: &str, secret: &str) -> Result<()> {
        windows_impl::write(target, secret)
    }
    fn get(&self, target: &str) -> Result<Option<String>> {
        windows_impl::read(target)
    }
    fn delete(&self, target: &str) -> Result<()> {
        windows_impl::delete(target)
    }
}

#[cfg(windows)]
mod windows_impl {
    use super::{Error, Result};
    use std::ffi::c_void;
    use windows_sys::Win32::Foundation::{ERROR_NOT_FOUND, FILETIME};
    use windows_sys::Win32::Security::Credentials::{
        CredDeleteW, CredFree, CredReadW, CredWriteW, CREDENTIALW, CRED_PERSIST_LOCAL_MACHINE,
        CRED_TYPE_GENERIC,
    };

    /// Encode a Rust string as a NUL-terminated UTF-16 buffer.
    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    pub fn write(target: &str, secret: &str) -> Result<()> {
        let mut target_w = wide(target);
        let blob = secret.as_bytes();
        let mut cred: CREDENTIALW = unsafe { std::mem::zeroed() };
        cred.Type = CRED_TYPE_GENERIC;
        cred.TargetName = target_w.as_mut_ptr();
        cred.CredentialBlobSize = blob.len() as u32;
        cred.CredentialBlob = blob.as_ptr() as *mut u8;
        cred.Persist = CRED_PERSIST_LOCAL_MACHINE;
        cred.LastWritten = FILETIME {
            dwLowDateTime: 0,
            dwHighDateTime: 0,
        };
        // SAFETY: all pointers remain valid for the duration of the call.
        let ok = unsafe { CredWriteW(&cred, 0) };
        if ok == 0 {
            let code = unsafe { windows_sys::Win32::Foundation::GetLastError() };
            return Err(Error::Credential(format!(
                "CredWriteW failed (code {code})"
            )));
        }
        Ok(())
    }

    pub fn read(target: &str) -> Result<Option<String>> {
        let target_w = wide(target);
        let mut pcred: *mut CREDENTIALW = std::ptr::null_mut();
        // SAFETY: target_w is NUL-terminated; pcred receives an owned pointer we free.
        let ok = unsafe { CredReadW(target_w.as_ptr(), CRED_TYPE_GENERIC, 0, &mut pcred) };
        if ok == 0 {
            let code = unsafe { windows_sys::Win32::Foundation::GetLastError() };
            if code == ERROR_NOT_FOUND {
                return Ok(None);
            }
            return Err(Error::Credential(format!("CredReadW failed (code {code})")));
        }
        // SAFETY: CredReadW succeeded, so pcred points at a valid credential.
        let result = unsafe {
            let cred = &*pcred;
            let len = cred.CredentialBlobSize as usize;
            let bytes = std::slice::from_raw_parts(cred.CredentialBlob as *const u8, len);
            let s = String::from_utf8_lossy(bytes).into_owned();
            CredFree(pcred as *const c_void);
            s
        };
        Ok(Some(result))
    }

    pub fn delete(target: &str) -> Result<()> {
        let target_w = wide(target);
        // SAFETY: target_w is NUL-terminated.
        let ok = unsafe { CredDeleteW(target_w.as_ptr(), CRED_TYPE_GENERIC, 0) };
        if ok == 0 {
            let code = unsafe { windows_sys::Win32::Foundation::GetLastError() };
            if code == ERROR_NOT_FOUND {
                return Ok(());
            }
            return Err(Error::Credential(format!(
                "CredDeleteW failed (code {code})"
            )));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn memory_store_roundtrip() {
        let store = MemoryCredentialStore::default();
        store.set("t", "secret").unwrap();
        assert_eq!(store.get("t").unwrap().as_deref(), Some("secret"));
        store.delete("t").unwrap();
        assert_eq!(store.get("t").unwrap(), None);
        // Deleting an absent key is fine.
        store.delete("t").unwrap();
    }

    #[test]
    fn credentials_helpers() {
        let store = MemoryCredentialStore::default();
        assert!(store.credentials().unwrap().is_none());
        store
            .set_credentials(&Credentials {
                username: "u".into(),
                password: "p".into(),
            })
            .unwrap();
        let c = store.credentials().unwrap().unwrap();
        assert_eq!(c.username, "u");
        assert_eq!(c.password, "p");
        store.clear_credentials().unwrap();
        assert!(store.credentials().unwrap().is_none());
    }

    #[test]
    fn api_key_created_once_and_persists() {
        let store = MemoryCredentialStore::default();
        let k1 = store.api_key_or_create().unwrap();
        let k2 = store.api_key_or_create().unwrap();
        assert_eq!(k1, k2, "key must be reused once created");
        assert_eq!(k1.len(), 48);
    }

    #[test]
    fn credentials_debug_is_redacted() {
        let c = Credentials {
            username: "alice".into(),
            password: "hunter2".into(),
        };
        let s = format!("{c:?}");
        assert!(!s.contains("alice"));
        assert!(!s.contains("hunter2"));
        assert!(s.contains("REDACTED"));
    }
}
