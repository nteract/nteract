//! Project file detection with "closest wins" semantics.
//!
//! Walks up from the notebook directory, checking for project files at each
//! level. The first (closest) match wins, with tiebreaker priority when
//! multiple files exist at the same level.
//!
//! This is adapted from `crates/notebook/src/project_file.rs` for use in
//! the daemon's environment auto-detection.

use std::path::{Path, PathBuf};

pub use notebook_protocol::connection::EnvironmentHostProjectFileOrder as ProjectFileOrder;

/// The type of project file detected.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProjectFileKind {
    PyprojectToml,
    PixiToml,
    EnvironmentYml,
}

/// A detected project file with its path and kind.
#[derive(Debug, Clone)]
pub struct DetectedProjectFile {
    pub path: PathBuf,
    pub kind: ProjectFileKind,
}

impl DetectedProjectFile {
    /// The resolved env_source for this project file.
    pub fn to_env_source(&self) -> notebook_protocol::connection::EnvSource {
        use notebook_protocol::connection::EnvSource;
        match self.kind {
            ProjectFileKind::PyprojectToml => EnvSource::Pyproject,
            ProjectFileKind::PixiToml => EnvSource::PixiToml,
            ProjectFileKind::EnvironmentYml => EnvSource::EnvYml,
        }
    }
}

/// Mapping from filename to project file kind, in default tiebreaker priority order.
const ALL_CANDIDATES: &[(&str, ProjectFileKind)] = &[
    ("pyproject.toml", ProjectFileKind::PyprojectToml),
    ("pixi.toml", ProjectFileKind::PixiToml),
    ("environment.yml", ProjectFileKind::EnvironmentYml),
    ("environment.yaml", ProjectFileKind::EnvironmentYml),
];

/// Mapping from filename to project file kind, in Conda-first tiebreaker priority order.
const CONDA_FIRST_CANDIDATES: &[(&str, ProjectFileKind)] = &[
    ("environment.yml", ProjectFileKind::EnvironmentYml),
    ("environment.yaml", ProjectFileKind::EnvironmentYml),
    ("pyproject.toml", ProjectFileKind::PyprojectToml),
    ("pixi.toml", ProjectFileKind::PixiToml),
];

const ALTERNATIVE_CONDA_SIBLINGS: &[&str] = &[
    "pyproject.toml",
    "pixi.toml",
    "uv.lock",
    ".venv",
    "requirements.txt",
];

fn candidates_for_order(order: ProjectFileOrder) -> &'static [(&'static str, ProjectFileKind)] {
    match order {
        ProjectFileOrder::Default => ALL_CANDIDATES,
        ProjectFileOrder::CondaFirst => CONDA_FIRST_CANDIDATES,
    }
}

/// List coexisting environment marker files in the same directory when
/// `environment.yml` / `environment.yaml` wins project file detection.
pub fn detect_alternative_files(detected: &DetectedProjectFile) -> Vec<String> {
    if detected.kind != ProjectFileKind::EnvironmentYml {
        return Vec::new();
    }
    let Some(dir) = detected.path.parent() else {
        return Vec::new();
    };
    ALTERNATIVE_CONDA_SIBLINGS
        .iter()
        .filter(|name| dir.join(name).exists())
        .map(|name| (*name).to_string())
        .collect()
}

/// Walk up from `start_path` checking each directory for project files.
///
/// Returns the first (closest) match. Within a single directory, tiebreaker
/// order is: pyproject.toml > pixi.toml > environment.yml > environment.yaml.
///
/// The `kinds` parameter controls which file types to search for. Pass a subset
/// to exclude types that can't be used (e.g., omit `PyprojectToml` when uv is
/// not available so the search continues to find pixi or environment.yml).
///
/// Stops at home directory or `.git` boundary.
pub fn find_nearest_project_file(
    start_path: &Path,
    kinds: &[ProjectFileKind],
) -> Option<DetectedProjectFile> {
    find_nearest_project_file_with_order(start_path, kinds, ProjectFileOrder::Default)
}

pub fn find_nearest_project_file_with_order(
    start_path: &Path,
    kinds: &[ProjectFileKind],
    order: ProjectFileOrder,
) -> Option<DetectedProjectFile> {
    find_nearest_project_file_with_home(start_path, kinds, dirs::home_dir(), order)
}

