//! Typed notebook metadata structs for Automerge sync.
//!
//! These types represent the notebook-level metadata that is synced between
//! the daemon and all connected notebook windows via the Automerge document.
//!
//! `NotebookDoc::set_metadata_snapshot` writes each top-level key of a
//! `NotebookMetadataSnapshot` as a native Automerge value under `metadata`.
//! Saving serializes the snapshot read back from the document as the
//! `.ipynb` metadata object, so every key the file should keep must survive
//! the snapshot: unknown top-level keys ride in `extras`, and unknown or
//! untyped `runt` keys ride in `RuntMetadata::extra`.

use serde::{Deserialize, Serialize};

// ── Runt namespace ───────────────────────────────────────────────────

/// Typed representation of the `metadata.runt` namespace in a notebook.
///
/// Contains environment configuration (uv, conda, deno), schema versioning,
/// a per-notebook environment ID, and trust signatures.
///
/// Deserializing a JSON object keeps every top-level `runt` key. A known
/// field whose value does not have the typed shape (from a newer schema, or
/// hand-edited) stays raw in `extra` and is written back unchanged. Only the
/// typed fields drive environments and trust, so a raw field is inert.
/// A missing `schema_version` reads as `"1"`; a non-string one stays raw in
/// `extra` and is written back in place of the typed default. On serialize,
/// a set typed section wins over a raw `extra` entry of the same name, so
/// code that assigns `uv`, `conda`, and the rest replaces the raw value.
/// Section structs have no catch-all, so unknown keys inside `uv`, `conda`,
/// `pixi` or `deno` are not kept.
#[derive(Debug, Clone, PartialEq)]
pub struct RuntMetadata {
    /// Schema version for migration support. Currently "1".
    pub schema_version: String,

    /// Unique environment ID for this notebook (UUID).
    /// Used for per-notebook environment isolation when no dependencies are declared.
    pub env_id: Option<String>,

    /// UV (pip-compatible) inline dependency configuration.
    pub uv: Option<UvInlineMetadata>,

    /// Conda inline dependency configuration.
    pub conda: Option<CondaInlineMetadata>,

    /// Pixi inline dependency configuration.
    pub pixi: Option<PixiInlineMetadata>,

    /// Deno runtime configuration.
    pub deno: Option<DenoMetadata>,

    /// Catch-all for unknown/third-party runt keys.
    /// Preserves fields we don't model (e.g. from newer schema versions or extensions)
    /// through deserialization → serialization round-trips.
    ///
    /// Legacy `trust_signature` / `trust_timestamp` keys (from the removed
    /// HMAC trust system) are stripped on deserialize so they don't get
    /// re-serialized back onto disk.
    pub extra: std::collections::BTreeMap<String, serde_json::Value>,
}

impl Serialize for RuntMetadata {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        use serde::ser::SerializeMap;

        let mut map = serializer.serialize_map(None)?;
        let mut typed = Vec::new();
        if !self.extra.contains_key("schema_version") {
            map.serialize_entry("schema_version", &self.schema_version)?;
            typed.push("schema_version");
        }
        if let Some(env_id) = &self.env_id {
            map.serialize_entry("env_id", env_id)?;
            typed.push("env_id");
        }
        if let Some(uv) = &self.uv {
            map.serialize_entry("uv", uv)?;
            typed.push("uv");
        }
        if let Some(conda) = &self.conda {
            map.serialize_entry("conda", conda)?;
            typed.push("conda");
        }
        if let Some(pixi) = &self.pixi {
            map.serialize_entry("pixi", pixi)?;
            typed.push("pixi");
        }
        if let Some(deno) = &self.deno {
            map.serialize_entry("deno", deno)?;
            typed.push("deno");
        }
        for (key, value) in &self.extra {
            if !typed.contains(&key.as_str()) {
                map.serialize_entry(key, value)?;
            }
        }
        map.end()
    }
}

impl<'de> Deserialize<'de> for RuntMetadata {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let mut fields = serde_json::Map::<String, serde_json::Value>::deserialize(deserializer)?;
        fields.remove("trust_signature");
        fields.remove("trust_timestamp");

        Ok(RuntMetadata {
            schema_version: take_typed(&mut fields, "schema_version")
                .unwrap_or_else(|| "1".to_string()),
            env_id: take_typed(&mut fields, "env_id"),
            uv: take_typed(&mut fields, "uv"),
            conda: take_typed(&mut fields, "conda"),
            pixi: take_typed(&mut fields, "pixi"),
            deno: take_typed(&mut fields, "deno"),
            extra: fields.into_iter().collect(),
        })
    }
}

/// Remove `key` from `fields` and return it typed when its value has the
/// shape of `T`. `null` reads as absent. A value of any other shape stays in
/// `fields`.
fn take_typed<T: serde::de::DeserializeOwned>(
    fields: &mut serde_json::Map<String, serde_json::Value>,
    key: &str,
) -> Option<T> {
    let typed = Option::<T>::deserialize(fields.get(key)?).ok()?;
    fields.remove(key);
    typed
}

/// UV inline dependency metadata (`metadata.runt.uv`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct UvInlineMetadata {
    /// PEP 508 dependency specifiers (e.g. `["pandas>=2.0", "numpy"]`).
    #[serde(default)]
    pub dependencies: Vec<String>,

    /// Python version constraint (e.g. `">=3.10"`).
    #[serde(
        rename = "requires-python",
        skip_serializing_if = "Option::is_none",
        default
    )]
    pub requires_python: Option<String>,

    /// UV prerelease strategy. When unset, UV uses its default (`if-necessary-or-explicit`).
    /// Possible values: "disallow", "allow", "if-necessary", "explicit", "if-necessary-or-explicit"
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub prerelease: Option<String>,
}

/// Conda inline dependency metadata (`metadata.runt.conda`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct CondaInlineMetadata {
    /// Conda package names (e.g. `["numpy", "scipy"]`).
    #[serde(default)]
    pub dependencies: Vec<String>,

    /// Conda channels to search (e.g. `["conda-forge"]`).
    #[serde(default)]
    pub channels: Vec<String>,

    /// Explicit Python version for the conda environment.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub python: Option<String>,
}

/// Pixi inline dependency metadata (`metadata.runt.pixi`).
///
/// Supports both conda and PyPI dependencies, matching pixi's unified model.
/// Note: `pixi exec -w` currently only supports conda matchspecs; pypi deps
/// are stored for future use and for display in the dependency panel.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PixiInlineMetadata {
    /// Conda package matchspecs (e.g. `["numpy", "scipy>=1.0"]`).
    #[serde(default)]
    pub dependencies: Vec<String>,

    /// PyPI dependency specifiers (e.g. `["requests>=2.0"]`).
    #[serde(default)]
    pub pypi_dependencies: Vec<String>,

    /// Conda channels to search (e.g. `["conda-forge"]`).
    #[serde(default)]
    pub channels: Vec<String>,

    /// Explicit Python version constraint.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub python: Option<String>,
}

/// Deno runtime configuration (`metadata.runt.deno`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct DenoMetadata {
    /// Deno permission flags (e.g. `["--allow-read", "--allow-write"]`).
    #[serde(default)]
    pub permissions: Vec<String>,

    /// Path to import_map.json (relative to notebook or absolute).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub import_map: Option<String>,

    /// Path to deno.json config file (relative to notebook or absolute).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub config: Option<String>,

    /// When true (default), npm: imports auto-install packages.
    /// When false, uses packages from the project's node_modules.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub flexible_npm_imports: Option<bool>,
}

// ── Notebook-level metadata snapshot ─────────────────────────────────

/// Snapshot of notebook-level metadata for Automerge sync.
///
/// Three named fields (`kernelspec`, `language_info`, `runt`) plus a
/// catch-all `extras` bag for unknown/third-party top-level keys
/// (`jupytext`, `colab`, `vscode`, etc.). The flatten attribute means
/// unknown keys at deserialize land in `extras` automatically; on
/// serialize they emit at top level alongside the typed keys.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct NotebookMetadataSnapshot {
    /// Jupyter kernel specification (runtime type detection).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kernelspec: Option<KernelspecSnapshot>,

    /// Language information (set by the kernel after startup).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub language_info: Option<LanguageInfoSnapshot>,

    /// Runt-specific metadata (dependencies, trust, environment config).
    ///
    /// Defaulted on deserialize so a notebook without `metadata.runt`
    /// (i.e. every vanilla Jupyter notebook) deserializes cleanly.
    /// Skipped on serialize when empty so we don't stamp a synthetic
    /// `runt: { schema_version: "1" }` blob on every save of an
    /// unrelated notebook.
    #[serde(default, skip_serializing_if = "RuntMetadata::is_empty")]
    pub runt: RuntMetadata,

    /// Catch-all for unknown/third-party top-level metadata keys.
    /// See `RuntMetadata::extra` for the analogous pattern one level
    /// deeper.
    #[serde(default, flatten)]
    pub extras: std::collections::BTreeMap<String, serde_json::Value>,
}

/// Kernelspec snapshot for Automerge sync.
///
/// Mirrors standard Jupyter `kernelspec` fields plus an `extras` bag
/// so sub-keys we don't model (`env`, `interrupt_mode`, `metadata`)
/// still round-trip.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct KernelspecSnapshot {
    /// Kernel name (e.g. `"python3"`, `"deno"`).
    pub name: String,
    /// Human-readable display name (e.g. `"Python 3"`, `"Deno"`).
    pub display_name: String,
    /// Programming language (e.g. `"python"`, `"typescript"`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,

    /// Catch-all for unknown kernelspec sub-fields.
    #[serde(default, flatten)]
    pub extras: std::collections::BTreeMap<String, serde_json::Value>,
}

/// Language info snapshot for Automerge sync.
///
/// Jupyter kernels populate many fields here after startup
/// (`codemirror_mode`, `mimetype`, `file_extension`, `nbconvert_exporter`,
/// `pygments_lexer`). Extras bag preserves them.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct LanguageInfoSnapshot {
    /// Language name (e.g. `"python"`, `"typescript"`).
    pub name: String,
    /// Language version (e.g. `"3.11.5"`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,

    /// Catch-all for unknown language_info sub-fields.
    #[serde(default, flatten)]
    pub extras: std::collections::BTreeMap<String, serde_json::Value>,
}

// ── Conversions to/from serde_json::Value ────────────────────────────

