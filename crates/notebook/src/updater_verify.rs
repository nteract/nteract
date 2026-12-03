//! OS-native code-signature verification for in-app desktop updates.
//!
//! `tauri-plugin-updater` verifies only the Ed25519 minisign signature on
//! downloaded payloads and downloads without OS quarantine/MOTW attributes.
//! This module wraps `update.download` -> OS signature verification ->
//! `update.install` so that an Ed25519 key or algorithm compromise cannot
//! install unsigned or third-party-signed binaries on macOS or Windows:
//!
//! - **macOS:** Safely extracts the `.tar.gz` update into a private temp
//!   directory (rejecting traversal, duplicate paths, hard links, and any
//!   symlink chain or write-through-symlink) and runs
//!   `/usr/bin/codesign --verify --deep --strict -R ...`, requiring a valid
//!   Apple Developer ID Application certificate chain plus exact `identifier`
//!   and `certificate leaf[subject.OU]` (Team ID) match against the currently
//!   running signed `.app` bundle.
//! - **Windows:** Extracts the single `.exe`/`.msi` installer (raw or
//!   single-entry top-level `.zip`), validates it via `WinVerifyTrust`
//!   (`WINTRUST_ACTION_GENERIC_VERIFY_V2`), requires both the verified leaf
//!   Authenticode Subject and the verified chain's root CA certificate DER to
//!   match the currently running signed executable (surviving Azure Artifact
//!   Signing's short-lived leaf and rotating issuing-CA certificates), and
//!   passes those exact verified raw installer bytes directly to
//!   `update.install`.
//! - **Linux:** AppImage/deb/rpm lack an OS-native Authenticode equivalent;
//!   proceeds after `tauri-plugin-updater`'s minisign verification (tracked in
//!   issue #5419 for upstream PQC updater signatures).

#[cfg(any(target_os = "macos", target_os = "windows", test))]
use std::path::{Component, Path, PathBuf};

use serde::Serialize;
use tauri::{Emitter, WebviewWindow};
use tauri_plugin_updater::UpdaterExt;

pub const DOWNLOAD_PROGRESS_EVENT: &str = "upgrade:download-progress";

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "event", content = "data")]
pub enum UpdateDownloadEvent {
    Started {
        #[serde(rename = "contentLength")]
        content_length: Option<u64>,
    },
    Progress {
        #[serde(rename = "chunkLength")]
        chunk_length: usize,
    },
    Finished,
}

/// Downloads the available update, verifies its OS-native code signature
/// against the running application's signer identity, and installs it.
///
/// Restricted to the `"upgrade"` window; frontend capabilities do not grant
/// direct `updater:allow-download-and-install` or `updater:allow-install`.
#[tauri::command]
pub async fn download_and_install_update(
    app: tauri::AppHandle,
    window: WebviewWindow,
) -> Result<(), String> {
    if window.label() != "upgrade" {
        return Err("Updates may only be installed from the upgrade window".to_string());
    }

    let updater = app
        .updater()
        .map_err(|e| format!("Failed to initialize updater: {e}"))?;
    let update = updater
        .check()
        .await
        .map_err(|e| format!("Failed to check for updates: {e}"))?
        .ok_or_else(|| {
            "The update is no longer available. Please close this window and check for updates again."
                .to_string()
        })?;

    let mut started = false;
    let progress_window = window.clone();
    let finish_window = window.clone();
    let bytes = update
        .download(
            move |chunk_length, content_length| {
                if !started {
                    started = true;
                    let _ = progress_window.emit(
                        DOWNLOAD_PROGRESS_EVENT,
                        UpdateDownloadEvent::Started { content_length },
                    );
                }
                let _ = progress_window.emit(
                    DOWNLOAD_PROGRESS_EVENT,
                    UpdateDownloadEvent::Progress { chunk_length },
                );
            },
            move || {
                let _ = finish_window.emit(DOWNLOAD_PROGRESS_EVENT, UpdateDownloadEvent::Finished);
            },
        )
        .await
        .map_err(|e| format!("Failed to download update: {e}"))?;

    // Move `bytes` into the blocking verifier and install the exact verified
    // payload it returns (avoids doubling memory and ensures on Windows that
    // `update.install` executes the exact verified raw `.exe`/`.msi`).
    let verified_bytes = tokio::task::spawn_blocking(move || verify_update_os_signature(bytes))
        .await
        .map_err(|e| format!("Update signature verification task failed: {e}"))??;

    update
        .install(&verified_bytes)
        .map_err(|e| format!("Failed to install verified update: {e}"))
}

fn verify_update_os_signature(bytes: Vec<u8>) -> Result<Vec<u8>, String> {
    #[cfg(target_os = "macos")]
    {
        macos::verify_macos_update(&bytes)?;
        Ok(bytes)
    }
    #[cfg(target_os = "windows")]
    {
        windows::verify_windows_update(bytes)
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        log::info!(
            "[updater] minisign verification passed; no OS-native code-signature verifier on this platform"
        );
        Ok(bytes)
    }
}