fn find_nearest_project_file_with_home(
    start_path: &Path,
    kinds: &[ProjectFileKind],
    home_dir: Option<PathBuf>,
    order: ProjectFileOrder,
) -> Option<DetectedProjectFile> {
    let start_dir = if start_path.is_file() {
        start_path.parent()?
    } else {
        start_path
    };

    let candidates = candidates_for_order(order);
    let mut current = start_dir.to_path_buf();
    loop {
        // Treat the home directory as a boundary, not a project root. A
        // top-level ~/environment.yml is usually a shell/conda default, and
        // letting notebooks under ~/notebooks inherit it makes unrelated
        // notebooks project-backed.
        if let Some(ref home) = home_dir {
            if current == *home {
                return None;
            }
        }

        // Check all requested project file types at this level, in tiebreaker order
        for (filename, kind) in candidates {
            if !kinds.contains(kind) {
                continue;
            }
            let candidate = current.join(filename);
            if candidate.exists() {
                // pyproject.toml with [tool.pixi] should be treated as a pixi project
                if *kind == ProjectFileKind::PyprojectToml
                    && kinds.contains(&ProjectFileKind::PixiToml)
                    && pyproject_has_pixi_section(&candidate)
                {
                    return Some(DetectedProjectFile {
                        path: candidate,
                        kind: ProjectFileKind::PixiToml,
                    });
                }
                return Some(DetectedProjectFile {
                    path: candidate,
                    kind: kind.clone(),
                });
            }
        }

        // Stop at git repo root
        if current.join(".git").exists() {
            return None;
        }

        // Move to parent directory
        match current.parent() {
            Some(parent) if parent != current => {
                current = parent.to_path_buf();
            }
            _ => return None, // Reached filesystem root
        }
    }
}

/// Whether `name` is a filename that project detection looks for.
pub fn is_project_file_name(name: &std::ffi::OsStr) -> bool {
    ALL_CANDIDATES
        .iter()
        .any(|(candidate, _)| std::ffi::OsStr::new(candidate) == name)
}

/// Whether adding or removing `name` changes [`detect_alternative_files`].
pub fn is_alternative_file_name(name: &std::ffi::OsStr) -> bool {
    ALTERNATIVE_CONDA_SIBLINGS
        .iter()
        .any(|sibling| std::ffi::OsStr::new(sibling) == name)
}

/// Directories whose direct children can change the result of
/// [`detect_project_file`] for `start_path`.
///
/// This follows the same walk and stops at the same place: the directory
/// holding the detected file, a `.git` root, or just below the home
/// directory. Creating a manifest in any of these directories either adds
/// a closer project file or changes the tiebreak beside the current one.
///
/// A walk that reaches the filesystem root without any boundary returns
/// only the starting directory, so a notebook outside every repository and
/// outside home never watches `/` and its system ancestors.
pub fn project_watch_dirs(start_path: &Path) -> Vec<PathBuf> {
    project_watch_dirs_with_home(start_path, dirs::home_dir())
}

fn project_watch_dirs_with_home(start_path: &Path, home_dir: Option<PathBuf>) -> Vec<PathBuf> {
    let start_dir = if start_path.is_file() {
        match start_path.parent() {
            Some(parent) => parent,
            None => return Vec::new(),
        }
    } else {
        start_path
    };

    let mut dirs = Vec::new();
    let mut current = start_dir.to_path_buf();
    loop {
        if home_dir.as_ref() == Some(&current) {
            return dirs;
        }
        dirs.push(current.clone());

        let has_manifest = ALL_CANDIDATES
            .iter()
            .any(|(filename, _)| current.join(filename).exists());
        if has_manifest || current.join(".git").exists() {
            return dirs;
        }

        match current.parent() {
            Some(parent) if parent != current => current = parent.to_path_buf(),
            _ => return vec![start_dir.to_path_buf()],
        }
    }
}

/// Convenience function: detect project file with all kinds enabled.
pub fn detect_project_file(notebook_path: &Path) -> Option<DetectedProjectFile> {
    detect_project_file_with_order(notebook_path, ProjectFileOrder::Default)
}

/// Detect project file with all kinds enabled using the specified precedence order.
pub fn detect_project_file_with_order(
    notebook_path: &Path,
    order: ProjectFileOrder,
) -> Option<DetectedProjectFile> {
    let all_kinds = vec![
        ProjectFileKind::PyprojectToml,
        ProjectFileKind::PixiToml,
        ProjectFileKind::EnvironmentYml,
    ];
    find_nearest_project_file_with_order(notebook_path, &all_kinds, order)
}