impl NotebookMetadataSnapshot {
    /// Build a snapshot from raw notebook metadata JSON (from an `.ipynb`).
    ///
    /// `kernelspec`, `language_info`, and `runt` are parsed one at a time,
    /// the same way `NotebookDoc::get_metadata_snapshot` reads them, so a
    /// `kernelspec` or `language_info` that cannot be typed, or a `runt` that
    /// is not an object, drops only its own key. Every other key lands in
    /// `extras`, and `runt` keeps fields it cannot type in
    /// `RuntMetadata::extra`.
    ///
    /// After parsing, runs one legacy fallback: if `runt.uv` or
    /// `runt.conda` is absent but a top-level `uv` or `conda` exists (old
    /// pre-`runt.*` notebooks), fold them into `runt` and remove from
    /// extras. A raw, unreadable nested section is not absent: retain
    /// it and its legacy sibling rather than silently repairing it.
    pub fn from_metadata_value(metadata: &serde_json::Value) -> Self {
        let Some(fields) = metadata.as_object() else {
            return Self::default();
        };
        let mut snapshot = NotebookMetadataSnapshot {
            kernelspec: fields
                .get("kernelspec")
                .and_then(|value| KernelspecSnapshot::deserialize(value).ok()),
            language_info: fields
                .get("language_info")
                .and_then(|value| LanguageInfoSnapshot::deserialize(value).ok()),
            runt: fields
                .get("runt")
                .and_then(|value| RuntMetadata::deserialize(value).ok())
                .unwrap_or_default(),
            extras: fields
                .iter()
                .filter(|(key, _)| !matches!(key.as_str(), "kernelspec" | "language_info" | "runt"))
                .map(|(key, value)| (key.clone(), value.clone()))
                .collect(),
        };

        // Legacy fallback: older notebooks stored uv/conda at the top
        // level (not inside runt). Fold them into runt.* only if absent.
        // In particular, a raw nested section wins over a typed legacy
        // sibling; promoting the sibling would discard the raw value,
        // and would make inert metadata active for dependency approval.
        if !snapshot.runt.extra.contains_key("uv") {
            let legacy_uv = snapshot.extras.remove("uv");
            if snapshot.runt.uv.is_none() {
                if let Some(raw_uv) = legacy_uv {
                    snapshot.runt.uv = serde_json::from_value(raw_uv).ok();
                }
            }
        }
        if !snapshot.runt.extra.contains_key("conda") {
            let legacy_conda = snapshot.extras.remove("conda");
            if snapshot.runt.conda.is_none() {
                if let Some(raw_conda) = legacy_conda {
                    snapshot.runt.conda = serde_json::from_value(raw_conda).ok();
                }
            }
        }

        snapshot
    }

    /// Return a stable fingerprint of dependency metadata covered by notebook
    /// trust approval.
    pub fn dependency_fingerprint(&self) -> String {
        let mut signable = serde_json::Map::new();
        if let Some(uv) = &self.runt.uv {
            if let Ok(value) = serde_json::to_value(uv) {
                signable.insert("uv".to_string(), value);
            }
        }
        if let Some(conda) = &self.runt.conda {
            if let Ok(value) = serde_json::to_value(conda) {
                signable.insert("conda".to_string(), value);
            }
        }
        if let Some(pixi) = &self.runt.pixi {
            if let Ok(value) = serde_json::to_value(pixi) {
                signable.insert("pixi".to_string(), value);
            }
        }
        serde_json::to_string(&serde_json::Value::Object(signable)).unwrap_or_default()
    }

    /// Merge this snapshot into a mutable JSON object representing the full
    /// notebook metadata. Replaces `kernelspec`, `language_info`, and `runt`
    /// while preserving all other keys.
    pub fn merge_into_metadata_value(
        &self,
        metadata: &mut serde_json::Value,
    ) -> Result<(), serde_json::Error> {
        let obj = match metadata.as_object_mut() {
            Some(o) => o,
            None => return Ok(()),
        };

        // Replace kernelspec
        match &self.kernelspec {
            Some(ks) => {
                let v = serde_json::to_value(ks)?;
                obj.insert("kernelspec".to_string(), v);
            }
            None => {
                obj.remove("kernelspec");
            }
        }

        // Merge language_info (preserve fields we don't track, like codemirror_mode)
        match &self.language_info {
            Some(li) => {
                let v = serde_json::to_value(li)?;
                if let Some(existing) = obj.get_mut("language_info") {
                    // Deep-merge: update tracked fields, keep the rest
                    if let Some(existing_obj) = existing.as_object_mut() {
                        if let Some(new_obj) = v.as_object() {
                            for (k, val) in new_obj {
                                existing_obj.insert(k.clone(), val.clone());
                            }
                        }
                    }
                } else {
                    obj.insert("language_info".to_string(), v);
                }
            }
            None => {
                obj.remove("language_info");
            }
        }

        // Deep-merge runt namespace to preserve unknown forward-compatible fields.
        // Legacy `trust_signature` / `trust_timestamp` keys (from the removed
        // HMAC trust system) are dropped here so they get cleared from disk on
        // the next save. `RuntMetadata`'s `Deserialize` impl strips them on read.
        let mut new_runt = serde_json::to_value(&self.runt)?;
        if let Some(existing_runt) = obj.get("runt") {
            if let (Some(existing_obj), Some(new_obj)) =
                (existing_runt.as_object(), new_runt.as_object_mut())
            {
                for (k, v) in existing_obj {
                    if k == "trust_signature" || k == "trust_timestamp" {
                        continue;
                    }
                    if !new_obj.contains_key(k) {
                        new_obj.insert(k.clone(), v.clone());
                    }
                }
            }
        }
        obj.insert("runt".to_string(), new_runt);

        Ok(())
    }

    // ── Runtime detection ────────────────────────────────────────────

    /// Detect the notebook runtime from kernelspec + language_info metadata.
    ///
    /// Returns `"python"`, `"deno"`, or `None` for unknown runtimes.
    ///
    /// Priority chain:
    /// 1. `kernelspec.name` (substring match for "deno" or "python")
    /// 2. `kernelspec.language` (exact match: "typescript"/"javascript" → deno)
    /// 3. `language_info.name` (exact match, including "deno")
    /// 4. `runt.deno` presence (legacy notebooks without kernelspec)
    pub fn detect_runtime(&self) -> Option<String> {
        // Check kernelspec.name first (most reliable)
        if let Some(ref ks) = self.kernelspec {
            let name = ks.name.to_lowercase();
            if name.contains("deno") {
                return Some("deno".to_string());
            }
            if name.contains("python") {
                return Some("python".to_string());
            }
            // Check kernelspec.language
            if let Some(ref lang) = ks.language {
                let lang_lower = lang.to_lowercase();
                if lang_lower == "typescript" || lang_lower == "javascript" {
                    return Some("deno".to_string());
                }
                if lang_lower == "python" {
                    return Some("python".to_string());
                }
            }
        }

        // Fall back to language_info.name
        if let Some(ref li) = self.language_info {
            let name = li.name.to_lowercase();
            if name == "deno" || name == "typescript" || name == "javascript" {
                return Some("deno".to_string());
            }
            if name == "python" {
                return Some("python".to_string());
            }
        }

        // Fall back to runt.deno presence (legacy notebooks without kernelspec)
        if self.runt.deno.is_some() {
            return Some("deno".to_string());
        }

        // Fall back to runt.uv or runt.conda presence — these are implicitly Python
        if self.runt.uv.is_some() || self.runt.conda.is_some() {
            return Some("python".to_string());
        }

        None
    }

    // ── UV dependency operations ─────────────────────────────────────

    /// Add a UV dependency, deduplicating by package name (case-insensitive).
    /// Initializes the UV section if absent, preserving existing fields.
    pub fn add_uv_dependency(&mut self, pkg: &str) {
        let uv = self.runt.uv.get_or_insert_with(|| UvInlineMetadata {
            dependencies: Vec::new(),
            requires_python: None,
            prerelease: None,
        });
        let name = extract_package_name(pkg);
        uv.dependencies.retain(|d| extract_package_name(d) != name);
        uv.dependencies.push(pkg.to_string());
    }

    /// Remove a UV dependency by package name (case-insensitive).
    /// Returns true if a dependency was removed.
    pub fn remove_uv_dependency(&mut self, pkg: &str) -> bool {
        let Some(ref mut uv) = self.runt.uv else {
            return false;
        };
        let name = extract_package_name(pkg);
        let before = uv.dependencies.len();
        uv.dependencies.retain(|d| extract_package_name(d) != name);
        uv.dependencies.len() < before
    }

    /// Clear the UV section entirely (deps + requires-python).
    pub fn clear_uv_section(&mut self) {
        self.runt.uv = None;
        self.runt.extra.remove("uv");
        // An unreadable nested section may have retained a legacy sibling.
        // Explicit clear must not revive that sibling on reopening the file.
        self.extras.remove("uv");
    }

    /// Set UV requires-python constraint, preserving deps.
    /// Creates the UV section if it doesn't exist yet.
    pub fn set_uv_requires_python(&mut self, requires_python: Option<String>) {
        let uv = self.runt.uv.get_or_insert_with(|| UvInlineMetadata {
            dependencies: Vec::new(),
            requires_python: None,
            prerelease: None,
        });
        uv.requires_python = requires_python;
    }

    /// Set UV prerelease strategy, preserving deps and requires-python.
    /// Creates the UV section if it doesn't exist yet.
    /// Pass "allow", "disallow", "if-necessary", "explicit", or "if-necessary-or-explicit".
    pub fn set_uv_prerelease(&mut self, prerelease: Option<String>) {
        let uv = self.runt.uv.get_or_insert_with(|| UvInlineMetadata {
            dependencies: Vec::new(),
            requires_python: None,
            prerelease: None,
        });
        uv.prerelease = prerelease;
    }

    /// Get UV dependencies, or empty slice if no UV section.
    pub fn uv_dependencies(&self) -> &[String] {
        self.runt
            .uv
            .as_ref()
            .map(|uv| uv.dependencies.as_slice())
            .unwrap_or(&[])
    }

    // ── Conda dependency operations ──────────────────────────────────

    /// Add a Conda dependency, deduplicating by package name (case-insensitive).
    /// Initializes the Conda section with `["conda-forge"]` channels if absent.
    pub fn add_conda_dependency(&mut self, pkg: &str) {
        let conda = self.runt.conda.get_or_insert_with(|| CondaInlineMetadata {
            dependencies: Vec::new(),
            channels: vec!["conda-forge".to_string()],
            python: None,
        });
        let name = extract_package_name(pkg);
        conda
            .dependencies
            .retain(|d| extract_package_name(d) != name);
        conda.dependencies.push(pkg.to_string());
    }

    /// Remove a Conda dependency by package name (case-insensitive).
    /// Returns true if a dependency was removed.
    pub fn remove_conda_dependency(&mut self, pkg: &str) -> bool {
        let Some(ref mut conda) = self.runt.conda else {
            return false;
        };
        let name = extract_package_name(pkg);
        let before = conda.dependencies.len();
        conda
            .dependencies
            .retain(|d| extract_package_name(d) != name);
        conda.dependencies.len() < before
    }