/// Validates that a relative archive entry path cannot escape its extraction root.
#[cfg(any(target_os = "macos", target_os = "windows", test))]
fn validate_relative_archive_path(path: &Path) -> Result<PathBuf, String> {
    let mut clean = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::Normal(part) => clean.push(part),
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(format!(
                    "Update archive contains unsafe path component: {}",
                    path.display()
                ));
            }
        }
    }
    if clean.as_os_str().is_empty() {
        return Err("Update archive contains empty entry path".to_string());
    }
    Ok(clean)
}

#[cfg(any(target_os = "macos", test))]
mod macos {
    use super::*;
    use flate2::read::GzDecoder;
    use std::collections::HashSet;
    use std::io::Cursor;

    #[cfg(target_os = "macos")]
    use std::process::Command;

    #[derive(Debug, Clone, PartialEq, Eq)]
    pub(super) struct MacOsSigningIdentity {
        pub(super) bundle_id: String,
        pub(super) team_id: String,
    }

    pub(super) fn parse_codesign_identity(stderr: &str) -> Result<MacOsSigningIdentity, String> {
        let mut bundle_id: Option<String> = None;
        let mut team_id: Option<String> = None;

        for line in stderr.lines() {
            if let Some(value) = line.strip_prefix("Identifier=") {
                bundle_id = Some(value.trim().to_string());
            } else if let Some(value) = line.strip_prefix("TeamIdentifier=") {
                team_id = Some(value.trim().to_string());
            }
        }

        let bundle_id =
            bundle_id.ok_or_else(|| "Running app signature is missing Identifier".to_string())?;
        if bundle_id.is_empty()
            || !bundle_id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
        {
            return Err(format!("Running app has invalid Identifier: {bundle_id:?}"));
        }

        let team_id =
            team_id.ok_or_else(|| "Running app signature is missing TeamIdentifier".to_string())?;
        if team_id.len() != 10
            || !team_id
                .bytes()
                .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
        {
            return Err(format!(
                "Running app has invalid or unsigned TeamIdentifier: {team_id:?}"
            ));
        }

        Ok(MacOsSigningIdentity { bundle_id, team_id })
    }

    /// Requires Apple's Developer ID Application chain (intermediate OID
    /// `1.2.840.113635.100.6.2.6`, leaf OID `1.2.840.113635.100.6.1.13`), plus
    /// exact bundle identifier and Team ID match.
    pub(super) fn build_designated_requirement(identity: &MacOsSigningIdentity) -> String {
        format!(
            "anchor apple generic and identifier \"{}\" and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = \"{}\"",
            identity.bundle_id, identity.team_id
        )
    }

    #[cfg(target_os = "macos")]
    fn find_enclosing_app_bundle(exe_path: &Path) -> Option<PathBuf> {
        for ancestor in exe_path.ancestors() {
            if ancestor.extension().and_then(|e| e.to_str()) == Some("app") && ancestor.is_dir() {
                return Some(ancestor.to_path_buf());
            }
        }
        None
    }

    /// Verifies that every existing path prefix of `rel_path` under `dest_dir`
    /// is a real directory (not a symlink or file), preventing symlink-chain
    /// write-through attacks before `codesign` runs.
    fn ensure_no_symlink_ancestors(
        dest_dir: &Path,
        rel_path: &Path,
        symlink_paths: &HashSet<PathBuf>,
    ) -> Result<(), String> {
        let mut prefix = PathBuf::new();
        let components: Vec<_> = rel_path.components().collect();
        for component in components.iter().take(components.len().saturating_sub(1)) {
            prefix.push(component);
            if symlink_paths.contains(&prefix) {
                return Err(format!(
                    "macOS update archive writes through symlink ancestor: {}",
                    rel_path.display()
                ));
            }
            let full = dest_dir.join(&prefix);
            match std::fs::symlink_metadata(&full) {
                Ok(meta) => {
                    if !meta.file_type().is_dir() {
                        return Err(format!(
                            "macOS update archive has non-directory ancestor: {}",
                            prefix.display()
                        ));
                    }
                }
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
                Err(err) => {
                    return Err(format!(
                        "Failed to inspect macOS update extraction path {}: {err}",
                        prefix.display()
                    ));
                }
            }
        }
        Ok(())
    }