/// Check if a pyproject.toml contains a `[tool.pixi]` section.
pub(crate) fn pyproject_has_pixi_section(path: &Path) -> bool {
    std::fs::read_to_string(path)
        .map(|c| c.contains("[tool.pixi]") || c.contains("[tool.pixi."))
        .unwrap_or(false)
}

/// Check if a pixi.toml (or pyproject.toml with [tool.pixi]) declares ipykernel.
///
/// Reads the file and checks for `ipykernel` as a TOML key in the
/// `[dependencies]` or `[pypi-dependencies]` tables. Uses a simple
/// text scan — if the line starts with `ipykernel` followed by `=` or
/// whitespace, it's a match. This avoids requiring a TOML parser dep.
pub fn pixi_toml_has_ipykernel(path: &Path) -> bool {
    let Ok(content) = std::fs::read_to_string(path) else {
        return false;
    };
    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("ipykernel")
            && trimmed["ipykernel".len()..].starts_with(['=', ' ', '\t'])
        {
            return true;
        }
    }
    false
}

/// Minimal environment.yml parse result for the daemon.
///
/// Only extracts what the daemon needs: dependency names, channels, python version.
/// The full YAML parser lives in `crates/notebook/src/environment_yml.rs` (Tauri side).
#[derive(Debug, Clone)]
pub struct EnvironmentYmlConfig {
    pub dependencies: Vec<String>,
    pub channels: Vec<String>,
    pub python: Option<String>,
    pub name: Option<String>,
    /// Explicit prefix path from `prefix:` field (alternative to `name:`).
    pub prefix: Option<PathBuf>,
}

/// Search standard conda env directories for an existing named environment.
///
/// Checks `$CONDA_ENVS_DIRS`, `$CONDA_PREFIX/envs/`, `$MAMBA_ROOT_PREFIX/envs/`,
/// common install locations (`~/miniconda3`, `~/anaconda3`, `~/miniforge3`),
/// `~/.conda/envs/`, `~/.local/share/mamba/envs/` (micromamba default),
/// and any parent dirs from `~/.conda/environments.txt` (conda env registry).
///
/// Returns the first directory that contains `{dir}/{name}/bin/python` (or
/// `{dir}/{name}/python.exe` on Windows).
pub fn find_named_conda_env(name: &str) -> Option<PathBuf> {
    let candidates = conda_env_search_dirs();
    for dir in &candidates {
        let env_path = dir.join(name);
        let python = conda_python_path(&env_path);
        if python.exists() {
            return Some(env_path);
        }
    }
    None
}

/// The environment name a host builds, and the daemon looks up, for an
/// `environment.yml` that declares neither `name:` nor `prefix:`.
///
/// Derived from the file's location, so it survives edits to the file. The
/// hash keeps same-named directories in different places apart.
pub fn host_managed_env_name(yml_path: &Path) -> String {
    use sha2::{Digest, Sha256};

    let path = std::fs::canonicalize(yml_path).unwrap_or_else(|_| yml_path.to_path_buf());
    let directory = path
        .parent()
        .and_then(|dir| dir.file_name())
        .map(|name| name.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    let slug: String = directory
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .take(48)
        .collect();
    let slug = match slug.trim_matches('-') {
        "" => "notebook",
        slug => slug,
    };
    let hash = hex::encode(Sha256::digest(path.to_string_lossy().as_bytes()));
    format!("{slug}-{}", &hash[..8])
}

/// Return the default directory for creating new named conda environments.
///
/// Uses the first writable directory from the search order. Falls back to
/// `~/.conda/envs/` if nothing else is available.
pub fn default_conda_envs_dir() -> PathBuf {
    let candidates = conda_env_search_dirs();
    for dir in &candidates {
        if dir.exists() && dir.is_dir() {
            // Check if writable by attempting to read dir
            if std::fs::read_dir(dir).is_ok() {
                return dir.clone();
            }
        }
    }
    // Fallback: ~/.conda/envs/
    dirs::home_dir()
        .unwrap_or_else(|| PathBuf::from("/tmp"))
        .join(".conda")
        .join("envs")
}

/// Get the python path within a conda prefix.
pub fn conda_python_path(prefix: &Path) -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        prefix.join("python.exe")
    }
    #[cfg(not(target_os = "windows"))]
    {
        prefix.join("bin").join("python")
    }
}