    /// Clear the Conda section entirely.
    pub fn clear_conda_section(&mut self) {
        self.runt.conda = None;
        self.runt.extra.remove("conda");
        self.extras.remove("conda");
    }

    /// Set Conda channels, preserving deps and python.
    /// Creates the Conda section if it doesn't exist yet.
    pub fn set_conda_channels(&mut self, channels: Vec<String>) {
        let conda = self.runt.conda.get_or_insert_with(|| CondaInlineMetadata {
            dependencies: Vec::new(),
            channels: Vec::new(),
            python: None,
        });
        conda.channels = channels;
    }

    /// Set Conda python version, preserving deps and channels.
    /// Creates the Conda section if it doesn't exist yet.
    pub fn set_conda_python(&mut self, python: Option<String>) {
        let conda = self.runt.conda.get_or_insert_with(|| CondaInlineMetadata {
            dependencies: Vec::new(),
            channels: vec!["conda-forge".to_string()],
            python: None,
        });
        conda.python = python;
    }

    /// Get Conda dependencies, or empty slice if no Conda section.
    pub fn conda_dependencies(&self) -> &[String] {
        self.runt
            .conda
            .as_ref()
            .map(|c| c.dependencies.as_slice())
            .unwrap_or(&[])
    }

    // ── Pixi dependency operations ──────────────────────────────────

    pub fn pixi_section_or_default(&mut self) -> &mut PixiInlineMetadata {
        self.runt.pixi.get_or_insert_with(|| PixiInlineMetadata {
            dependencies: Vec::new(),
            pypi_dependencies: Vec::new(),
            channels: vec!["conda-forge".to_string()],
            python: None,
        })
    }

    /// Add a Pixi conda dependency (matchspec). Deduplicates by package name.
    pub fn add_pixi_dependency(&mut self, pkg: &str) {
        let pixi = self.pixi_section_or_default();
        let name = extract_package_name(pkg);
        pixi.dependencies
            .retain(|d| extract_package_name(d) != name);
        pixi.dependencies.push(pkg.to_string());
    }

    /// Remove a Pixi conda dependency by package name.
    pub fn remove_pixi_dependency(&mut self, pkg: &str) -> bool {
        let Some(ref mut pixi) = self.runt.pixi else {
            return false;
        };
        let name = extract_package_name(pkg);
        let before = pixi.dependencies.len();
        pixi.dependencies
            .retain(|d| extract_package_name(d) != name);
        pixi.dependencies.len() < before
    }

    /// Clear the Pixi section entirely.
    pub fn clear_pixi_section(&mut self) {
        self.runt.pixi = None;
        self.runt.extra.remove("pixi");
    }

    /// Set Pixi channels, preserving deps.
    pub fn set_pixi_channels(&mut self, channels: Vec<String>) {
        self.pixi_section_or_default().channels = channels;
    }

    /// Set Pixi python version.
    pub fn set_pixi_python(&mut self, python: Option<String>) {
        self.pixi_section_or_default().python = python;
    }

    /// Get Pixi conda dependencies, or empty slice if no Pixi section.
    pub fn pixi_dependencies(&self) -> &[String] {
        self.runt
            .pixi
            .as_ref()
            .map(|p| p.dependencies.as_slice())
            .unwrap_or(&[])
    }
}

impl RuntMetadata {
    /// Create a default RuntMetadata with UV configuration.
    pub fn new_uv(env_id: String) -> Self {
        RuntMetadata {
            schema_version: "1".to_string(),
            env_id: Some(env_id),
            uv: Some(UvInlineMetadata {
                dependencies: Vec::new(),
                requires_python: None,
                prerelease: None,
            }),
            conda: None,
            pixi: None,
            deno: None,
            extra: std::collections::BTreeMap::new(),
        }
    }

    /// Create a default RuntMetadata with Conda configuration.
    pub fn new_conda(env_id: String) -> Self {
        RuntMetadata {
            schema_version: "1".to_string(),
            env_id: Some(env_id),
            uv: None,
            conda: Some(CondaInlineMetadata {
                dependencies: Vec::new(),
                channels: vec!["conda-forge".to_string()],
                python: None,
            }),
            pixi: None,
            deno: None,
            extra: std::collections::BTreeMap::new(),
        }
    }

    /// Create a default RuntMetadata with Pixi configuration.
    pub fn new_pixi(env_id: String) -> Self {
        RuntMetadata {
            schema_version: "1".to_string(),
            env_id: Some(env_id),
            uv: None,
            conda: None,
            pixi: Some(PixiInlineMetadata {
                dependencies: Vec::new(),
                pypi_dependencies: Vec::new(),
                channels: vec!["conda-forge".to_string()],
                python: None,
            }),
            deno: None,
            extra: std::collections::BTreeMap::new(),
        }
    }

    /// Create a default RuntMetadata for Deno runtime.
    pub fn new_deno(env_id: String) -> Self {
        RuntMetadata {
            schema_version: "1".to_string(),
            env_id: Some(env_id),
            uv: None,
            conda: None,
            pixi: None,
            deno: Some(DenoMetadata {
                permissions: Vec::new(),
                import_map: None,
                config: None,
                flexible_npm_imports: None,
            }),
            extra: std::collections::BTreeMap::new(),
        }
    }
}

// ── Default implementations ──────────────────────────────────────────

impl Default for RuntMetadata {
    fn default() -> Self {
        RuntMetadata {
            schema_version: "1".to_string(),
            env_id: None,
            uv: None,
            conda: None,
            pixi: None,
            deno: None,
            extra: std::collections::BTreeMap::new(),
        }
    }
}

impl RuntMetadata {
    /// Returns true when this metadata carries no daemon-relevant state.
    /// Used by `skip_serializing_if` so vanilla Jupyter notebooks don't
    /// get a synthetic `runt: { schema_version: "1" }` stamped on first
    /// save, which would churn git-tracked notebooks.
    pub fn is_empty(&self) -> bool {
        self.env_id.is_none()
            && self.uv.is_none()
            && self.conda.is_none()
            && self.pixi.is_none()
            && self.deno.is_none()
            && self.extra.is_empty()
            && self.schema_version == "1"
    }
}

// ── Package name extraction ──────────────────────────────────────────

/// Extract the base package name from a PEP 508 or conda dependency specifier.
///
/// Returns the lowercased package name, stripped of version constraints, extras,
/// environment markers, and whitespace.
///
/// # Examples
///
/// ```
/// use notebook_doc::metadata::extract_package_name;
/// assert_eq!(extract_package_name("pandas>=2.0"), "pandas");
/// assert_eq!(extract_package_name("requests[security]"), "requests");
/// assert_eq!(extract_package_name("NumPy"), "numpy");
/// assert_eq!(extract_package_name("conda-forge::numpy>=1.24"), "numpy");
/// ```
pub fn extract_package_name(spec: &str) -> String {
    let spec = spec.trim();
    // Strip conda channel qualifier (e.g. "conda-forge::numpy" -> "numpy")
    let spec = spec.rsplit_once("::").map_or(spec, |(_, name)| name);
    spec.split(&['>', '<', '=', '!', '~', '[', ';', '@', ' '][..])
        .next()
        .unwrap_or(spec)
        .to_lowercase()
}

/// Validate that a string is a plausible package specifier (PEP 508 or conda matchspec).
///
/// Uses [`extract_package_name`] to extract the base name, then checks that it is
/// non-empty and contains only valid characters (alphanumeric, hyphens, underscores, dots).
/// This does **not** fully validate PEP 508 — that is uv/conda's job at install time.
/// The purpose is to catch obvious garbage like mangled JSON fragments (`["pandas"`,
/// `"numpy"]`) early, before they silently corrupt settings.
///
/// # Examples
///
/// ```
/// use notebook_doc::metadata::validate_package_specifier;
/// assert!(validate_package_specifier("pandas>=2.0").is_ok());
/// assert!(validate_package_specifier("requests[security]").is_ok());
/// assert!(validate_package_specifier("[\"pandas\"").is_err());
/// assert!(validate_package_specifier("").is_err());
/// ```
pub fn validate_package_specifier(spec: &str) -> Result<(), String> {
    let name = extract_package_name(spec);
    if name.is_empty() {
        return Err("package specifier cannot be empty".into());
    }
    if !name
        .chars()
        .all(|c| c.is_alphanumeric() || c == '-' || c == '_' || c == '.')
    {
        return Err(format!(
            "invalid package name '{name}' (extracted from '{spec}'). \
             Package names may only contain letters, digits, hyphens, underscores, and dots"
        ));
    }
    validate_version_operators(spec, &name)?;
    Ok(())
}

/// Reject obviously invalid version operators in a specifier.
///
/// PEP 508 operators: `==`, `!=`, `<=`, `>=`, `<`, `>`, `~=`, `===`.
/// Conda MatchSpec operators: same minus `===`.
///
/// This catches mangled specifiers like `pandas>>>999` or `numpy=!2.0`
/// that would be silently recorded in the CRDT and only fail (confusingly)
/// at install time. Not a full PEP 508 parser — just enough to reject
/// operator sequences that no package manager would accept.
///
/// # Examples
///
/// ```
/// use notebook_doc::metadata::validate_version_operators;
/// assert!(validate_version_operators("pandas>=2.0", "pandas").is_ok());
/// assert!(validate_version_operators("numpy==1.24", "numpy").is_ok());
/// assert!(validate_version_operators("scipy~=1.11", "scipy").is_ok());
/// assert!(validate_version_operators("foo===1.0", "foo").is_ok());
/// assert!(validate_version_operators("pandas>>>999", "pandas").is_err());
/// assert!(validate_version_operators("numpy=!2.0", "numpy").is_err());
/// assert!(validate_version_operators("pandas", "pandas").is_ok());
/// assert!(validate_version_operators("requests[security]>=2.0", "requests").is_ok());
/// ```
pub fn validate_version_operators(spec: &str, name: &str) -> Result<(), String> {
    // Strip leading name (case-insensitive match since extract_package_name lowercases).
    let spec_trimmed = spec.trim();
    let after_name = if let Some(rest) = spec_trimmed.get(..name.len()).and_then(|prefix| {
        if prefix.eq_ignore_ascii_case(name) {
            spec_trimmed.get(name.len()..)
        } else {
            None
        }
    }) {
        rest
    } else {
        // Name doesn't match at start — might have channel prefix.
        // Skip to first version operator character.
        let first_op = spec_trimmed.find(&['>', '<', '=', '!', '~'][..]);
        match first_op {
            Some(i) => &spec_trimmed[i..],
            None => return Ok(()), // no version constraint
        }
    };

    // Skip past extras brackets `[...]` and whitespace.
    let after_extras = if let Some(bracket_start) = after_name.find('[') {
        let bracket_end = after_name[bracket_start..].find(']');
        match bracket_end {
            Some(end) => after_name[bracket_start + end + 1..].trim_start(),
            None => after_name, // unmatched bracket, caught elsewhere
        }
    } else {
        after_name.trim_start()
    };

    if after_extras.is_empty() {
        return Ok(()); // bare package name, no version constraint
    }

    // Check that version clauses use valid operators. Comma-separated
    // clauses are checked individually (e.g., ">=1.0,<2.0").
    for clause in after_extras.split(',') {
        let clause = clause.trim();
        if clause.is_empty() {
            continue;
        }
        // Allow environment markers (;python_version>="3.8") — stop
        // validating once we hit a semicolon.
        if clause.starts_with(';') {
            break;
        }
        // Allow URL specifiers (@ https://...).
        if clause.starts_with('@') {
            break;
        }
        // Allow bare version (no operator) — conda supports `numpy 1.24.*`.
        if clause
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_digit() || c == '*')
        {
            continue;
        }
        // Non-operator start — could be env markers, path extras, etc.
        if !clause
            .chars()
            .next()
            .is_some_and(|c| matches!(c, '>' | '<' | '=' | '!' | '~'))
        {
            continue;
        }

        // Extract the operator prefix: consume all leading operator chars,
        // then verify the prefix is a recognized operator.
        let op_len = clause
            .chars()
            .take_while(|c| matches!(c, '>' | '<' | '=' | '!' | '~'))
            .count();
        let op = &clause[..op_len];
        match op {
            "===" | "~=" | "==" | "!=" | ">=" | "<=" | ">" | "<"
            // Conda accepts single `=` as a glob operator (`python=3.12`
            // means `python==3.12.*`). Not valid PEP 508, but UV would
            // reject it at install time — our job is catching garbage
            // operators, not full spec validation.
            | "=" => {
                // Valid operator — ok.
            }
            _ => {
                return Err(format!(
                    "invalid version specifier in '{spec}': '{op}' is not a \
                     recognized operator (>=, <=, ==, !=, ~=, ===, >, <)"
                ));
            }
        }
    }

    Ok(())
}