    /// Safely extracts a macOS `.tar.gz` update into `dest_dir` and returns the
    /// path to its single top-level `.app` bundle. Rejects path traversal,
    /// duplicate entry paths, hard links, non-bundle entries, escaping
    /// symlinks, and any entry whose parent traverses a symlink.
    pub(super) fn extract_macos_app_bundle(
        bytes: &[u8],
        dest_dir: &Path,
    ) -> Result<PathBuf, String> {
        let decoder = GzDecoder::new(Cursor::new(bytes));
        let mut archive = tar::Archive::new(decoder);
        archive.set_preserve_permissions(false);
        archive.set_unpack_xattrs(false);

        let mut top_level_dirs: HashSet<PathBuf> = HashSet::new();
        let mut seen_paths: HashSet<PathBuf> = HashSet::new();
        let mut symlink_paths: HashSet<PathBuf> = HashSet::new();

        let entries = archive
            .entries()
            .map_err(|e| format!("Failed to read macOS update tar.gz: {e}"))?;

        for entry_res in entries {
            let mut entry =
                entry_res.map_err(|e| format!("Failed to read macOS update tar entry: {e}"))?;
            let raw_path = entry
                .path()
                .map_err(|e| format!("Invalid path in macOS update tar: {e}"))?
                .into_owned();
            let clean_rel = validate_relative_archive_path(&raw_path)?;

            if !seen_paths.insert(clean_rel.clone()) {
                return Err(format!(
                    "macOS update archive contains duplicate entry path: {}",
                    clean_rel.display()
                ));
            }

            let first = clean_rel
                .components()
                .next()
                .ok_or_else(|| "Empty entry path in macOS update archive".to_string())?;
            let top = PathBuf::from(first.as_os_str());
            if top.extension().and_then(|e| e.to_str()) != Some("app") {
                return Err(format!(
                    "macOS update archive contains unexpected top-level entry: {}",
                    top.display()
                ));
            }
            top_level_dirs.insert(top);
            if top_level_dirs.len() > 1 {
                return Err("macOS update archive contains multiple .app bundles".to_string());
            }

            ensure_no_symlink_ancestors(dest_dir, &clean_rel, &symlink_paths)?;

            let entry_type = entry.header().entry_type();
            if entry_type.is_symlink() {
                let target = entry
                    .link_name()
                    .map_err(|e| format!("Invalid link target in macOS update tar: {e}"))?
                    .ok_or_else(|| "Missing link target in macOS update tar".to_string())?;
                if target.is_absolute() {
                    return Err(format!(
                        "macOS update archive contains absolute symlink target: {}",
                        target.display()
                    ));
                }
                let link_parent = clean_rel
                    .parent()
                    .map(Path::to_path_buf)
                    .unwrap_or_default();
                if !link_stays_within_root(&link_parent, &target) {
                    return Err(format!(
                        "macOS update archive symlink escapes bundle root: {} -> {}",
                        clean_rel.display(),
                        target.display()
                    ));
                }
                symlink_paths.insert(clean_rel.clone());
            } else if entry_type.is_hard_link() {
                return Err(format!(
                    "macOS update archive contains disallowed hard link: {}",
                    clean_rel.display()
                ));
            } else if !(entry_type.is_file() || entry_type.is_dir()) {
                return Err(format!(
                    "macOS update archive contains unsupported entry type: {entry_type:?}"
                ));
            }

            let dest_path = dest_dir.join(&clean_rel);
            if let Some(parent) = dest_path.parent() {
                std::fs::create_dir_all(parent)
                    .map_err(|e| format!("Failed to create update verification directory: {e}"))?;
            }
            entry.unpack(&dest_path).map_err(|e| {
                format!(
                    "Failed to unpack macOS update entry {}: {e}",
                    clean_rel.display()
                )
            })?;
        }

        let app_name = top_level_dirs
            .into_iter()
            .next()
            .ok_or_else(|| "macOS update archive did not contain a .app bundle".to_string())?;
        let app_path = dest_dir.join(app_name);
        if !app_path.is_dir() {
            return Err("Extracted macOS update .app entry is not a directory".to_string());
        }
        Ok(app_path)
    }

    /// Checks that a relative symlink stays inside the top-level `.app` bundle
    /// directory (depth 0 = `<AppName>.app`, skipping the first path component
    /// because `tauri-plugin-updater` strips it during installation).
    fn link_stays_within_root(parent_rel: &Path, target: &Path) -> bool {
        let mut depth: isize = 0;
        for c in parent_rel.components().skip(1) {
            if matches!(c, Component::Normal(_)) {
                depth += 1;
            }
        }
        for c in target.components() {
            match c {
                Component::CurDir => {}
                Component::Normal(_) => depth += 1,
                Component::ParentDir => {
                    depth -= 1;
                    if depth < 0 {
                        return false;
                    }
                }
                Component::RootDir | Component::Prefix(_) => return false,
            }
        }
        true
    }

    #[cfg(target_os = "macos")]
    fn read_running_app_identity() -> Result<Option<MacOsSigningIdentity>, String> {
        let exe = std::env::current_exe()
            .map_err(|e| format!("Failed to locate running executable: {e}"))?;
        let Some(app_bundle) = find_enclosing_app_bundle(&exe) else {
            if cfg!(debug_assertions) {
                log::warn!(
                    "[updater] debug build outside .app bundle; skipping macOS codesign self-anchor"
                );
                return Ok(None);
            }
            return Err(format!(
                "Cannot verify update signature: running binary {} is not inside a .app bundle",
                exe.display()
            ));
        };

        let output = Command::new("/usr/bin/codesign")
            .args(["-dv", "--verbose=4"])
            .arg(&app_bundle)
            .output()
            .map_err(|e| format!("Failed to execute /usr/bin/codesign: {e}"))?;
        if !output.status.success() {
            if cfg!(debug_assertions) {
                log::warn!(
                    "[updater] debug .app bundle is unsigned; skipping macOS codesign self-anchor"
                );
                return Ok(None);
            }
            return Err(format!(
                "Running app bundle failed codesign inspection: {}",
                String::from_utf8_lossy(&output.stderr).trim()
            ));
        }

        let stderr = String::from_utf8_lossy(&output.stderr);
        match parse_codesign_identity(&stderr) {
            Ok(identity) => Ok(Some(identity)),
            Err(err) if cfg!(debug_assertions) => {
                log::warn!(
                    "[updater] debug .app bundle lacks Developer ID TeamIdentifier ({err}); skipping macOS codesign check"
                );
                Ok(None)
            }
            Err(err) => Err(err),
        }
    }

