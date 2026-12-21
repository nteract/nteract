//! Connection handshake data structures.

use serde::{Deserialize, Serialize};
use tokio::io::{AsyncRead, AsyncWrite};

use super::env::{
    CreateNotebookEnvironmentMode, LocalEnvironmentBinding, LocalEnvironmentBindingStatus,
    PackageManager,
};
use super::framing::{self, NotebookFrameType};

/// Conda execution mode for a hosting desktop application (e.g. Kilo Desktop).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EnvironmentHostCondaMode {
    /// Standalone `runtimed`: rattler conda pool and built-in conda builds enabled.
    #[default]
    Standalone,
    /// Host-managed conda: `runtimed` disables rattler conda pool/builds and
    /// launches only pre-built prefixes, handing missing/unbuilt conda setup to the host.
    HostManaged,
}

/// Project file precedence order for a notebook directory.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EnvironmentHostProjectFileOrder {
    /// Default order: `pyproject.toml`, `pixi.toml`, `environment.yml`/`environment.yaml`.
    #[default]
    Default,
    /// Conda-first order: `environment.yml`/`environment.yaml` before `pyproject.toml` and `pixi.toml`.
    CondaFirst,
}

/// Acknowledgement frame returned by `runtimed` after registering a
/// `Handshake::EnvironmentHost` lease.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct EnvironmentHostAck {
    pub ok: bool,
}

/// Channel handshake — the first frame on every connection.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "channel", rename_all = "snake_case")]
pub enum Handshake {
    /// Pool IPC: environment take/return/status/ping.
    Pool,
    /// Automerge settings sync.
    SettingsSync,
    /// Automerge notebook sync (per-notebook room).
    ///
    /// The optional `protocol` field is accepted for version negotiation.
    /// v4 clients receive SessionControl frames. After handshake, the server
    /// sends a `ProtocolCapabilities` response before starting sync.
    NotebookSync {
        notebook_id: String,
        /// Protocol version requested by client (`v4`).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        protocol: Option<String>,
        /// When true, the daemon sends the connection bootstrap as a typed
        /// SessionControl frame instead of a standalone untyped JSON frame.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        typed_bootstrap: Option<bool>,
        /// Working directory for untitled notebooks (used for project file detection).
        /// When a notebook_id is a UUID (untitled), this provides the directory context
        /// for finding pyproject.toml, pixi.toml, or environment.yaml.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        working_dir: Option<String>,
        /// Serialized NotebookMetadataSnapshot JSON, sent with the initial handshake
        /// so the daemon can read kernelspec before auto-launching a kernel.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        initial_metadata: Option<String>,
        /// Self-declared operator suffix for the authenticated actor label.
        /// The room host owns the principal prefix and returns the assembled
        /// `<principal>/<operator>` label in `ProtocolCapabilities`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        operator: Option<String>,
    },
    /// Open an existing notebook file. Daemon loads from disk, derives notebook_id.
    ///
    /// The daemon returns `NotebookConnectionInfo` before starting sync.
    /// After that, the connection becomes a normal notebook sync connection.
    OpenNotebook {
        /// Path to the .ipynb file.
        path: String,
        /// When true, the daemon sends `NotebookConnectionInfo` as a typed
        /// SessionControl frame instead of a standalone untyped JSON frame.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        typed_bootstrap: Option<bool>,
        /// Self-declared operator suffix for the authenticated actor label.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        operator: Option<String>,
    },

    /// Open a hosted cloud notebook through the daemon-mediated bridge.
    ///
    /// The daemon resolves `url` against its machine-local cloud domain
    /// registry, dials the hosted room with its own credential, and serves
    /// this connection from the bridged daemon-local room. The daemon returns
    /// `NotebookConnectionInfo` (with the daemon-local room id) before
    /// starting sync; after that the connection is a normal notebook sync
    /// connection. Credentials never ride this handshake.
    OpenHostedNotebook {
        /// Hosted notebook URL, `https://<host>/n/<notebook_id>[/...]`.
        url: String,
        /// When true, the daemon sends `NotebookConnectionInfo` as a typed
        /// SessionControl frame instead of a standalone untyped JSON frame.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        typed_bootstrap: Option<bool>,
        /// Self-declared operator suffix for the authenticated actor label.
        /// The principal prefix comes from the daemon's cloud credential.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        operator: Option<String>,
    },