/// Strict specifier check for conda/pixi envs.
///
/// Same base rules as [`validate_package_specifier`] with a targeted
/// rejection of PEP 508 extras syntax (`pkg[extra]` / `pkg[a,b]`).
/// Conda MatchSpec grammar DOES accept brackets — but only for
/// `key=value` attribute pairs (e.g. `foo[version=1.0.*]`,
/// `python[channel=conda-forge]`). PEP 508 extras are `[name]` or
/// `[name,name,...]` with no `=`; rattler SIGKILLs the kernel with
/// `invalid bracket` when one lands in a conda/pixi dep list.
///
/// We tell the two apart by the presence of `=` inside the first
/// bracket group: with `=` it's a MatchSpec attribute (allow); without
/// `=` it's PEP 508 extras (reject). See #2119 and the follow-up.
///
/// # Examples
///
/// ```
/// use notebook_doc::metadata::validate_conda_package_specifier;
/// assert!(validate_conda_package_specifier("pandas>=2.0").is_ok());
/// assert!(validate_conda_package_specifier("conda-forge::numpy").is_ok());
/// // Conda MatchSpec attribute brackets — valid.
/// assert!(validate_conda_package_specifier("foo[version=1.0.*]").is_ok());
/// assert!(validate_conda_package_specifier("python[channel=conda-forge]").is_ok());
/// // PEP 508 extras — rejected (would crash rattler).
/// assert!(validate_conda_package_specifier("dx[polars]").is_err());
/// assert!(validate_conda_package_specifier("requests[security]").is_err());
/// ```
pub fn validate_conda_package_specifier(spec: &str) -> Result<(), String> {
    // Scan every `[…]` group, not just the first. A stray second group
    // (`python[channel=conda-forge][gpu]`) or an unmatched `[`
    // (`requests[security`) would otherwise slip through and surface
    // downstream as a confusing rattler error.
    let mut cursor = spec;
    while let Some(open) = cursor.find('[') {
        let after_open = &cursor[open + 1..];
        let Some(close_rel) = after_open.find(']') else {
            return Err(format!(
                "'{spec}' has an unmatched `[` — conda MatchSpec brackets must be \
                 closed `[key=value]` pairs."
            ));
        };
        let inside = &after_open[..close_rel];
        if !inside.contains('=') {
            return Err(format!(
                "'{spec}' uses PEP 508 extras syntax (`[{inside}]`), which conda \
                 and pixi don't accept. Conda MatchSpec brackets must be \
                 `key=value` pairs (e.g. `[version=1.0.*]`). Add the extra as a \
                 separate dependency, or switch to a uv-managed environment."
            ));
        }
        cursor = &after_open[close_rel + 1..];
    }
    // Defer to the shared name-extraction + character-set check so
    // mangled inputs like `"\"numpy\""` still get rejected. The call
    // splits on `[` before checking, so MatchSpec attribute brackets
    // already passed above don't trip this.
    validate_package_specifier(spec)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_runt_metadata_uv_roundtrip() {
        let meta = RuntMetadata::new_uv("test-env-id".to_string());
        let json = serde_json::to_string(&meta).unwrap();
        let parsed: RuntMetadata = serde_json::from_str(&json).unwrap();
        assert_eq!(meta, parsed);
        assert_eq!(parsed.uv.as_ref().unwrap().dependencies.len(), 0);
    }

    #[test]
    fn test_runt_metadata_conda_roundtrip() {
        let meta = RuntMetadata::new_conda("test-env-id".to_string());
        let json = serde_json::to_string(&meta).unwrap();
        let parsed: RuntMetadata = serde_json::from_str(&json).unwrap();
        assert_eq!(meta, parsed);
        assert_eq!(parsed.conda.as_ref().unwrap().channels, vec!["conda-forge"]);
    }

    #[test]
    fn test_runt_metadata_deno_roundtrip() {
        let meta = RuntMetadata::new_deno("test-env-id".to_string());
        let json = serde_json::to_string(&meta).unwrap();
        let parsed: RuntMetadata = serde_json::from_str(&json).unwrap();
        assert_eq!(meta, parsed);
        assert!(parsed.deno.is_some());
    }

    #[test]
    fn test_snapshot_roundtrip() {
        let snapshot = NotebookMetadataSnapshot {
            kernelspec: Some(KernelspecSnapshot {
                name: "python3".to_string(),
                display_name: "Python 3".to_string(),
                language: Some("python".to_string()),
                extras: std::collections::BTreeMap::new(),
            }),
            language_info: Some(LanguageInfoSnapshot {
                name: "python".to_string(),
                version: Some("3.11.5".to_string()),
                extras: std::collections::BTreeMap::new(),
            }),
            runt: RuntMetadata {
                schema_version: "1".to_string(),
                env_id: Some("abc-123".to_string()),
                uv: Some(UvInlineMetadata {
                    dependencies: vec!["pandas>=2.0".to_string(), "numpy".to_string()],
                    requires_python: Some(">=3.10".to_string()),
                    prerelease: None,
                }),
                conda: None,
                pixi: None,
                deno: None,
                extra: std::collections::BTreeMap::new(),
            },
            extras: std::collections::BTreeMap::new(),
        };

        let json = serde_json::to_string(&snapshot).unwrap();
        let parsed: NotebookMetadataSnapshot = serde_json::from_str(&json).unwrap();
        assert_eq!(snapshot, parsed);
    }

    #[test]
    fn test_snapshot_from_metadata_value() {
        let metadata = serde_json::json!({
            "kernelspec": {
                "name": "python3",
                "display_name": "Python 3",
                "language": "python"
            },
            "runt": {
                "schema_version": "1",
                "env_id": "abc-123",
                "uv": {
                    "dependencies": ["pandas"],
                    "requires-python": ">=3.10"
                }
            },
            "jupyter": {
                "some_custom_field": true
            }
        });

        let snapshot = NotebookMetadataSnapshot::from_metadata_value(&metadata);
        assert_eq!(snapshot.kernelspec.as_ref().unwrap().name, "python3");
        assert_eq!(snapshot.runt.schema_version, "1");
        assert_eq!(
            snapshot.runt.uv.as_ref().unwrap().dependencies,
            vec!["pandas"]
        );
    }

    #[test]
    fn test_snapshot_from_legacy_metadata() {
        // Legacy format: uv at top level instead of inside runt
        let metadata = serde_json::json!({
            "kernelspec": {
                "name": "python3",
                "display_name": "Python 3"
            },
            "uv": {
                "dependencies": ["requests"],
                "requires-python": ">=3.9"
            }
        });

        let snapshot = NotebookMetadataSnapshot::from_metadata_value(&metadata);
        assert_eq!(
            snapshot.runt.uv.as_ref().unwrap().dependencies,
            vec!["requests"]
        );
        assert_eq!(snapshot.runt.schema_version, "1");
    }

    #[test]
    fn test_merge_into_preserves_unknown_keys() {
        let mut metadata = serde_json::json!({
            "kernelspec": {
                "name": "old_kernel",
                "display_name": "Old"
            },
            "jupyter": {
                "some_custom_field": true
            },
            "custom_extension": "preserved"
        });

        let snapshot = NotebookMetadataSnapshot {
            kernelspec: Some(KernelspecSnapshot {
                name: "python3".to_string(),
                display_name: "Python 3".to_string(),
                language: Some("python".to_string()),
                extras: std::collections::BTreeMap::new(),
            }),
            language_info: None,
            runt: RuntMetadata::new_uv("env-1".to_string()),
            extras: std::collections::BTreeMap::new(),
        };

        snapshot.merge_into_metadata_value(&mut metadata).unwrap();

        // Kernelspec was replaced
        assert_eq!(metadata["kernelspec"]["name"], "python3");
        // language_info was removed (snapshot has None)
        assert!(metadata.get("language_info").is_none());
        // Unknown keys preserved
        assert_eq!(metadata["jupyter"]["some_custom_field"], true);
        assert_eq!(metadata["custom_extension"], "preserved");
        // Runt was added
        assert_eq!(metadata["runt"]["schema_version"], "1");
    }

    #[test]
    fn test_skip_serializing_none_fields() {
        let meta = RuntMetadata {
            schema_version: "1".to_string(),
            env_id: None,
            uv: None,
            conda: None,
            pixi: None,
            deno: None,
            extra: std::collections::BTreeMap::new(),
        };
        let json = serde_json::to_value(&meta).unwrap();
        // None fields should not appear in JSON
        assert!(!json.as_object().unwrap().contains_key("env_id"));
        assert!(!json.as_object().unwrap().contains_key("uv"));
        assert!(!json.as_object().unwrap().contains_key("conda"));
        assert!(!json.as_object().unwrap().contains_key("deno"));
        // schema_version should always be present
        assert!(json.as_object().unwrap().contains_key("schema_version"));
    }

    // ── extract_package_name ─────────────────────────────────────

    #[test]
    fn test_extract_package_name_simple() {
        assert_eq!(extract_package_name("pandas"), "pandas");
        assert_eq!(extract_package_name("numpy"), "numpy");
    }

    #[test]
    fn test_extract_package_name_version_specifiers() {
        assert_eq!(extract_package_name("pandas>=2.0"), "pandas");
        assert_eq!(extract_package_name("numpy==1.24.0"), "numpy");
        assert_eq!(extract_package_name("scipy<2"), "scipy");
        assert_eq!(extract_package_name("flask!=1.0"), "flask");
        assert_eq!(extract_package_name("django~=4.2"), "django");
    }

    #[test]
    fn test_extract_package_name_extras() {
        assert_eq!(extract_package_name("requests[security]"), "requests");
        assert_eq!(extract_package_name("pandas[sql,performance]"), "pandas");
    }

    #[test]
    fn test_extract_package_name_env_markers() {
        assert_eq!(
            extract_package_name("pywin32 ; sys_platform == 'win32'"),
            "pywin32"
        );
        assert_eq!(
            extract_package_name("numpy>=1.24;python_version>=\"3.8\""),
            "numpy"
        );
    }

    #[test]
    fn test_extract_package_name_at_url() {
        assert_eq!(
            extract_package_name("mypackage@https://example.com/pkg.tar.gz"),
            "mypackage"
        );
    }

    #[test]
    fn test_extract_package_name_case_insensitive() {
        assert_eq!(extract_package_name("NumPy"), "numpy");
        assert_eq!(extract_package_name("Pandas>=2.0"), "pandas");
        assert_eq!(extract_package_name("Flask"), "flask");
    }

    #[test]
    fn test_extract_package_name_empty() {
        assert_eq!(extract_package_name(""), "");
    }

    #[test]
    fn test_extract_package_name_whitespace() {
        assert_eq!(extract_package_name("  pandas  >=2.0"), "pandas");
    }

    #[test]
    fn test_extract_package_name_conda_channel_qualifier() {
        assert_eq!(extract_package_name("conda-forge::numpy"), "numpy");
        assert_eq!(extract_package_name("conda-forge::numpy>=1.24"), "numpy");
        assert_eq!(extract_package_name("defaults::scipy"), "scipy");
    }

    // ── validate_package_specifier ─────────────────────────────

    #[test]
    fn test_validate_package_specifier_valid() {
        assert!(validate_package_specifier("pandas").is_ok());
        assert!(validate_package_specifier("pandas>=2.0").is_ok());
        assert!(validate_package_specifier("numpy==1.24.0").is_ok());
        assert!(validate_package_specifier("requests[security]").is_ok());
        assert!(validate_package_specifier("django~=4.2").is_ok());
        assert!(validate_package_specifier("pywin32 ; sys_platform == 'win32'").is_ok());
        assert!(validate_package_specifier("mypackage@https://example.com/pkg.tar.gz").is_ok());
        assert!(validate_package_specifier("my-package").is_ok());
        assert!(validate_package_specifier("my_package").is_ok());
        assert!(validate_package_specifier("zope.interface").is_ok());
        // Conda channel-qualified matchspecs
        assert!(validate_package_specifier("conda-forge::numpy").is_ok());
        assert!(validate_package_specifier("conda-forge::numpy>=1.24").is_ok());
        assert!(validate_package_specifier("defaults::scipy").is_ok());
    }

    #[test]
    fn test_validate_package_specifier_empty() {
        assert!(validate_package_specifier("").is_err());
        assert!(validate_package_specifier("   ").is_err());
    }

    #[test]
    fn test_validate_package_specifier_mangled_json() {
        // These are the artifacts produced by the old comma-split bug
        assert!(validate_package_specifier("[\"pandas\"").is_err());
        assert!(validate_package_specifier("\"numpy\"").is_err());
        assert!(validate_package_specifier("\"seaborn\"]").is_err());
    }

    #[test]
    fn test_validate_package_specifier_bad_version_operators() {
        // Triple > is not a valid operator
        assert!(validate_package_specifier("pandas>>>999").is_err());
        // =! is not valid (should be !=)
        assert!(validate_package_specifier("numpy=!2.0").is_err());
        // >>= is not valid
        assert!(validate_package_specifier("scipy>>=1.0").is_err());
        // <<<< is not valid
        assert!(validate_package_specifier("foo<<<<1.0").is_err());
        // Valid operators should still pass
        assert!(validate_package_specifier("pandas>=2.0,<3.0").is_ok());
        assert!(validate_package_specifier("numpy~=1.24").is_ok());
        assert!(validate_package_specifier("foo===1.0.0").is_ok());
        // Conda-style single = should pass (for interop)
        assert!(validate_package_specifier("python=3.12").is_ok());
    }

    // ── validate_conda_package_specifier ───────────────────────

    #[test]
    fn test_validate_conda_specifier_accepts_plain_and_versioned() {
        assert!(validate_conda_package_specifier("pandas").is_ok());
        assert!(validate_conda_package_specifier("pandas>=2.0").is_ok());
        assert!(validate_conda_package_specifier("numpy==1.24.0").is_ok());
        assert!(validate_conda_package_specifier("python=3.12").is_ok());
        assert!(validate_conda_package_specifier("conda-forge::numpy").is_ok());
        assert!(validate_conda_package_specifier("conda-forge::numpy>=1.24").is_ok());
    }

    #[test]
    fn test_validate_conda_specifier_accepts_matchspec_attribute_brackets() {
        // Conda MatchSpec attribute brackets — these are valid rattler
        // syntax and must pass through unharmed.
        assert!(validate_conda_package_specifier("foo[version=1.0.*]").is_ok());
        assert!(validate_conda_package_specifier("python[channel=conda-forge]").is_ok());
        assert!(validate_conda_package_specifier("numpy[build=py311_*]").is_ok());
        assert!(validate_conda_package_specifier("numpy >1.8,<2[channel=conda-forge]").is_ok());
    }

    #[test]
    fn test_validate_conda_specifier_rejects_pep508_extras() {
        // The exact case from #2119 — must reject rather than silently
        // letting rattler SIGKILL the kernel.
        let err = validate_conda_package_specifier("dx[polars]").unwrap_err();
        assert!(err.contains("extras"), "got: {err}");
        assert!(validate_conda_package_specifier("requests[security]").is_err());
        assert!(validate_conda_package_specifier("pkg[a,b]>=1.0").is_err());
    }

    #[test]
    fn test_validate_conda_specifier_rejects_unmatched_brackets() {
        // Codex v1 review on #2126 flagged this: an unmatched `[` used
        // to slip through the first-group check. Loop over all groups
        // and reject unclosed ones.
        let err = validate_conda_package_specifier("requests[security").unwrap_err();
        assert!(err.contains("unmatched"), "got: {err}");
        assert!(validate_conda_package_specifier("foo[version=1.0.*").is_err());
    }

    #[test]
    fn test_validate_conda_specifier_rejects_second_bracket_group_as_extras() {
        // MatchSpec attribute + trailing PEP 508 extras must also be
        // caught; the first bracket group with `=` isn't a license to
        // smuggle `[gpu]` past the validator.
        let err = validate_conda_package_specifier("python[channel=conda-forge][gpu]").unwrap_err();
        assert!(err.contains("extras"), "got: {err}");
        assert!(validate_conda_package_specifier("foo[version=1.0][a,b]").is_err());
    }

    #[test]
    fn test_validate_conda_specifier_rejects_empty_and_mangled() {
        assert!(validate_conda_package_specifier("").is_err());
        assert!(validate_conda_package_specifier("   ").is_err());
        assert!(validate_conda_package_specifier("\"numpy\"").is_err());
    }

    // ── detect_runtime ───────────────────────────────────────────

    fn snapshot_with_kernelspec(name: &str, language: Option<&str>) -> NotebookMetadataSnapshot {
        NotebookMetadataSnapshot {
            kernelspec: Some(KernelspecSnapshot {
                name: name.to_string(),
                display_name: name.to_string(),
                language: language.map(String::from),
                extras: std::collections::BTreeMap::new(),
            }),
            language_info: None,
            runt: RuntMetadata::default(),
            extras: std::collections::BTreeMap::new(),
        }
    }

    fn snapshot_with_language_info(name: &str) -> NotebookMetadataSnapshot {
        NotebookMetadataSnapshot {
            kernelspec: None,
            language_info: Some(LanguageInfoSnapshot {
                name: name.to_string(),
                version: None,
                extras: std::collections::BTreeMap::new(),
            }),
            runt: RuntMetadata::default(),
            extras: std::collections::BTreeMap::new(),
        }
    }

    #[test]
    fn test_detect_runtime_kernelspec_python() {
        let s = snapshot_with_kernelspec("python3", Some("python"));
        assert_eq!(s.detect_runtime(), Some("python".to_string()));
    }

    #[test]
    fn test_detect_runtime_kernelspec_deno() {
        let s = snapshot_with_kernelspec("deno", None);
        assert_eq!(s.detect_runtime(), Some("deno".to_string()));
    }

    #[test]
    fn test_detect_runtime_kernelspec_name_substring_match() {
        // "ir-python" contains "python"
        let s = snapshot_with_kernelspec("ir-python-kernel", None);
        assert_eq!(s.detect_runtime(), Some("python".to_string()));

        let s = snapshot_with_kernelspec("my-deno-kernel", None);
        assert_eq!(s.detect_runtime(), Some("deno".to_string()));
    }

    #[test]
    fn test_detect_runtime_kernelspec_language_typescript() {
        let s = snapshot_with_kernelspec("custom-kernel", Some("typescript"));
        assert_eq!(s.detect_runtime(), Some("deno".to_string()));
    }

    #[test]
    fn test_detect_runtime_kernelspec_language_javascript() {
        let s = snapshot_with_kernelspec("custom-kernel", Some("javascript"));
        assert_eq!(s.detect_runtime(), Some("deno".to_string()));
    }

    #[test]
    fn test_detect_runtime_kernelspec_language_python() {
        let s = snapshot_with_kernelspec("custom-kernel", Some("python"));
        assert_eq!(s.detect_runtime(), Some("python".to_string()));
    }

    #[test]
    fn test_detect_runtime_language_info_python() {
        let s = snapshot_with_language_info("python");
        assert_eq!(s.detect_runtime(), Some("python".to_string()));
    }

    #[test]
    fn test_detect_runtime_language_info_deno() {
        let s = snapshot_with_language_info("deno");
        assert_eq!(s.detect_runtime(), Some("deno".to_string()));
    }

    #[test]
    fn test_detect_runtime_language_info_typescript() {
        let s = snapshot_with_language_info("typescript");
        assert_eq!(s.detect_runtime(), Some("deno".to_string()));
    }

    #[test]
    fn test_detect_runtime_language_info_javascript() {
        let s = snapshot_with_language_info("javascript");
        assert_eq!(s.detect_runtime(), Some("deno".to_string()));
    }

    #[test]
    fn test_detect_runtime_runt_deno_fallback() {
        let mut s = NotebookMetadataSnapshot::default();
        s.runt.deno = Some(DenoMetadata {
            permissions: Vec::new(),
            import_map: None,
            config: None,
            flexible_npm_imports: None,
        });
        assert_eq!(s.detect_runtime(), Some("deno".to_string()));
    }

    #[test]
    fn test_detect_runtime_runt_uv_fallback() {
        let s = NotebookMetadataSnapshot {
            runt: RuntMetadata {
                uv: Some(UvInlineMetadata {
                    dependencies: vec!["requests".to_string()],
                    requires_python: None,
                    prerelease: None,
                }),
                ..RuntMetadata::default()
            },
            ..Default::default()
        };
        assert_eq!(s.detect_runtime(), Some("python".to_string()));
    }

    #[test]
    fn test_detect_runtime_runt_conda_fallback() {
        let s = NotebookMetadataSnapshot {
            runt: RuntMetadata {
                conda: Some(CondaInlineMetadata {
                    dependencies: vec!["numpy".to_string()],
                    channels: vec!["conda-forge".to_string()],
                    python: None,
                }),
                ..RuntMetadata::default()
            },
            ..Default::default()
        };
        assert_eq!(s.detect_runtime(), Some("python".to_string()));
    }

    #[test]
    fn test_detect_runtime_kernelspec_takes_priority_over_runt_uv() {
        // kernelspec should still win even if runt.uv is present
        let s = NotebookMetadataSnapshot {
            kernelspec: Some(KernelspecSnapshot {
                name: "deno".to_string(),
                display_name: "Deno".to_string(),
                language: Some("typescript".to_string()),
                extras: std::collections::BTreeMap::new(),
            }),
            runt: RuntMetadata {
                uv: Some(UvInlineMetadata {
                    dependencies: vec!["requests".to_string()],
                    requires_python: None,
                    prerelease: None,
                }),
                ..RuntMetadata::default()
            },
            ..Default::default()
        };
        assert_eq!(s.detect_runtime(), Some("deno".to_string()));
    }

    #[test]
    fn test_detect_runtime_none_for_empty_metadata() {
        let s = NotebookMetadataSnapshot::default();
        assert_eq!(s.detect_runtime(), None);
    }

    #[test]
    fn test_detect_runtime_kernelspec_takes_priority_over_language_info() {
        // kernelspec says python, language_info says typescript
        let s = NotebookMetadataSnapshot {
            kernelspec: Some(KernelspecSnapshot {
                name: "python3".to_string(),
                display_name: "Python 3".to_string(),
                language: None,
                extras: std::collections::BTreeMap::new(),
            }),
            language_info: Some(LanguageInfoSnapshot {
                name: "typescript".to_string(),
                version: None,
                extras: std::collections::BTreeMap::new(),
            }),
            runt: RuntMetadata::default(),
            extras: std::collections::BTreeMap::new(),
        };
        assert_eq!(s.detect_runtime(), Some("python".to_string()));
    }

    #[test]
    fn test_detect_runtime_case_insensitive() {
        let s = snapshot_with_kernelspec("Python3", Some("Python"));
        assert_eq!(s.detect_runtime(), Some("python".to_string()));

        let s = snapshot_with_kernelspec("DENO", None);
        assert_eq!(s.detect_runtime(), Some("deno".to_string()));
    }

    #[test]
    fn test_detect_runtime_unknown_kernelspec() {
        let s = snapshot_with_kernelspec("julia-1.10", Some("julia"));
        assert_eq!(s.detect_runtime(), None);
    }

    // ── UV dependency CRUD ───────────────────────────────────────

    #[test]
    fn test_add_uv_dependency_initializes_section() {
        let mut s = NotebookMetadataSnapshot::default();
        assert!(s.runt.uv.is_none());

        s.add_uv_dependency("pandas");
        assert_eq!(s.uv_dependencies(), &["pandas"]);
    }

    #[test]
    fn test_add_uv_dependency_deduplicates_by_name() {
        let mut s = NotebookMetadataSnapshot::default();
        s.add_uv_dependency("pandas>=1.0");
        s.add_uv_dependency("pandas>=2.0");
        assert_eq!(s.uv_dependencies(), &["pandas>=2.0"]);
    }

    #[test]
    fn test_add_uv_dependency_dedup_case_insensitive() {
        let mut s = NotebookMetadataSnapshot::default();
        s.add_uv_dependency("NumPy");
        s.add_uv_dependency("numpy>=1.24");
        assert_eq!(s.uv_dependencies(), &["numpy>=1.24"]);
    }

    #[test]
    fn test_add_uv_dependency_preserves_requires_python() {
        let mut s = NotebookMetadataSnapshot::default();
        s.runt.uv = Some(UvInlineMetadata {
            dependencies: vec!["numpy".to_string()],
            requires_python: Some(">=3.10".to_string()),
            prerelease: None,
        });

        s.add_uv_dependency("pandas");
        assert_eq!(
            s.runt.uv.as_ref().unwrap().requires_python,
            Some(">=3.10".to_string())
        );
        assert_eq!(s.uv_dependencies(), &["numpy", "pandas"]);
    }

    #[test]
    fn test_add_uv_dependency_multiple_packages() {
        let mut s = NotebookMetadataSnapshot::default();
        s.add_uv_dependency("pandas");
        s.add_uv_dependency("numpy");
        s.add_uv_dependency("scipy");
        assert_eq!(s.uv_dependencies(), &["pandas", "numpy", "scipy"]);
    }

    #[test]
    fn test_remove_uv_dependency_by_name() {
        let mut s = NotebookMetadataSnapshot::default();
        s.add_uv_dependency("pandas>=2.0");
        s.add_uv_dependency("numpy");

        assert!(s.remove_uv_dependency("pandas"));
        assert_eq!(s.uv_dependencies(), &["numpy"]);
    }

    #[test]
    fn test_remove_uv_dependency_case_insensitive() {
        let mut s = NotebookMetadataSnapshot::default();
        s.add_uv_dependency("pandas");
        assert!(s.remove_uv_dependency("Pandas"));
        assert!(s.uv_dependencies().is_empty());
    }

    #[test]
    fn test_remove_uv_dependency_version_agnostic() {
        let mut s = NotebookMetadataSnapshot::default();
        s.add_uv_dependency("pandas>=2.0");
        // Removing by bare name removes the versioned specifier
        assert!(s.remove_uv_dependency("pandas"));
        assert!(s.uv_dependencies().is_empty());
    }

    #[test]
    fn test_remove_uv_dependency_not_found() {
        let mut s = NotebookMetadataSnapshot::default();
        s.add_uv_dependency("pandas");
        assert!(!s.remove_uv_dependency("numpy"));
        assert_eq!(s.uv_dependencies(), &["pandas"]);
    }

    #[test]
    fn test_remove_uv_dependency_no_section() {
        let mut s = NotebookMetadataSnapshot::default();
        assert!(!s.remove_uv_dependency("pandas"));
    }

    #[test]
    fn test_clear_uv_section() {
        let mut s = NotebookMetadataSnapshot::default();
        s.add_uv_dependency("pandas");
        s.set_uv_requires_python(Some(">=3.10".to_string()));

        s.clear_uv_section();
        assert!(s.runt.uv.is_none());
        assert!(s.uv_dependencies().is_empty());
    }

    #[test]
    fn test_set_uv_requires_python() {
        let mut s = NotebookMetadataSnapshot::default();
        s.add_uv_dependency("pandas");

        s.set_uv_requires_python(Some(">=3.11".to_string()));
        assert_eq!(
            s.runt.uv.as_ref().unwrap().requires_python,
            Some(">=3.11".to_string())
        );

        s.set_uv_requires_python(None);
        assert_eq!(s.runt.uv.as_ref().unwrap().requires_python, None);
        // Deps still intact
        assert_eq!(s.uv_dependencies(), &["pandas"]);
    }

    #[test]
    fn test_set_uv_requires_python_creates_section() {
        let mut s = NotebookMetadataSnapshot::default();
        assert!(s.runt.uv.is_none());

        s.set_uv_requires_python(Some(">=3.10".to_string()));
        // UV section is created with empty deps
        assert!(s.runt.uv.is_some());
        assert_eq!(
            s.runt.uv.as_ref().unwrap().requires_python,
            Some(">=3.10".to_string())
        );
        assert!(s.uv_dependencies().is_empty());
    }

    #[test]
    fn test_uv_dependencies_empty_when_no_section() {
        let s = NotebookMetadataSnapshot::default();
        assert!(s.uv_dependencies().is_empty());
    }

    // ── Conda dependency CRUD ────────────────────────────────────

    #[test]
    fn test_add_conda_dependency_initializes_section() {
        let mut s = NotebookMetadataSnapshot::default();
        assert!(s.runt.conda.is_none());

        s.add_conda_dependency("numpy");
        assert_eq!(s.conda_dependencies(), &["numpy"]);
        assert_eq!(s.runt.conda.as_ref().unwrap().channels, vec!["conda-forge"]);
    }

    #[test]
    fn test_add_conda_dependency_deduplicates_by_name() {
        let mut s = NotebookMetadataSnapshot::default();
        s.add_conda_dependency("scipy=1.10");
        s.add_conda_dependency("scipy=1.11");
        assert_eq!(s.conda_dependencies(), &["scipy=1.11"]);
    }

    #[test]
    fn test_add_conda_dependency_preserves_channels_and_python() {
        let mut s = NotebookMetadataSnapshot::default();
        s.runt.conda = Some(CondaInlineMetadata {
            dependencies: vec!["numpy".to_string()],
            channels: vec!["conda-forge".to_string(), "bioconda".to_string()],
            python: Some("3.11".to_string()),
        });

        s.add_conda_dependency("scipy");
        let conda = s.runt.conda.as_ref().unwrap();
        assert_eq!(conda.channels, vec!["conda-forge", "bioconda"]);
        assert_eq!(conda.python, Some("3.11".to_string()));
        assert_eq!(s.conda_dependencies(), &["numpy", "scipy"]);
    }

    #[test]
    fn test_remove_conda_dependency_by_name() {
        let mut s = NotebookMetadataSnapshot::default();
        s.add_conda_dependency("numpy");
        s.add_conda_dependency("scipy");

        assert!(s.remove_conda_dependency("numpy"));
        assert_eq!(s.conda_dependencies(), &["scipy"]);
    }

    #[test]
    fn test_remove_conda_dependency_not_found() {
        let mut s = NotebookMetadataSnapshot::default();
        s.add_conda_dependency("numpy");
        assert!(!s.remove_conda_dependency("pandas"));
    }

    #[test]
    fn test_remove_conda_dependency_no_section() {
        let mut s = NotebookMetadataSnapshot::default();
        assert!(!s.remove_conda_dependency("numpy"));
    }

    #[test]
    fn test_clear_conda_section() {
        let mut s = NotebookMetadataSnapshot::default();
        s.add_conda_dependency("numpy");
        s.set_conda_channels(vec!["bioconda".to_string()]);
        s.set_conda_python(Some("3.11".to_string()));

        s.clear_conda_section();
        assert!(s.runt.conda.is_none());
        assert!(s.conda_dependencies().is_empty());
    }

    #[test]
    fn test_set_conda_channels() {
        let mut s = NotebookMetadataSnapshot::default();
        s.add_conda_dependency("numpy");

        s.set_conda_channels(vec!["conda-forge".to_string(), "bioconda".to_string()]);
        assert_eq!(
            s.runt.conda.as_ref().unwrap().channels,
            vec!["conda-forge", "bioconda"]
        );
        // Deps still intact
        assert_eq!(s.conda_dependencies(), &["numpy"]);
    }

    #[test]
    fn test_set_conda_channels_creates_section() {
        let mut s = NotebookMetadataSnapshot::default();
        s.set_conda_channels(vec!["bioconda".to_string()]);
        assert!(s.runt.conda.is_some());
        assert_eq!(s.runt.conda.as_ref().unwrap().channels, vec!["bioconda"]);
    }

    #[test]
    fn test_set_conda_python() {
        let mut s = NotebookMetadataSnapshot::default();
        s.add_conda_dependency("numpy");

        s.set_conda_python(Some("3.12".to_string()));
        assert_eq!(
            s.runt.conda.as_ref().unwrap().python,
            Some("3.12".to_string())
        );

        s.set_conda_python(None);
        assert_eq!(s.runt.conda.as_ref().unwrap().python, None);
        // Deps still intact
        assert_eq!(s.conda_dependencies(), &["numpy"]);
    }

    #[test]
    fn test_conda_dependencies_empty_when_no_section() {
        let s = NotebookMetadataSnapshot::default();
        assert!(s.conda_dependencies().is_empty());
    }

    // ── Default impls ────────────────────────────────────────────

    #[test]
    fn test_runt_metadata_default() {
        let meta = RuntMetadata::default();
        assert_eq!(meta.schema_version, "1");
        assert!(meta.uv.is_none());
        assert!(meta.conda.is_none());
        assert!(meta.deno.is_none());
        assert!(meta.env_id.is_none());
    }

    #[test]
    fn test_notebook_metadata_snapshot_default() {
        let s = NotebookMetadataSnapshot::default();
        assert!(s.kernelspec.is_none());
        assert!(s.language_info.is_none());
        assert_eq!(s.runt.schema_version, "1");
    }
}