/// Resolve the conda prefix for an environment.yml file.
///
/// If the yaml has `prefix:` → use that path directly.
/// If the yaml has `name:` → search standard conda env dirs for it.
/// Returns `None` if neither is set or no matching env is found.
pub fn resolve_conda_env_prefix(yml_path: &Path) -> Option<PathBuf> {
    let config = parse_environment_yml(yml_path).ok()?;

    // prefix: takes precedence — it's an explicit path
    if let Some(ref prefix) = config.prefix {
        return Some(prefix.clone());
    }

    // name: — search standard conda env directories
    if let Some(ref name) = config.name {
        return find_named_conda_env(name);
    }

    None
}

/// Standard conda environment search directories.
fn conda_env_search_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();

    let mut push_unique = |p: PathBuf| {
        if !dirs.contains(&p) {
            dirs.push(p);
        }
    };

    // $CONDA_ENVS_DIRS (colon-separated on Unix, semicolon on Windows)
    if let Ok(envs_dirs) = std::env::var("CONDA_ENVS_DIRS") {
        let sep = if cfg!(windows) { ';' } else { ':' };
        for dir in envs_dirs.split(sep) {
            let p = PathBuf::from(dir.trim());
            if !p.as_os_str().is_empty() {
                push_unique(p);
            }
        }
    }

    // $CONDA_PREFIX/envs/
    if let Ok(prefix) = std::env::var("CONDA_PREFIX") {
        push_unique(PathBuf::from(prefix).join("envs"));
    }

    // $MAMBA_ROOT_PREFIX/envs/ (micromamba)
    if let Ok(prefix) = std::env::var("MAMBA_ROOT_PREFIX") {
        push_unique(PathBuf::from(prefix).join("envs"));
    }

    // Common conda/mamba installations
    if let Some(home) = dirs::home_dir() {
        for name in ["miniconda3", "anaconda3", "miniforge3"] {
            push_unique(home.join(name).join("envs"));
        }
        push_unique(home.join(".conda").join("envs"));
        // micromamba default location
        push_unique(home.join(".local").join("share").join("mamba").join("envs"));
    }

    // ~/.conda/environments.txt — conda's env registry, lists full paths to envs.
    // Extract parent dirs (the "envs/" directories) from each registered env path.
    if let Some(home) = dirs::home_dir() {
        let registry = home.join(".conda").join("environments.txt");
        if let Ok(content) = std::fs::read_to_string(&registry) {
            for line in content.lines() {
                let trimmed = line.trim();
                if !trimmed.is_empty() {
                    let env_path = PathBuf::from(trimmed);
                    if let Some(parent) = env_path.parent() {
                        push_unique(parent.to_path_buf());
                    }
                }
            }
        }
    }

    dirs
}

/// Parse an environment.yml file using rattler's serde_yaml parser.
///
/// Handles the full environment.yml spec including pip subsections, proper
/// YAML syntax validation, and MatchSpec parsing.
pub fn parse_environment_yml(path: &Path) -> Result<EnvironmentYmlConfig, String> {
    let content =
        std::fs::read_to_string(path).map_err(|e| format!("Failed to read {:?}: {}", path, e))?;
    parse_environment_yml_content(&content)
}