    #[cfg(target_os = "macos")]
    pub(super) fn verify_macos_app_signature(
        app_path: &Path,
        expected: &MacOsSigningIdentity,
    ) -> Result<(), String> {
        let requirement = build_designated_requirement(expected);
        let output = Command::new("/usr/bin/codesign")
            .args(["--verify", "--deep", "--strict", "--verbose=2", "-R"])
            .arg(&requirement)
            .arg(app_path)
            .output()
            .map_err(|e| format!("Failed to execute /usr/bin/codesign: {e}"))?;
        if !output.status.success() {
            return Err(format!(
                "Downloaded macOS update failed Apple Developer ID code-signature verification (expected {} / {}): {}",
                expected.bundle_id,
                expected.team_id,
                String::from_utf8_lossy(&output.stderr).trim()
            ));
        }
        Ok(())
    }

    #[cfg(target_os = "macos")]
    pub(super) fn verify_macos_update(bytes: &[u8]) -> Result<(), String> {
        let Some(expected) = read_running_app_identity()? else {
            return Ok(());
        };
        let temp_dir = tempfile::Builder::new()
            .prefix("nteract-update-verify-")
            .tempdir()
            .map_err(|e| format!("Failed to create macOS verification temp dir: {e}"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ =
                std::fs::set_permissions(temp_dir.path(), std::fs::Permissions::from_mode(0o700));
        }
        let app_path = extract_macos_app_bundle(bytes, temp_dir.path())?;
        verify_macos_app_signature(&app_path, &expected)?;
        log::info!(
            "[updater] verified macOS Developer ID signature for {} (Team {})",
            expected.bundle_id,
            expected.team_id
        );
        Ok(())
    }
}

#[cfg(any(target_os = "windows", test))]
mod windows {
    use super::*;
    use std::io::{Cursor, Read};