#[cfg(test)]
mod is_empty_tests {
    use super::*;

    #[test]
    fn default_runt_is_empty() {
        let runt = RuntMetadata::default();
        assert!(
            runt.is_empty(),
            "freshly-defaulted RuntMetadata should be empty"
        );
    }

    #[test]
    fn runt_with_env_id_is_not_empty() {
        let runt = RuntMetadata {
            env_id: Some("abc-123".to_string()),
            ..RuntMetadata::default()
        };
        assert!(!runt.is_empty());
    }

    #[test]
    fn runt_with_uv_is_not_empty() {
        let runt = RuntMetadata {
            uv: Some(UvInlineMetadata {
                dependencies: vec!["pandas".to_string()],
                requires_python: None,
                prerelease: None,
            }),
            ..RuntMetadata::default()
        };
        assert!(!runt.is_empty());
    }

    #[test]
    fn legacy_trust_fields_are_stripped_on_deserialize() {
        // Notebooks saved by the old HMAC trust system carry these keys.
        // Read paths must drop them so they don't get written back to disk.
        let json = serde_json::json!({
            "schema_version": "1",
            "trust_signature": "hmac-sha256:deadbeef",
            "trust_timestamp": "2025-01-01T00:00:00Z",
        });
        let runt: RuntMetadata = serde_json::from_value(json).unwrap();
        assert!(!runt.extra.contains_key("trust_signature"));
        assert!(!runt.extra.contains_key("trust_timestamp"));
        assert!(runt.is_empty());

        let reserialized = serde_json::to_value(&runt).unwrap();
        let obj = reserialized.as_object().unwrap();
        assert!(!obj.contains_key("trust_signature"));
        assert!(!obj.contains_key("trust_timestamp"));
    }