/// Parse environment.yml content (testable without filesystem).
fn parse_environment_yml_content(content: &str) -> Result<EnvironmentYmlConfig, String> {
    use rattler_conda_types::EnvironmentYaml;

    let env = EnvironmentYaml::from_yaml_str(content)
        .map_err(|e| format!("Failed to parse environment.yml: {}", e))?;

    let mut dependencies = Vec::new();
    let mut python = None;

    for spec in env.match_specs() {
        let name = match &spec.name {
            rattler_conda_types::PackageNameMatcher::Exact(name) => {
                name.as_normalized().to_string()
            }
            _ => String::new(),
        };

        if name == "python" {
            // Preserve the full version spec string so downstream
            // constraint checks can apply correct operator semantics
            // (e.g. ">=3.9,<4" stays as ">=3.9,<4", not stripped to "3.9").
            if let Some(ref version_spec) = spec.version {
                let v = version_spec.to_string();
                if !v.is_empty() {
                    python = Some(v);
                }
            }
        } else if !name.is_empty() {
            // Convert MatchSpec back to the original string form for downstream consumers
            dependencies.push(spec.to_string());
        }
    }

    let channels: Vec<String> = if env.channels.is_empty() {
        vec!["defaults".to_string()]
    } else {
        env.channels.iter().map(|c| c.to_string()).collect()
    };

    Ok(EnvironmentYmlConfig {
        dependencies,
        channels,
        python,
        // A blank value declares nothing.
        name: env.name.filter(|name| !name.trim().is_empty()),
        prefix: env
            .prefix
            .filter(|prefix| !prefix.to_string_lossy().trim().is_empty()),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn write_file(dir: &Path, name: &str, content: &str) {
        std::fs::write(dir.join(name), content).unwrap();
    }

    #[test]
    fn test_closest_wins_pixi_over_distant_pyproject() {
        let temp = TempDir::new().unwrap();
        let project = temp.path().join("project");
        let notebooks = project.join("notebooks");
        std::fs::create_dir_all(&notebooks).unwrap();

        write_file(&project, "pyproject.toml", "[project]\nname = \"test\"");
        write_file(&notebooks, "pixi.toml", "[project]\nname = \"test\"");

        let found = detect_project_file(&notebooks);
        assert!(found.is_some());
        let found = found.unwrap();
        assert_eq!(found.kind, ProjectFileKind::PixiToml);
        assert_eq!(
            found.to_env_source(),
            notebook_protocol::connection::EnvSource::PixiToml
        );
    }

    #[test]
    fn watch_dirs_stop_at_the_detected_manifest() {
        let temp = TempDir::new().unwrap();
        let project = temp.path().join("project");
        let notebooks = project.join("notebooks").join("deep");
        std::fs::create_dir_all(&notebooks).unwrap();
        write_file(&project, "environment.yml", "dependencies:\n  - numpy\n");
        let notebook = notebooks.join("demo.ipynb");
        write_file(&notebooks, "demo.ipynb", "{}");

        assert_eq!(
            project_watch_dirs_with_home(&notebook, None),
            vec![
                notebooks.clone(),
                project.join("notebooks"),
                project.clone()
            ]
        );
    }

    #[test]
    fn watch_dirs_without_a_manifest_stop_at_git_root_or_home() {
        let temp = TempDir::new().unwrap();
        let repo = temp.path().join("repo");
        let notebooks = repo.join("notebooks");
        std::fs::create_dir_all(repo.join(".git")).unwrap();
        std::fs::create_dir_all(&notebooks).unwrap();
        assert_eq!(
            project_watch_dirs_with_home(&notebooks, None),
            vec![notebooks.clone(), repo.clone()]
        );

        let home = temp.path().join("home");
        let home_notebooks = home.join("notebooks");
        std::fs::create_dir_all(&home_notebooks).unwrap();
        assert_eq!(
            project_watch_dirs_with_home(&home_notebooks, Some(home.clone())),
            vec![home_notebooks.clone()]
        );
    }

    #[test]
    fn watch_dirs_without_any_boundary_only_watch_the_start_dir() {
        let temp = TempDir::new().unwrap();
        let notebooks = temp.path().join("loose");
        std::fs::create_dir_all(&notebooks).unwrap();
        // The temp dir sits under neither a repo nor the given home, so the
        // walk reaches `/`; only the notebook directory itself is watched.
        let dirs = project_watch_dirs_with_home(&notebooks, Some(temp.path().join("elsewhere")));
        if dirs.len() == 1 {
            assert_eq!(dirs, vec![notebooks.clone()]);
        } else {
            // A checkout-level `.git` or manifest above the temp dir is a
            // legitimate boundary; the walk must still end at one.
            let last = dirs.last().unwrap();
            assert!(
                last.join(".git").exists()
                    || ALL_CANDIDATES
                        .iter()
                        .any(|(name, _)| last.join(name).exists()),
                "{dirs:?}"
            );
        }
    }

    #[test]
    fn project_file_names_match_detection_candidates() {
        for name in [
            "pyproject.toml",
            "pixi.toml",
            "environment.yml",
            "environment.yaml",
        ] {
            assert!(is_project_file_name(std::ffi::OsStr::new(name)), "{name}");
        }
        assert!(!is_project_file_name(std::ffi::OsStr::new("demo.ipynb")));
        assert!(!is_project_file_name(std::ffi::OsStr::new(
            "environment.yml.swp"
        )));
    }

    #[test]
    fn test_no_project_files() {
        let temp = TempDir::new().unwrap();
        let found = detect_project_file(temp.path());
        assert!(found.is_none());
    }

    #[test]
    fn test_home_directory_project_file_is_boundary_not_match() {
        let temp = TempDir::new().unwrap();
        let home = temp.path().join("home");
        let notebooks = home.join("notebooks");
        std::fs::create_dir_all(&notebooks).unwrap();
        write_file(&home, "environment.yml", "dependencies:\n  - pandas\n");

        let found = find_nearest_project_file_with_home(
            &notebooks.join("analysis.ipynb"),
            &[
                ProjectFileKind::PyprojectToml,
                ProjectFileKind::PixiToml,
                ProjectFileKind::EnvironmentYml,
            ],
            Some(home),
            ProjectFileOrder::Default,
        );

        assert!(
            found.is_none(),
            "project detection must not bind notebooks to ~/environment.yml"
        );
    }

    #[test]
    fn test_pyproject_env_source() {
        let temp = TempDir::new().unwrap();
        write_file(temp.path(), "pyproject.toml", "[project]\nname = \"test\"");

        let found = detect_project_file(temp.path());
        assert!(found.is_some());
        assert_eq!(
            found.unwrap().to_env_source(),
            notebook_protocol::connection::EnvSource::Pyproject
        );
    }

    #[test]
    fn test_environment_yml_env_source() {
        let temp = TempDir::new().unwrap();
        write_file(temp.path(), "environment.yml", "name: test");

        let found = detect_project_file(temp.path());
        assert!(found.is_some());
        assert_eq!(
            found.unwrap().to_env_source(),
            notebook_protocol::connection::EnvSource::EnvYml
        );
    }

    #[test]
    fn test_pixi_toml_has_ipykernel_in_deps() {
        let temp = TempDir::new().unwrap();
        write_file(
            temp.path(),
            "pixi.toml",
            "[project]\nname = \"test\"\n\n[dependencies]\npython = \">=3.11\"\nipykernel = \"*\"\n",
        );
        assert!(pixi_toml_has_ipykernel(&temp.path().join("pixi.toml")));
    }

    #[test]
    fn test_pixi_toml_has_ipykernel_in_pypi_deps() {
        let temp = TempDir::new().unwrap();
        write_file(
            temp.path(),
            "pixi.toml",
            "[project]\nname = \"test\"\n\n[pypi-dependencies]\nipykernel = \">=6.0\"\n",
        );
        assert!(pixi_toml_has_ipykernel(&temp.path().join("pixi.toml")));
    }

    #[test]
    fn test_pixi_toml_missing_ipykernel() {
        let temp = TempDir::new().unwrap();
        write_file(
            temp.path(),
            "pixi.toml",
            "[project]\nname = \"test\"\n\n[dependencies]\npython = \">=3.11\"\nnumpy = \"*\"\n",
        );
        assert!(!pixi_toml_has_ipykernel(&temp.path().join("pixi.toml")));
    }

    #[test]
    fn test_pixi_toml_has_ipykernel_nonexistent_file() {
        assert!(!pixi_toml_has_ipykernel(Path::new(
            "/nonexistent/pixi.toml"
        )));
    }

    #[test]
    fn test_pyproject_with_tool_pixi_detected_as_pixi() {
        let temp = TempDir::new().unwrap();
        write_file(
            temp.path(),
            "pyproject.toml",
            "[project]\nname = \"test\"\n\n[tool.pixi.project]\nchannels = [\"conda-forge\"]\nplatforms = [\"linux-64\"]\n",
        );

        let found = detect_project_file(temp.path());
        assert!(found.is_some());
        let found = found.unwrap();
        assert_eq!(found.kind, ProjectFileKind::PixiToml);
        assert_eq!(
            found.to_env_source(),
            notebook_protocol::connection::EnvSource::PixiToml
        );
    }

    #[test]
    fn test_pyproject_without_tool_pixi_detected_as_uv() {
        let temp = TempDir::new().unwrap();
        write_file(
            temp.path(),
            "pyproject.toml",
            "[project]\nname = \"test\"\n\n[tool.uv]\ndev-dependencies = []\n",
        );

        let found = detect_project_file(temp.path());
        assert!(found.is_some());
        let found = found.unwrap();
        assert_eq!(found.kind, ProjectFileKind::PyprojectToml);
        assert_eq!(
            found.to_env_source(),
            notebook_protocol::connection::EnvSource::Pyproject
        );
    }

    #[test]
    fn test_pyproject_with_both_pixi_and_uv_prefers_pixi() {
        let temp = TempDir::new().unwrap();
        write_file(
            temp.path(),
            "pyproject.toml",
            "[project]\nname = \"test\"\n\n[tool.pixi.project]\nchannels = [\"conda-forge\"]\n\n[tool.uv]\ndev-dependencies = []\n",
        );

        let found = detect_project_file(temp.path());
        assert!(found.is_some());
        assert_eq!(found.unwrap().kind, ProjectFileKind::PixiToml);
    }

    #[test]
    fn test_ipykernel_in_pyproject_tool_pixi_deps() {
        let temp = TempDir::new().unwrap();
        write_file(
            temp.path(),
            "pyproject.toml",
            "[project]\nname = \"test\"\n\n[tool.pixi.dependencies]\nipykernel = \"*\"\nnumpy = \"*\"\n",
        );
        assert!(pixi_toml_has_ipykernel(&temp.path().join("pyproject.toml")));
    }

    #[test]
    fn test_parse_env_yml_basic() {
        let content = "name: myenv\nchannels:\n  - conda-forge\ndependencies:\n  - numpy=1.24\n  - pandas\n  - python=3.11\n";
        let config = parse_environment_yml_content(content).unwrap();
        assert_eq!(config.name, Some("myenv".to_string()));
        assert_eq!(config.channels, vec!["conda-forge"]);
        // rattler normalizes conda `=` pin: numpy=1.24 → numpy 1.24.*
        assert_eq!(config.dependencies, vec!["numpy 1.24.*", "pandas"]);
        // rattler normalizes conda `=` pin: python=3.11 → 3.11.*
        assert_eq!(config.python, Some("3.11.*".to_string()));
    }

    #[test]
    fn test_parse_env_yml_with_pip() {
        let content = "name: test\nchannels:\n  - conda-forge\n  - defaults\ndependencies:\n  - numpy\n  - pip:\n    - requests\n    - flask\n  - scipy\n";
        let config = parse_environment_yml_content(content).unwrap();
        assert_eq!(config.channels, vec!["conda-forge", "defaults"]);
        // pip deps are skipped, conda deps after pip block must still be captured
        assert_eq!(config.dependencies, vec!["numpy", "scipy"]);
    }

    #[test]
    fn test_parse_env_yml_pip_then_multiple_conda_deps() {
        let content = "name: test\ndependencies:\n  - numpy\n  - pip:\n    - requests\n    - flask\n  - scipy\n  - matplotlib\n  - python=3.11\n";
        let config = parse_environment_yml_content(content).unwrap();
        assert_eq!(config.dependencies, vec!["numpy", "scipy", "matplotlib"]);
        assert_eq!(config.python, Some("3.11.*".to_string()));
    }

    #[test]
    fn test_parse_env_yml_no_channels() {
        let content = "name: test\ndependencies:\n  - numpy\n";
        let config = parse_environment_yml_content(content).unwrap();
        assert_eq!(config.channels, vec!["defaults"]);
        assert_eq!(config.dependencies, vec!["numpy"]);
    }

    #[test]
    fn test_parse_env_yml_python_version_extraction() {
        let content = "dependencies:\n  - python>=3.9,<4\n  - numpy\n";
        let config = parse_environment_yml_content(content).unwrap();
        // Range constraints preserved: >=3.9,<4 stays as-is
        assert_eq!(config.python, Some(">=3.9,<4".to_string()));
        assert_eq!(config.dependencies, vec!["numpy"]);
    }

    #[test]
    fn test_parse_env_yml_from_file() {
        let temp = TempDir::new().unwrap();
        write_file(
            temp.path(),
            "environment.yml",
            "name: analysis\nchannels:\n  - conda-forge\ndependencies:\n  - numpy\n  - pandas\n",
        );
        let config = parse_environment_yml(&temp.path().join("environment.yml")).unwrap();
        assert_eq!(config.name, Some("analysis".to_string()));
        assert_eq!(config.dependencies, vec!["numpy", "pandas"]);
    }

    #[test]
    fn test_parse_env_yml_with_prefix() {
        let content = "prefix: /opt/conda/envs/myproject\nchannels:\n  - conda-forge\ndependencies:\n  - numpy\n";
        let config = parse_environment_yml_content(content).unwrap();
        assert_eq!(
            config.prefix,
            Some(PathBuf::from("/opt/conda/envs/myproject"))
        );
        assert!(config.name.is_none());
        assert_eq!(config.dependencies, vec!["numpy"]);
    }

    #[test]
    fn test_parse_env_yml_name_and_prefix() {
        // When both are present, both should be parsed (prefix takes precedence at resolution)
        let content = "name: myenv\nprefix: /custom/path\ndependencies:\n  - scipy\n";
        let config = parse_environment_yml_content(content).unwrap();
        assert_eq!(config.name, Some("myenv".to_string()));
        assert_eq!(config.prefix, Some(PathBuf::from("/custom/path")));
    }

    #[test]
    fn test_parse_env_yml_rejects_malformed_yaml() {
        // Malformed YAML must return Err, not silently produce an empty config
        let content = "dependencies:\n  - numpy\n  invalid: [yaml: {{broken";
        assert!(parse_environment_yml_content(content).is_err());
    }

    #[test]
    fn blank_name_and_prefix_count_as_undeclared() {
        let config =
            parse_environment_yml_content("name: ''\nprefix: ' '\ndependencies: [numpy]\n")
                .unwrap();
        assert_eq!(config.name, None);
        assert_eq!(config.prefix, None);
    }

    #[test]
    fn host_managed_env_name_is_stable_and_distinct_per_location() {
        let temp = TempDir::new().unwrap();
        let first = temp.path().join("a/My Notebooks");
        let second = temp.path().join("b/My Notebooks");
        for dir in [&first, &second] {
            std::fs::create_dir_all(dir).unwrap();
            write_file(dir, "environment.yml", "dependencies: [numpy]\n");
        }

        let name = host_managed_env_name(&first.join("environment.yml"));
        assert!(name.starts_with("my-notebooks-"), "{name}");
        assert_ne!(name, host_managed_env_name(&second.join("environment.yml")));

        write_file(&first, "environment.yml", "dependencies: [pandas]\n");
        assert_eq!(name, host_managed_env_name(&first.join("environment.yml")));
    }

    #[test]
    fn test_find_named_conda_env_not_found() {
        // A nonsense name should not be found
        assert!(find_named_conda_env("__nonexistent_env_abc123__").is_none());
    }

    #[test]
    fn test_conda_python_path() {
        let prefix = PathBuf::from("/opt/conda/envs/test");
        let python = conda_python_path(&prefix);
        #[cfg(not(target_os = "windows"))]
        assert_eq!(python, PathBuf::from("/opt/conda/envs/test/bin/python"));
        #[cfg(target_os = "windows")]
        assert_eq!(python, PathBuf::from("/opt/conda/envs/test/python.exe"));
    }

    #[test]
    fn test_conda_first_precedence_and_alternative_files() {
        let temp = TempDir::new().unwrap();
        write_file(temp.path(), "pyproject.toml", "[project]\nname = \"test\"");
        write_file(temp.path(), "pixi.toml", "[project]\nname = \"test\"");
        write_file(temp.path(), "uv.lock", "version = 1\n");
        write_file(temp.path(), "requirements.txt", "numpy\n");
        std::fs::create_dir_all(temp.path().join(".venv")).unwrap();
        write_file(
            temp.path(),
            "environment.yml",
            "name: test\ndependencies:\n  - python=3.11\n",
        );

        let default_found = detect_project_file_with_order(temp.path(), ProjectFileOrder::Default)
            .expect("default finds pyproject.toml");
        assert_eq!(default_found.kind, ProjectFileKind::PyprojectToml);
        assert!(detect_alternative_files(&default_found).is_empty());

        let conda_found = detect_project_file_with_order(temp.path(), ProjectFileOrder::CondaFirst)
            .expect("conda_first finds environment.yml");
        assert_eq!(conda_found.kind, ProjectFileKind::EnvironmentYml);
        assert_eq!(
            detect_alternative_files(&conda_found),
            vec![
                "pyproject.toml".to_string(),
                "pixi.toml".to_string(),
                "uv.lock".to_string(),
                ".venv".to_string(),
                "requirements.txt".to_string(),
            ]
        );
    }

    #[test]
    fn test_conda_first_respects_closest_directory_level() {
        let temp = TempDir::new().unwrap();
        let sub = temp.path().join("notebooks");
        std::fs::create_dir_all(&sub).unwrap();
        write_file(temp.path(), "environment.yml", "name: root-env\n");
        write_file(&sub, "pyproject.toml", "[project]\nname = \"sub\"");

        // Closer directory still wins over parent directory's environment.yml
        let found = detect_project_file_with_order(&sub, ProjectFileOrder::CondaFirst)
            .expect("closer pyproject wins");
        assert_eq!(found.kind, ProjectFileKind::PyprojectToml);
    }
}