    /// Runtime agent handshake. Sent by the coordinator to a spawned runtime
    /// agent subprocess on its stdin. The runtime agent reads this, bootstraps
    /// its RuntimeStateDoc, and begins processing kernel requests.
    RuntimeAgent {
        /// Notebook room to attach to.
        notebook_id: String,
        /// Unique runtime agent identifier (e.g., "runtime-agent:a1b2c3d4").
        runtime_agent_id: String,
        /// Filesystem path to the shared blob store root
        /// (e.g., "~/.cache/runt/blobs/").
        blob_root: String,
    },

    /// Create a new untitled notebook. Daemon creates empty room, generates env_id.
    ///
    /// The daemon returns `NotebookConnectionInfo` before starting sync.
    /// After that, the connection becomes a normal notebook sync connection.
    ///
    /// The newtype body serializes flattened next to the `channel` tag, so
    /// the wire shape is identical to inline variant fields.
    CreateNotebook(CreateNotebookRequest),

    /// Persistent in-memory lease from a hosting desktop application (e.g. Kilo Desktop).
    ///
    /// While the stream remains open, `runtimed` applies the advertised conda
    /// mode and project file precedence order. Closing or dropping the stream
    /// ends the lease so standalone `runtimed` falls back to `"standalone"` / `"default"`.
    EnvironmentHost {
        #[serde(default)]
        conda_mode: EnvironmentHostCondaMode,
        #[serde(default)]
        project_file_order: EnvironmentHostProjectFileOrder,
    },
}

/// Request body of the `CreateNotebook` handshake.
///
/// [`CreateNotebookRequest::new`] covers the common case: a non-ephemeral
/// notebook with no seeded dependencies, a daemon-chosen notebook id, the
/// daemon's default package manager, and auto environment mode.
///
/// Field order is the wire serialization order; keep it stable.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreateNotebookRequest {
    /// Runtime type: "python" or "deno".
    pub runtime: String,
    /// Working directory for project file detection (pyproject.toml, pixi.toml, environment.yml).
    /// Used since untitled notebooks have no path to derive working_dir from.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub working_dir: Option<String>,
    /// Optional notebook_id hint for restoring an untitled notebook from a previous session.
    /// If provided and the daemon has a persisted Automerge doc for this ID, the room is
    /// reused instead of creating a fresh empty notebook. If the persisted doc doesn't exist,
    /// a new notebook is created and this ID is used as the notebook_id/env_id.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notebook_id: Option<String>,
    /// When true, the notebook exists only in memory; no .automerge is persisted to disk.
    /// Defaults to false (backward compat). MCP agents use true for scratch compute.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ephemeral: Option<bool>,
    /// Package manager preference: uv, conda, or pixi.
    /// When set, the daemon creates only this manager's metadata section.
    /// When None, the daemon uses its default_python_env setting.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub package_manager: Option<PackageManager>,
    /// Environment inheritance mode: auto, project, or notebook.
    /// Defaults to auto.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub environment_mode: Option<CreateNotebookEnvironmentMode>,
    /// Dependencies to seed into notebook metadata before auto-launch.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub dependencies: Vec<String>,
    /// When true, the daemon sends `NotebookConnectionInfo` as a typed
    /// SessionControl frame instead of a standalone untyped JSON frame.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub typed_bootstrap: Option<bool>,
    /// Self-declared operator suffix for the authenticated actor label.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub operator: Option<String>,
    /// Existing environment prefix to use instead of the prewarmed fallback.
    /// Older daemons ignore it; they also omit
    /// [`ProtocolCapabilities::local_environment`] from the reply.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_environment: Option<LocalEnvironmentBinding>,
}

impl CreateNotebookRequest {
    /// Request for `runtime` with every optional field unset: non-ephemeral,
    /// no seeded dependencies, daemon-chosen notebook id, daemon-default
    /// package manager, auto environment mode.
    pub fn new(runtime: impl Into<String>) -> Self {
        Self {
            runtime: runtime.into(),
            working_dir: None,
            notebook_id: None,
            ephemeral: None,
            package_manager: None,
            environment_mode: None,
            dependencies: Vec::new(),
            typed_bootstrap: None,
            operator: None,
            local_environment: None,
        }
    }
}