    #[test]
    fn legacy_trust_fields_are_dropped_on_merge() {
        // Existing on-disk metadata.runt carries the old fields. Merging the
        // current snapshot back over it must clear them, not preserve them.
        let mut metadata = serde_json::json!({
            "runt": {
                "schema_version": "1",
                "trust_signature": "hmac-sha256:deadbeef",
                "trust_timestamp": "2025-01-01T00:00:00Z",
                "uv": { "dependencies": ["pandas"] },
            }
        });

        let snapshot = NotebookMetadataSnapshot {
            kernelspec: None,
            language_info: None,
            runt: RuntMetadata {
                schema_version: "1".to_string(),
                uv: Some(UvInlineMetadata {
                    dependencies: vec!["pandas".to_string()],
                    requires_python: None,
                    prerelease: None,
                }),
                ..RuntMetadata::default()
            },
            extras: std::collections::BTreeMap::new(),
        };

        snapshot.merge_into_metadata_value(&mut metadata).unwrap();

        let runt = metadata["runt"].as_object().unwrap();
        assert!(!runt.contains_key("trust_signature"));
        assert!(!runt.contains_key("trust_timestamp"));
        assert_eq!(runt["uv"]["dependencies"][0], "pandas");
    }

    #[test]
    fn runt_with_extra_key_is_not_empty() {
        let mut runt = RuntMetadata::default();
        runt.extra
            .insert("future_field".to_string(), serde_json::json!(42));
        // Mutating a field through a mutable method (BTreeMap::insert)
        // rather than reassigning via Default::default() — clippy is
        // fine with this shape.
        assert!(!runt.is_empty());
    }