    /// Extracts the single raw `.exe` or `.msi` installer from a Windows
    /// update payload (raw PE, raw MSI, or single-entry top-level `.zip`),
    /// stages it in `dest_dir`, and returns `(staged_path, raw_installer_bytes)`
    /// so `update.install` executes the exact verified raw binary rather than
    /// re-extracting a ZIP archive.
    pub(super) fn extract_windows_installer(
        bytes: Vec<u8>,
        dest_dir: &Path,
    ) -> Result<(PathBuf, Vec<u8>), String> {
        if bytes.starts_with(b"MZ") {
            let path = dest_dir.join("installer.exe");
            std::fs::write(&path, &bytes)
                .map_err(|e| format!("Failed to stage Windows .exe update: {e}"))?;
            return Ok((path, bytes));
        }
        if bytes.starts_with(b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1") {
            let path = dest_dir.join("installer.msi");
            std::fs::write(&path, &bytes)
                .map_err(|e| format!("Failed to stage Windows .msi update: {e}"))?;
            return Ok((path, bytes));
        }
        if bytes.starts_with(b"PK\x03\x04") {
            let mut archive = zip::ZipArchive::new(Cursor::new(bytes))
                .map_err(|e| format!("Failed to open Windows update zip: {e}"))?;
            if archive.len() != 1 {
                return Err(format!(
                    "Windows update zip must contain exactly one installer entry (found {})",
                    archive.len()
                ));
            }
            let mut entry = archive
                .by_index(0)
                .map_err(|e| format!("Failed to read Windows update zip entry: {e}"))?;
            if entry.is_dir() {
                return Err("Windows update zip entry is a directory".to_string());
            }
            let raw_name = entry.name().to_string();
            if raw_name.ends_with('.') || raw_name.ends_with(' ') {
                return Err(format!(
                    "Windows update zip entry has unsafe trailing dot or space: {raw_name:?}"
                ));
            }
            let enclosed = entry
                .enclosed_name()
                .ok_or_else(|| "Windows update zip contains unsafe entry path".to_string())?;
            let clean = validate_relative_archive_path(&enclosed)?;
            if clean.components().count() != 1 {
                return Err(format!(
                    "Windows update zip entry must be a top-level file: {}",
                    clean.display()
                ));
            }
            let ext = clean
                .extension()
                .and_then(|e| e.to_str())
                .map(str::to_ascii_lowercase);
            let ext = match ext.as_deref() {
                Some("exe") => "exe",
                Some("msi") => "msi",
                _ => {
                    return Err(format!(
                        "Windows update zip entry is not a .exe or .msi installer: {}",
                        clean.display()
                    ));
                }
            };

            let mut installer_bytes = Vec::new();
            entry
                .read_to_end(&mut installer_bytes)
                .map_err(|e| format!("Failed to read Windows installer from zip: {e}"))?;
            if (ext == "exe" && !installer_bytes.starts_with(b"MZ"))
                || (ext == "msi"
                    && !installer_bytes.starts_with(b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"))
            {
                return Err(format!(
                    "Windows update zip entry {} does not match expected {ext} magic bytes",
                    clean.display()
                ));
            }
            let out_path = dest_dir.join(format!("installer.{ext}"));
            std::fs::write(&out_path, &installer_bytes)
                .map_err(|e| format!("Failed to stage extracted Windows installer: {e}"))?;
            return Ok((out_path, installer_bytes));
        }
        Err("Unsupported Windows update payload format".to_string())
    }

    #[cfg(target_os = "windows")]
    mod win32 {
        use super::*;
        use std::os::windows::ffi::OsStrExt;
        use std::ptr;
        use windows_sys::Win32::Foundation::HANDLE;
        use windows_sys::Win32::Security::Cryptography::{
            CertGetNameStringW, CERT_CONTEXT, CERT_NAME_RDN_TYPE, CERT_X500_NAME_STR,
        };
        use windows_sys::Win32::Security::WinTrust::{
            WTHelperGetProvCertFromChain, WTHelperGetProvSignerFromChain,
            WTHelperProvDataFromStateData, WinVerifyTrust, WINTRUST_ACTION_GENERIC_VERIFY_V2,
            WINTRUST_DATA, WINTRUST_DATA_0, WINTRUST_FILE_INFO, WTD_CHOICE_FILE,
            WTD_REVOKE_WHOLECHAIN, WTD_STATEACTION_CLOSE, WTD_STATEACTION_VERIFY, WTD_UI_NONE,
        };

        #[derive(Debug, Clone, PartialEq, Eq)]
        struct AuthenticodeIdentity {
            subject: String,
            root_cert_der: Vec<u8>,
        }

        unsafe fn cert_x500_name(cert: *const CERT_CONTEXT, flags: u32) -> Result<String, String> {
            let str_type = CERT_X500_NAME_STR;
            let len = CertGetNameStringW(
                cert,
                CERT_NAME_RDN_TYPE,
                flags,
                (&str_type as *const u32).cast(),
                ptr::null_mut(),
                0,
            );
            if len <= 1 {
                return Err("Authenticode certificate name is empty".to_string());
            }
            let mut buf = vec![0u16; len as usize];
            let written = CertGetNameStringW(
                cert,
                CERT_NAME_RDN_TYPE,
                flags,
                (&str_type as *const u32).cast(),
                buf.as_mut_ptr(),
                len,
            );
            if written <= 1 {
                return Err("Failed to format Authenticode certificate name".to_string());
            }
            let name = String::from_utf16_lossy(&buf[..(written as usize - 1)]);
            if name.trim().is_empty() {
                return Err("Authenticode certificate name is blank".to_string());
            }
            Ok(name)
        }

        fn extract_verified_identity(state_data: HANDLE) -> Result<AuthenticodeIdentity, String> {
            if state_data == 0 {
                return Err("WinVerifyTrust returned empty state data".to_string());
            }
            unsafe {
                let prov_data = WTHelperProvDataFromStateData(state_data);
                if prov_data.is_null() {
                    return Err("WinVerifyTrust provider data unavailable".to_string());
                }
                let signer = WTHelperGetProvSignerFromChain(prov_data, 0, 0, 0);
                if signer.is_null() {
                    return Err("Authenticode signer missing from verified chain".to_string());
                }
                let chain_len = (*signer).csCertChain;
                if chain_len == 0 {
                    return Err("Authenticode signer has empty certificate chain".to_string());
                }
                let leaf_prov_cert = WTHelperGetProvCertFromChain(signer, 0);
                if leaf_prov_cert.is_null() || (*leaf_prov_cert).pCert.is_null() {
                    return Err(
                        "Authenticode leaf certificate missing from verified chain".to_string()
                    );
                }
                let root_prov_cert = WTHelperGetProvCertFromChain(signer, chain_len - 1);
                if root_prov_cert.is_null() || (*root_prov_cert).pCert.is_null() {
                    return Err(
                        "Authenticode root certificate missing from verified chain".to_string()
                    );
                }
                let root_cert = (*root_prov_cert).pCert;
                if (*root_cert).pbCertEncoded.is_null() || (*root_cert).cbCertEncoded == 0 {
                    return Err("Authenticode root certificate DER is empty".to_string());
                }
                let root_cert_der = std::slice::from_raw_parts(
                    (*root_cert).pbCertEncoded,
                    (*root_cert).cbCertEncoded as usize,
                )
                .to_vec();
                let subject = cert_x500_name((*leaf_prov_cert).pCert, 0)?;
                Ok(AuthenticodeIdentity {
                    subject,
                    root_cert_der,
                })
            }
        }

        /// Verifies `path` via `WinVerifyTrust(WINTRUST_ACTION_GENERIC_VERIFY_V2)`
        /// and returns the verified leaf signer certificate's X.500 Subject and
        /// the verified chain's root CA certificate DER bytes.
        fn verify_authenticode_identity(path: &Path) -> Result<AuthenticodeIdentity, String> {
            let wide_path: Vec<u16> = path
                .as_os_str()
                .encode_wide()
                .chain(std::iter::once(0))
                .collect();

            let mut file_info = WINTRUST_FILE_INFO {
                cbStruct: std::mem::size_of::<WINTRUST_FILE_INFO>() as u32,
                pcwszFilePath: wide_path.as_ptr(),
                hFile: 0 as HANDLE,
                pgKnownSubject: ptr::null_mut(),
            };

            let mut data = WINTRUST_DATA {
                cbStruct: std::mem::size_of::<WINTRUST_DATA>() as u32,
                pPolicyCallbackData: ptr::null_mut(),
                pSIPClientData: ptr::null_mut(),
                dwUIChoice: WTD_UI_NONE,
                fdwRevocationChecks: WTD_REVOKE_WHOLECHAIN,
                dwUnionChoice: WTD_CHOICE_FILE,
                Anonymous: WINTRUST_DATA_0 {
                    pFile: &mut file_info,
                },
                dwStateAction: WTD_STATEACTION_VERIFY,
                hWVTStateData: 0 as HANDLE,
                pwszURLReference: ptr::null_mut(),
                dwProvFlags: 0,
                dwUIContext: 0,
                pSignatureSettings: ptr::null_mut(),
            };

            let mut action = WINTRUST_ACTION_GENERIC_VERIFY_V2;
            let status = unsafe {
                WinVerifyTrust(
                    -1isize as HANDLE,
                    &mut action,
                    (&mut data as *mut WINTRUST_DATA).cast(),
                )
            };

            let identity_result = if status == 0 {
                extract_verified_identity(data.hWVTStateData)
            } else {
                Err(format!(
                    "WinVerifyTrust failed for {} with status 0x{:08x}",
                    path.display(),
                    status as u32
                ))
            };

            data.dwStateAction = WTD_STATEACTION_CLOSE;
            unsafe {
                let _ = WinVerifyTrust(
                    -1isize as HANDLE,
                    &mut action,
                    (&mut data as *mut WINTRUST_DATA).cast(),
                );
            }

            identity_result
        }

        pub(in super::super) fn verify_windows_update(bytes: Vec<u8>) -> Result<Vec<u8>, String> {
            let exe = std::env::current_exe()
                .map_err(|e| format!("Failed to locate running executable: {e}"))?;
            let expected = match verify_authenticode_identity(&exe) {
                Ok(identity) => identity,
                Err(err) if cfg!(debug_assertions) => {
                    log::warn!(
                        "[updater] debug build lacks Authenticode signature ({err}); skipping Windows WinVerifyTrust check"
                    );
                    return Ok(bytes);
                }
                Err(err) => {
                    return Err(format!(
                        "Cannot verify update signature: running executable failed Authenticode verification ({err})"
                    ));
                }
            };

            let temp_dir = tempfile::Builder::new()
                .prefix("nteract-update-verify-")
                .tempdir()
                .map_err(|e| format!("Failed to create Windows verification temp dir: {e}"))?;
            let (installer_path, installer_bytes) =
                extract_windows_installer(bytes, temp_dir.path())?;
            let update_identity = verify_authenticode_identity(&installer_path)?;
            if update_identity != expected {
                return Err(format!(
                    "Downloaded Windows update signer ({}) or root CA does not match running app signer ({})",
                    update_identity.subject, expected.subject
                ));
            }
            log::info!(
                "[updater] verified Windows Authenticode signature for signer {}",
                expected.subject
            );
            Ok(installer_bytes)
        }
    }

    #[cfg(target_os = "windows")]
    pub(super) use win32::verify_windows_update;
}

#[cfg(test)]
mod tests {
    use super::macos::{
        build_designated_requirement, extract_macos_app_bundle, parse_codesign_identity,
        MacOsSigningIdentity,
    };
    use super::validate_relative_archive_path;
    use super::windows::extract_windows_installer;
    use flate2::{write::GzEncoder, Compression};
    use std::io::{Cursor, Write};
    use std::path::Path;

    fn build_tar_gz(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
        {
            let mut builder = tar::Builder::new(&mut encoder);
            for (path, data) in entries {
                let mut header = tar::Header::new_gnu();
                header.set_size(data.len() as u64);
                header.set_mode(0o755);
                header.set_cksum();
                builder.append_data(&mut header, path, *data).unwrap();
            }
            builder.finish().unwrap();
        }
        encoder.finish().unwrap()
    }

    fn build_zip(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let mut cursor = Cursor::new(Vec::new());
        {
            let mut writer = zip::ZipWriter::new(&mut cursor);
            let options = zip::write::SimpleFileOptions::default();
            for (name, data) in entries {
                writer.start_file(*name, options).unwrap();
                writer.write_all(data).unwrap();
            }
            writer.finish().unwrap();
        }
        cursor.into_inner()
    }

    #[test]
    fn parses_valid_macos_codesign_identity_and_requires_developer_id_oids() {
        let sample = "\
Executable=/Applications/nteract.app/Contents/MacOS/nteract
Identifier=io.nteract.desktop
Format=app bundle with Mach-O universal (x86_64 arm64)
TeamIdentifier=ABC1234567
";
        let id = parse_codesign_identity(sample).unwrap();
        assert_eq!(
            id,
            MacOsSigningIdentity {
                bundle_id: "io.nteract.desktop".to_string(),
                team_id: "ABC1234567".to_string(),
            }
        );
        let req = build_designated_requirement(&id);
        assert!(req.contains("1.2.840.113635.100.6.2.6"), "{req}");
        assert!(req.contains("1.2.840.113635.100.6.1.13"), "{req}");
        assert!(req.contains("identifier \"io.nteract.desktop\""), "{req}");
        assert!(
            req.contains("certificate leaf[subject.OU] = \"ABC1234567\""),
            "{req}"
        );

        // Verify macOS csreq compiles the requirement including a digit-leading Team ID.
        #[cfg(target_os = "macos")]
        {
            let digit_req = build_designated_requirement(&MacOsSigningIdentity {
                bundle_id: "io.nteract.desktop".to_string(),
                team_id: "2ABC123456".to_string(),
            });
            let out = std::process::Command::new("/usr/bin/csreq")
                .args(["-r", &format!("={digit_req}"), "-t"])
                .output()
                .expect("run /usr/bin/csreq");
            assert!(
                out.status.success(),
                "csreq rejected requirement `{digit_req}`: {}",
                String::from_utf8_lossy(&out.stderr)
            );
        }
    }

    #[test]
    fn rejects_unsigned_or_malformed_macos_codesign_identity() {
        for bad in [
            "Identifier=io.nteract.desktop\nTeamIdentifier=not set\n",
            "Identifier=io.nteract.desktop\nTeamIdentifier=short\n",
            "Identifier=io.nteract.desktop\nTeamIdentifier=ABC123456!\n",
            "Identifier=io.nteract.\"inject\nTeamIdentifier=ABC1234567\n",
            "TeamIdentifier=ABC1234567\n",
            "Identifier=io.nteract.desktop\n",
        ] {
            assert!(
                parse_codesign_identity(bad).is_err(),
                "expected err for {bad:?}"
            );
        }
    }

    #[test]
    fn rejects_unsafe_archive_paths() {
        for bad in ["../evil", "/etc/passwd", "nteract.app/../../escape", ""] {
            assert!(
                validate_relative_archive_path(Path::new(bad)).is_err(),
                "bad={bad}"
            );
        }
        assert!(
            validate_relative_archive_path(Path::new("nteract.app/Contents/Info.plist")).is_ok()
        );
    }

    #[test]
    fn extracts_single_app_bundle_and_rejects_extra_duplicate_or_missing_bundles() {
        let good = build_tar_gz(&[("nteract.app/Contents/Info.plist", b"<plist/>")]);
        let tmp = tempfile::tempdir().unwrap();
        let app_path = extract_macos_app_bundle(&good, tmp.path()).unwrap();
        assert_eq!(app_path, tmp.path().join("nteract.app"));
        assert!(app_path.join("Contents/Info.plist").is_file());

        let dup = build_tar_gz(&[
            ("nteract.app/Contents/Info.plist", b"a"),
            ("nteract.app/Contents/Info.plist", b"b"),
        ]);
        let tmp_dup = tempfile::tempdir().unwrap();
        assert!(extract_macos_app_bundle(&dup, tmp_dup.path()).is_err());

        let two_apps = build_tar_gz(&[
            ("nteract.app/Contents/Info.plist", b"a"),
            ("other.app/Contents/Info.plist", b"b"),
        ]);
        let tmp2 = tempfile::tempdir().unwrap();
        assert!(extract_macos_app_bundle(&two_apps, tmp2.path()).is_err());

        let non_app = build_tar_gz(&[("readme.txt", b"nope")]);
        let tmp3 = tempfile::tempdir().unwrap();
        assert!(extract_macos_app_bundle(&non_app, tmp3.path()).is_err());
    }

    #[test]
    fn rejects_symlink_escape_symlink_chain_write_through_and_hard_links() {
        // 1. Symlink at top level of bundle escaping above `.app` root
        let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
        {
            let mut builder = tar::Builder::new(&mut encoder);
            let mut header = tar::Header::new_gnu();
            header.set_entry_type(tar::EntryType::Symlink);
            header.set_size(0);
            header.set_mode(0o777);
            builder
                .append_link(&mut header, "nteract.app/escape", "..")
                .unwrap();
            builder.finish().unwrap();
        }
        let tmp = tempfile::tempdir().unwrap();
        let err = extract_macos_app_bundle(&encoder.finish().unwrap(), tmp.path()).unwrap_err();
        assert!(err.contains("symlink escapes bundle root"), "{err}");

        // 2. Write-through-symlink chain (even when symlink itself stays inside bundle)
        let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
        {
            let mut builder = tar::Builder::new(&mut encoder);
            let mut l1 = tar::Header::new_gnu();
            l1.set_entry_type(tar::EntryType::Symlink);
            l1.set_size(0);
            l1.set_mode(0o777);
            builder
                .append_link(&mut l1, "nteract.app/Contents/a", ".")
                .unwrap();

            let mut f = tar::Header::new_gnu();
            f.set_size(4);
            f.set_mode(0o644);
            f.set_cksum();
            builder
                .append_data(&mut f, "nteract.app/Contents/a/pwn", &b"evil"[..])
                .unwrap();
            builder.finish().unwrap();
        }
        let tmp2 = tempfile::tempdir().unwrap();
        let err2 = extract_macos_app_bundle(&encoder.finish().unwrap(), tmp2.path()).unwrap_err();
        assert!(err2.contains("writes through symlink ancestor"), "{err2}");

        // 3. Hard link rejected explicitly before unpacking
        let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
        {
            let mut builder = tar::Builder::new(&mut encoder);
            let mut f = tar::Header::new_gnu();
            f.set_size(2);
            f.set_mode(0o644);
            f.set_cksum();
            builder
                .append_data(&mut f, "nteract.app/Contents/real", &b"ok"[..])
                .unwrap();
            let mut h = tar::Header::new_gnu();
            h.set_entry_type(tar::EntryType::Link);
            h.set_size(0);
            h.set_mode(0o644);
            builder
                .append_link(
                    &mut h,
                    "nteract.app/Contents/hl",
                    "nteract.app/Contents/real",
                )
                .unwrap();
            builder.finish().unwrap();
        }
        let tmp3 = tempfile::tempdir().unwrap();
        let err3 = extract_macos_app_bundle(&encoder.finish().unwrap(), tmp3.path()).unwrap_err();
        assert!(err3.contains("disallowed hard link"), "{err3}");
    }

    #[test]
    fn windows_installer_extraction_enforces_single_top_level_binary_and_magic() {
        let pe = b"MZ\x90\x00dummy-pe";
        let msi = b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1dummy-msi";

        let tmp = tempfile::tempdir().unwrap();
        let (path, out) = extract_windows_installer(pe.to_vec(), tmp.path()).unwrap();
        assert_eq!(path, tmp.path().join("installer.exe"));
        assert_eq!(out, pe);

        let (msi_path, msi_out) = extract_windows_installer(msi.to_vec(), tmp.path()).unwrap();
        assert_eq!(msi_path, tmp.path().join("installer.msi"));
        assert_eq!(msi_out, msi);

        // Valid single-entry zip
        let good_zip = build_zip(&[("nteract_2.11.0_x64-setup.exe", pe)]);
        let (zip_path, zip_out) = extract_windows_installer(good_zip, tmp.path()).unwrap();
        assert_eq!(zip_path, tmp.path().join("installer.exe"));
        assert_eq!(zip_out, pe);

        // Reject multi-entry zip, nested entry, trailing dot/space, bad magic, non-installer
        for (bad_zip, expected_err) in [
            (
                build_zip(&[("a.exe", pe), ("b.exe", pe)]),
                "exactly one installer entry",
            ),
            (
                build_zip(&[("aaa.exe.", pe), ("real.exe", pe)]),
                "exactly one installer entry",
            ),
            (build_zip(&[("aaa.exe.", pe)]), "trailing dot or space"),
            (build_zip(&[("aaa.exe ", pe)]), "trailing dot or space"),
            (build_zip(&[("sub/setup.exe", pe)]), "top-level file"),
            (build_zip(&[("setup.exe", b"not-pe")]), "magic bytes"),
            (build_zip(&[("readme.txt", b"hello")]), "not a .exe or .msi"),
        ] {
            let err = extract_windows_installer(bad_zip, tmp.path()).unwrap_err();
            assert!(
                err.contains(expected_err),
                "expected `{expected_err}` in `{err}`"
            );
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_codesign_rejects_unsigned_extracted_app_bundle() {
        let dummy = build_tar_gz(&[(
            "nteract.app/Contents/MacOS/nteract",
            b"#!/bin/sh\necho hi\n",
        )]);
        let tmp = tempfile::tempdir().unwrap();
        let app_path = extract_macos_app_bundle(&dummy, tmp.path()).unwrap();
        let expected = MacOsSigningIdentity {
            bundle_id: "io.nteract.desktop".to_string(),
            team_id: "ABC1234567".to_string(),
        };
        let err = super::macos::verify_macos_app_signature(&app_path, &expected).unwrap_err();
        assert!(
            err.contains("failed Apple Developer ID code-signature verification"),
            "{err}"
        );
    }
}