pub const PROTOCOL_V4: &str = "v4";

/// Numeric protocol version for version negotiation.
/// Increment this when making breaking protocol changes.
///
/// `u8` because that is the wire width: the connection preamble carries the
/// version in a single byte (WP-7). JSON surfaces that want a wider integer
/// widen with `u32::from(PROTOCOL_VERSION)` at the call site — the constant
/// itself cannot silently exceed what the preamble can express.
///
/// Protocol v4 removes legacy environment-sync request/response variants and
/// is not wire-compatible with v3 clients.
pub const PROTOCOL_VERSION: u8 = 4;

/// Server response indicating protocol capabilities.
///
/// Sent immediately after handshake, before starting sync.
/// Used by the `NotebookSync` handshake variant.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ProtocolCapabilities {
    /// Protocol version string (currently always "v4").
    pub protocol: String,
    /// Numeric protocol version for explicit version checking.
    /// Clients can compare this against their expected version.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub protocol_version: Option<u32>,
    /// Daemon version string (e.g., "2.0.0+abc123").
    /// Useful for debugging version mismatches.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub daemon_version: Option<String>,
    /// Blob upload support advertised by the daemon.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub put_blob: Option<PutBlobCapability>,
    /// Supports the request-correlated NotebookDoc acceptance receipt.
    /// Missing on older daemons; clients must not send the new request then.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub notebook_sync_receipt: bool,
    /// Optional local Conda selection commands. Absent on older daemons.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub local_environment_selection: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub installed_kernelspecs: bool,
    /// Authenticated actor label that the client should use for Automerge
    /// changes on this connection, formatted as `<principal>/<operator>`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub actor_label: Option<String>,
    /// Server-enforced connection scope. This is informational for clients;
    /// room hosts still enforce scope server-side.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connection_scope: Option<String>,
    /// Daemon-authoritative CommentsDoc identity for this notebook room.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub comments_doc_id: Option<String>,
    /// Daemon-authoritative notebook reference stored inside the CommentsDoc.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub comments_notebook_ref: Option<serde_json::Value>,
    /// Keyed document kinds this room routes over `KeyedDocSync` (0x0b).
    /// Missing on older daemons, which means none. Clients send 0x0b only for
    /// listed kinds.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub keyed_doc_kinds: Vec<String>,
    /// Verdict on the `CreateNotebook` request's `local_environment`.
    /// Present only when the request carried one and the daemon understood it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_environment: Option<LocalEnvironmentBindingStatus>,
}

impl ProtocolCapabilities {
    pub fn v4(daemon_version: Option<String>) -> Self {
        let put_blob_limits =
            notebook_wire::frame_size_limits(notebook_wire::frame_types::PUT_BLOB);

        Self {
            protocol: PROTOCOL_V4.to_string(),
            protocol_version: Some(PROTOCOL_VERSION.into()),
            daemon_version,
            put_blob: Some(PutBlobCapability {
                version: 1,
                single_frame_max: put_blob_limits.cap as u64,
                multipart: true,
                ephemeral_supported: true,
            }),
            notebook_sync_receipt: true,
            local_environment_selection: true,
            installed_kernelspecs: true,
            actor_label: None,
            connection_scope: None,
            comments_doc_id: None,
            comments_notebook_ref: None,
            // Per room: each connection builder adds the kinds its room routes.
            keyed_doc_kinds: Vec::new(),
            local_environment: None,
        }
    }

    /// Report the verdict on a `CreateNotebook` local environment binding.
    pub fn with_local_environment(mut self, status: Option<LocalEnvironmentBindingStatus>) -> Self {
        self.local_environment = status;
        self
    }

    /// Advertise the keyed document kinds this room routes.
    pub fn with_keyed_doc_kinds(mut self, kinds: Vec<String>) -> Self {
        self.keyed_doc_kinds = kinds;
        self
    }

    pub fn supports_doc_kind(&self, kind: &str) -> bool {
        self.keyed_doc_kinds.iter().any(|k| k == kind)
    }