    #[test]
    fn runt_with_modified_schema_version_is_not_empty() {
        let runt = RuntMetadata {
            schema_version: "2".to_string(),
            ..RuntMetadata::default()
        };
        assert!(!runt.is_empty());
    }
}

#[cfg(test)]
mod snapshot_extras_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn vanilla_snapshot_serializes_without_runt_key() {
        let snap = NotebookMetadataSnapshot::default();
        let v = serde_json::to_value(&snap).unwrap();
        let obj = v.as_object().expect("snapshot serializes to object");
        assert!(
            !obj.contains_key("runt"),
            "vanilla snapshot must not emit runt key, got: {v}"
        );
    }

    #[test]
    fn snapshot_with_runt_env_id_serializes_runt_key() {
        let mut snap = NotebookMetadataSnapshot::default();
        snap.runt.env_id = Some("abc".to_string());
        let v = serde_json::to_value(&snap).unwrap();
        assert!(v.as_object().unwrap().contains_key("runt"));
    }

    #[test]
    fn snapshot_deserializes_when_runt_absent() {
        let v = json!({
            "kernelspec": {"name": "python3", "display_name": "Python 3"},
        });
        let snap: NotebookMetadataSnapshot = serde_json::from_value(v).unwrap();
        assert!(snap.runt.is_empty());
        assert_eq!(snap.kernelspec.as_ref().unwrap().name, "python3");
    }

    #[test]
    fn extras_round_trip_at_top_level() {
        let v = json!({
            "kernelspec": {"name": "python3", "display_name": "Python 3"},
            "jupytext": {"paired_paths": [["notebook.py", "py:percent"]]},
            "colab": {"kernel": {"name": "python3"}},
        });
        let snap: NotebookMetadataSnapshot = serde_json::from_value(v.clone()).unwrap();
        assert_eq!(snap.extras.len(), 2);
        assert!(snap.extras.contains_key("jupytext"));
        assert!(snap.extras.contains_key("colab"));

        let round_tripped = serde_json::to_value(&snap).unwrap();
        assert_eq!(round_tripped["jupytext"], v["jupytext"]);
        assert_eq!(round_tripped["colab"], v["colab"]);
    }
}

#[cfg(test)]
mod nested_extras_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn kernelspec_extras_round_trip() {
        let v = json!({
            "name": "python3",
            "display_name": "Python 3 (ipykernel)",
            "language": "python",
            "env": {"PYTHONPATH": "/opt/extra"},
            "interrupt_mode": "signal",
            "metadata": {"debugger": true},
        });
        let ks: KernelspecSnapshot = serde_json::from_value(v.clone()).unwrap();
        assert_eq!(ks.extras.len(), 3);
        assert!(ks.extras.contains_key("env"));
        assert!(ks.extras.contains_key("interrupt_mode"));
        assert!(ks.extras.contains_key("metadata"));

        let out = serde_json::to_value(&ks).unwrap();
        assert_eq!(out["env"], v["env"]);
        assert_eq!(out["interrupt_mode"], v["interrupt_mode"]);
        assert_eq!(out["metadata"], v["metadata"]);
    }

    #[test]
    fn language_info_extras_round_trip() {
        let v = json!({
            "name": "python",
            "version": "3.11.5",
            "codemirror_mode": {"name": "ipython", "version": 3},
            "mimetype": "text/x-python",
            "file_extension": ".py",
            "nbconvert_exporter": "python",
            "pygments_lexer": "ipython3",
        });
        let li: LanguageInfoSnapshot = serde_json::from_value(v.clone()).unwrap();
        assert_eq!(li.extras.len(), 5);
        for key in [
            "codemirror_mode",
            "mimetype",
            "file_extension",
            "nbconvert_exporter",
            "pygments_lexer",
        ] {
            assert!(li.extras.contains_key(key), "missing {key}");
        }

        let out = serde_json::to_value(&li).unwrap();
        assert_eq!(out["codemirror_mode"], v["codemirror_mode"]);
        assert_eq!(out["mimetype"], v["mimetype"]);
        assert_eq!(out["pygments_lexer"], v["pygments_lexer"]);
    }
}

#[cfg(test)]
mod from_metadata_value_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn vanilla_jupyter_notebook_deserializes() {
        let v = json!({
            "kernelspec": {
                "name": "python3",
                "display_name": "Python 3 (ipykernel)",
                "language": "python",
            },
            "language_info": {
                "name": "python",
                "version": "3.11.5",
            },
        });
        let snap = NotebookMetadataSnapshot::from_metadata_value(&v);
        assert!(snap.kernelspec.is_some());
        assert!(snap.language_info.is_some());
        assert!(snap.runt.is_empty());
        assert!(snap.extras.is_empty());
    }

    #[test]
    fn unknown_top_level_keys_become_extras() {
        let v = json!({
            "kernelspec": {"name": "python3", "display_name": "Python 3"},
            "jupytext": {"paired_paths": [["x.py", "py:percent"]]},
            "colab": {"kernel": {"name": "python3"}},
        });
        let snap = NotebookMetadataSnapshot::from_metadata_value(&v);
        assert!(snap.extras.contains_key("jupytext"));
        assert!(snap.extras.contains_key("colab"));
        assert!(!snap.extras.contains_key("kernelspec"));
    }

    #[test]
    fn legacy_top_level_uv_is_absorbed_into_runt() {
        let v = json!({
            "uv": {"dependencies": ["pandas"]},
        });
        let snap = NotebookMetadataSnapshot::from_metadata_value(&v);
        assert!(snap.runt.uv.is_some());
        assert_eq!(snap.runt.uv.as_ref().unwrap().dependencies, vec!["pandas"]);
        assert!(
            !snap.extras.contains_key("uv"),
            "legacy uv must be folded into runt, not left in extras"
        );
    }

    #[test]
    fn legacy_top_level_conda_is_absorbed_into_runt() {
        let v = json!({
            "conda": {
                "dependencies": ["numpy"],
                "channels": ["conda-forge"],
            },
        });
        let snap = NotebookMetadataSnapshot::from_metadata_value(&v);
        assert!(snap.runt.conda.is_some());
        assert_eq!(
            snap.runt.conda.as_ref().unwrap().dependencies,
            vec!["numpy"]
        );
        assert!(!snap.extras.contains_key("conda"));
    }

    #[test]
    fn runt_wins_when_both_typed_and_legacy_present() {
        let v = json!({
            "runt": {
                "schema_version": "1",
                "uv": {"dependencies": ["fresh"]},
            },
            "uv": {"dependencies": ["stale"]},
        });
        let snap = NotebookMetadataSnapshot::from_metadata_value(&v);
        assert_eq!(
            snap.runt.uv.as_ref().unwrap().dependencies,
            vec!["fresh"],
            "runt.uv must win over legacy top-level uv"
        );
        assert!(!snap.extras.contains_key("uv"));
    }

    #[test]
    fn untyped_nested_sections_are_not_replaced_by_legacy_dependencies() {
        let v = json!({
            "runt": {
                "schema_version": "1",
                "uv": {"requires-python": 3},
                "conda": {"python": ["future"]},
            },
            "uv": {"dependencies": ["legacy-uv"]},
            "conda": {"dependencies": ["legacy-conda"]},
        });
        let snap = NotebookMetadataSnapshot::from_metadata_value(&v);
        assert!(snap.runt.uv.is_none());
        assert!(snap.runt.conda.is_none());
        assert_eq!(snap.dependency_fingerprint(), "{}");
        // Retain both the nested raw values and their legacy siblings.
        assert_eq!(serde_json::to_value(&snap).unwrap(), v);
    }

    #[test]
    fn explicit_clear_and_repair_of_untyped_sections_do_not_revive_legacy_dependencies() {
        let v = json!({
            "runt": {
                "schema_version": "1",
                "uv": {"requires-python": 3},
                "conda": {"python": ["future"]},
            },
            "uv": {"dependencies": ["legacy-uv"]},
            "conda": {"dependencies": ["legacy-conda"]},
        });
        let mut snap = NotebookMetadataSnapshot::from_metadata_value(&v);
        snap.clear_uv_section();
        snap.clear_conda_section();
        let cleared = serde_json::to_value(&snap).unwrap();
        assert!(cleared.get("uv").is_none());
        assert!(cleared.get("conda").is_none());
        let reopened = NotebookMetadataSnapshot::from_metadata_value(&cleared);
        assert!(reopened.runt.uv.is_none());
        assert!(reopened.runt.conda.is_none());

        let mut snap = NotebookMetadataSnapshot::from_metadata_value(&v);
        snap.add_uv_dependency("corrected-uv");
        snap.add_conda_dependency("corrected-conda");
        // Explicit typing still wins over raw and legacy metadata.
        let repaired = serde_json::to_value(&snap).unwrap();
        let reopened = NotebookMetadataSnapshot::from_metadata_value(&repaired);
        assert_eq!(reopened.uv_dependencies(), ["corrected-uv"]);
        assert_eq!(reopened.conda_dependencies(), ["corrected-conda"]);
        assert!(!reopened.extras.contains_key("uv"));
        assert!(!reopened.extras.contains_key("conda"));
    }

    #[test]
    fn full_round_trip_preserves_all_levels() {
        let v = json!({
            "kernelspec": {
                "name": "python3",
                "display_name": "Python 3",
                "language": "python",
                "env": {"A": "1"},
            },
            "language_info": {
                "name": "python",
                "version": "3.11.5",
                "codemirror_mode": {"name": "ipython", "version": 3},
                "file_extension": ".py",
            },
            "runt": {
                "schema_version": "1",
                "uv": {"dependencies": ["pandas"]},
            },
            "jupytext": {"paired_paths": [["x.py", "py:percent"]]},
            "vscode": {"extension": {"id": "ms-python.python"}},
        });
        let snap = NotebookMetadataSnapshot::from_metadata_value(&v);
        let out = serde_json::to_value(&snap).unwrap();

        assert_eq!(out["kernelspec"]["env"], v["kernelspec"]["env"]);
        assert_eq!(
            out["language_info"]["codemirror_mode"],
            v["language_info"]["codemirror_mode"]
        );
        assert_eq!(
            out["language_info"]["file_extension"],
            v["language_info"]["file_extension"]
        );
        assert_eq!(out["runt"]["uv"], v["runt"]["uv"]);
        assert_eq!(out["jupytext"], v["jupytext"]);
        assert_eq!(out["vscode"], v["vscode"]);
    }
}

#[cfg(test)]
mod untyped_metadata_tests {
    use super::*;
    use serde_json::json;

    fn kernelspec() -> serde_json::Value {
        json!({"name": "python3", "display_name": "Python 3", "language": "python"})
    }

    #[test]
    fn runt_without_schema_version_keeps_every_key() {
        let v = json!({
            "kernelspec": kernelspec(),
            "jupytext": {"paired_paths": [["x.py", "py:percent"]]},
            "runt": {"uv": {"dependencies": ["pandas"]}},
        });
        let snap = NotebookMetadataSnapshot::from_metadata_value(&v);

        assert_eq!(snap.uv_dependencies(), ["pandas"]);
        let out = serde_json::to_value(&snap).unwrap();
        assert_eq!(out["kernelspec"], v["kernelspec"]);
        assert_eq!(out["jupytext"], v["jupytext"]);
        assert_eq!(out["runt"]["uv"], v["runt"]["uv"]);
    }

    #[test]
    fn runt_field_with_unknown_shape_round_trips_raw() {
        let v = json!({
            "kernelspec": kernelspec(),
            "runt": {
                "schema_version": "1",
                "uv": {"dependencies": ["pandas"]},
                "deno": "a newer schema's shape",
            },
        });
        let snap = NotebookMetadataSnapshot::from_metadata_value(&v);

        assert_eq!(snap.uv_dependencies(), ["pandas"]);
        assert!(snap.runt.deno.is_none());
        let out = serde_json::to_value(&snap).unwrap();
        assert_eq!(out["kernelspec"], v["kernelspec"]);
        assert_eq!(out["runt"], v["runt"]);
    }

    #[test]
    fn malformed_kernelspec_drops_only_kernelspec() {
        let v = json!({
            "kernelspec": {"name": "python3"},
            "jupytext": {"formats": "ipynb,py"},
            "runt": {"schema_version": "1", "uv": {"dependencies": ["pandas"]}},
        });
        let snap = NotebookMetadataSnapshot::from_metadata_value(&v);

        assert!(snap.kernelspec.is_none());
        assert_eq!(snap.uv_dependencies(), ["pandas"]);
        assert_eq!(snap.extras["jupytext"], v["jupytext"]);
    }

    #[test]
    fn non_object_runt_drops_only_runt() {
        let v = json!({"kernelspec": kernelspec(), "runt": "anything"});
        let snap = NotebookMetadataSnapshot::from_metadata_value(&v);
        assert!(snap.runt.is_empty());
        assert_eq!(
            serde_json::to_value(&snap).unwrap()["kernelspec"],
            v["kernelspec"]
        );
    }

    #[test]
    fn clearing_a_section_removes_its_raw_value() {
        let v = json!({"runt": {
            "uv": {"dependencies": "pandas"},
            "conda": {"channels": "conda-forge"},
            "pixi": {"dependencies": 3},
        }});
        let mut snap = NotebookMetadataSnapshot::from_metadata_value(&v);
        snap.clear_uv_section();
        snap.clear_conda_section();
        snap.clear_pixi_section();

        assert!(serde_json::to_value(&snap).unwrap().get("runt").is_none());
    }

    #[test]
    fn typed_assignment_replaces_raw_runt_field() {
        let v = json!({"runt": {"uv": {"dependencies": "pandas"}}});
        let mut snap = NotebookMetadataSnapshot::from_metadata_value(&v);
        assert!(snap.runt.uv.is_none());

        snap.add_uv_dependency("numpy");
        let out = serde_json::to_value(&snap).unwrap();
        assert_eq!(out["runt"]["uv"]["dependencies"], json!(["numpy"]));
    }

    #[test]
    fn non_string_schema_version_round_trips_raw() {
        for version in [json!(2), json!(true), json!({"major": 2})] {
            let v =
                json!({"runt": {"schema_version": version, "uv": {"dependencies": ["pandas"]}}});
            let snap = NotebookMetadataSnapshot::from_metadata_value(&v);
            assert_eq!(snap.uv_dependencies(), ["pandas"]);
            assert_eq!(serde_json::to_value(&snap).unwrap()["runt"], v["runt"]);
        }
    }

    #[test]
    fn untyped_runt_field_survives_the_document() {
        let v = json!({
            "kernelspec": kernelspec(),
            "runt": {"uv": {"dependencies": ["pandas"]}, "deno": ["future"]},
        });
        let snap = NotebookMetadataSnapshot::from_metadata_value(&v);
        let mut doc = crate::NotebookDoc::new("untyped-runt");
        doc.set_metadata_snapshot(&snap).unwrap();

        let read = doc.get_metadata_snapshot().expect("metadata present");
        assert_eq!(read, snap);
        let out = serde_json::to_value(&read).unwrap();
        assert_eq!(out["runt"]["deno"], v["runt"]["deno"]);
        assert_eq!(out["runt"]["uv"], v["runt"]["uv"]);
    }
}