    /// Attach authenticated identity metadata to this capability response.
    pub fn with_identity(
        mut self,
        actor_label: impl Into<String>,
        connection_scope: impl Into<String>,
    ) -> Self {
        self.actor_label = Some(actor_label.into());
        self.connection_scope = Some(connection_scope.into());
        self
    }

    /// Attach the daemon-authoritative CommentsDoc identity for this room.
    pub fn with_comments_doc_id(mut self, comments_doc_id: Option<String>) -> Self {
        self.comments_doc_id = comments_doc_id;
        self
    }

    /// Attach the daemon-authoritative CommentsDoc identity and notebook ref.
    pub fn with_comments_doc_identity(
        mut self,
        comments_doc_id: Option<String>,
        comments_notebook_ref: Option<serde_json::Value>,
    ) -> Self {
        self.comments_doc_id = comments_doc_id;
        self.comments_notebook_ref = comments_notebook_ref;
        self
    }
}

/// PutBlob transport capability advertised during notebook connection setup.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PutBlobCapability {
    /// Capability schema version.
    pub version: u32,
    /// Maximum body size accepted for a single PutBlob frame.
    pub single_frame_max: u64,
    /// Whether multipart uploads are supported.
    pub multipart: bool,
    /// Whether `PutBlobHeader::Put.durability = "ephemeral"` is supported.
    #[serde(default)]
    pub ephemeral_supported: bool,
}

/// Server response for `OpenNotebook` and `CreateNotebook` handshakes.
///
/// Sent immediately after handshake, before starting sync.
/// Contains notebook_id derived by the daemon (from path or generated env_id).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NotebookConnectionInfo {
    /// Shared protocol and capability metadata.
    #[serde(flatten)]
    pub capabilities: ProtocolCapabilities,
    /// Notebook identifier derived by the daemon.
    /// For existing files: canonical path.
    /// For new notebooks: generated UUID (env_id).
    pub notebook_id: String,
    /// Number of cells in the notebook (for progress indication).
    pub cell_count: usize,
    /// True if the notebook has untrusted dependencies requiring user approval.
    pub needs_trust_approval: bool,
    /// Error message if the notebook could not be opened/created.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// Whether this notebook is ephemeral (in-memory only, no persistence).
    #[serde(default)]
    pub ephemeral: bool,
    /// On-disk path when the room is file-backed. Populated by `CreateNotebook`
    /// when `notebook_id_hint` resolves to a room that already has a path.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notebook_path: Option<String>,
}

/// Typed bootstrap payload carried on `NotebookFrameType::SessionControl`.
///
/// Unix streams still need length-prefix framing, but relay-style clients can
/// opt into this envelope so all post-handshake connection metadata rides the
/// same typed-frame channel used by WebSocket transports.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ConnectionBootstrap {
    ProtocolCapabilities {
        #[serde(flatten)]
        capabilities: ProtocolCapabilities,
    },
    NotebookConnectionInfo {
        #[serde(flatten)]
        info: NotebookConnectionInfo,
    },
}

impl ConnectionBootstrap {
    pub fn protocol_capabilities(capabilities: ProtocolCapabilities) -> Self {
        Self::ProtocolCapabilities { capabilities }
    }

    pub fn notebook_connection_info(info: NotebookConnectionInfo) -> Self {
        Self::NotebookConnectionInfo { info }
    }
}

/// Send a typed connection bootstrap frame.
pub async fn send_typed_bootstrap_frame<W: AsyncWrite + Unpin>(
    writer: &mut W,
    bootstrap: &ConnectionBootstrap,
) -> anyhow::Result<()> {
    framing::send_typed_json_frame(writer, NotebookFrameType::SessionControl, bootstrap).await
}

/// Receive and parse a typed connection bootstrap frame.
pub async fn recv_typed_bootstrap_frame<R: AsyncRead + Unpin>(
    reader: &mut R,
) -> anyhow::Result<Option<ConnectionBootstrap>> {
    let Some(frame) = framing::recv_typed_frame(reader).await? else {
        return Ok(None);
    };

    if frame.frame_type != NotebookFrameType::SessionControl {
        anyhow::bail!(
            "expected SessionControl bootstrap frame, got {:?}",
            frame.frame_type
        );
    }

    let bootstrap = serde_json::from_slice(&frame.payload)?;
    Ok(Some(bootstrap))
}
