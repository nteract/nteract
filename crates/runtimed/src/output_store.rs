//! Output store: manifests, ContentRef, and blob storage for notebook outputs.
//!
//! ## Design
//!
//! Output manifests are inlined directly into the RuntimeStateDoc CRDT as
//! structured Automerge Maps. Content within those manifests is referenced
//! via [`ContentRef`] — small text content (< 1KB) is inlined directly in
//! the manifest, while larger content and all binary data is stored in the
//! blob store.
//!
//! ## Text vs Binary Content
//!
//! Content is classified by MIME type via [`is_binary_mime()`]:
//!
//! **Text** (`text/*`, `application/json`, `image/svg+xml`, `+json`, `+xml`):
//! - Inlined if < 1KB, otherwise stored in the blob store
//! - Resolved via [`ContentRef::resolve()`] → `String`
//!
//! **Binary** (`image/png`, `image/jpeg`, `audio/*`, `video/*`, most `application/*`):
//! - Jupyter sends these as base64 on the wire; we **decode before storing**
//! - Always stored as blobs (never inlined, regardless of size)
//! - The blob store holds actual binary bytes (real PNG, JPEG, etc.)
//! - Resolved via [`ContentRef::resolve_binary_as_base64()`] for the .ipynb
//!   save path, or as `http://` blob URLs on the frontend
//!
//! **Important:** `image/svg+xml` is TEXT, not binary. Jupyter sends SVG as
//! plain XML strings, not base64.
//!
//! ## The `is_binary_mime` Contract
//!
//! MIME classification has one canonical home: [`notebook_doc::mime`]. All
//! Rust crates in the workspace (`runtimed`, `runtimed-client`,
//! `runtimed-wasm`) import `is_binary_mime()`, `mime_kind()`, and `MimeKind`
//! from that module — there are no per-crate copies to keep in sync. The
//! frontend no longer classifies MIMEs at all; WASM resolves `ContentRef`s
//! to `Inline`/`Url`/`Blob` variants directly.
//!
//! If you change the classification, change it in `notebook-doc/src/mime.rs`.
//!
//! ## Key Types
//!
//! - [`ContentRef`]: inline string or blob hash — the MIME type determines
//!   whether to read as text or binary
//! - [`OutputManifest`]: Jupyter output with `ContentRef` fields
//! - [`create_manifest()`]: nbformat JSON → `OutputManifest` (decodes binary, stores blobs)
//! - [`resolve_manifest()`]: `&OutputManifest` → nbformat JSON (re-encodes binary to base64)

use std::collections::HashMap;
use std::io;

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use notebook_doc::mime::{
    is_binary_mime, ARROW_STREAM_MANIFEST_MIME, ARROW_STREAM_MIME, BLOB_REF_MIME,
};

use crate::blob_store::BlobStore;
use crate::output_redaction::OutputRedactor;

const MARKDOWN_PROJECTION_MIME: &str = "application/vnd.nteract.markdown+json";

/// MIME types whose `ContentRef::Blob` outputs are externalized as
/// [`BLOB_REF_MIME`] entries in saved `.ipynb` files instead of being
/// re-inlined as base64.
///
/// Tightly scoped on purpose. Images / PDFs / HTML keep their existing
/// base64-inline behavior regardless of size — those are well-understood
/// in `.ipynb` files and have no vanilla-Jupyter fallback path if we
/// replaced them. We only externalize MIMEs that:
///
/// 1. Are nteract-specific and have a reasonable fallback elsewhere in the
///    bundle (table payloads ship alongside `text/html` / `text/plain`).
/// 2. Would otherwise blow up `.ipynb` size catastrophically (table exports can
///    hit tens or hundreds of MiB).
///
/// Because this whitelist holds at most one entry per output bundle in
/// practice (dx emits exactly one table ref per display), we can write
/// the ref as a single `{hash, content_type, size}` object under the
/// [`BLOB_REF_MIME`] key. nbformat's schema wouldn't accept an array
/// there, so producers should not emit multiple whitelisted binary table
/// payloads in the same output bundle.
///
/// Order matters: when an output bundle carries multiple whitelisted payloads,
/// the first match wins the single [`BLOB_REF_MIME`] slot.
const REF_MIME_SAVE_WHITELIST: &[&str] = &[
    "application/vnd.apache.arrow.stream",
    "application/vnd.apache.parquet",
];

/// Default inlining threshold: 1 KB.
///
/// Text content smaller than this is inlined in the manifest (and thus in the
/// CRDT). Content equal to or larger than this is stored in the blob store.
/// Binary content always goes to the blob store regardless of size.
pub const DEFAULT_INLINE_THRESHOLD: usize = 1024;

/// A reference to content that may be inlined or stored in the blob store.
///
/// Serializes as an untagged enum:
/// - `{"inline": "..."}` — content is inlined
/// - `{"blob": "hash...", "size": 12345}` — content is in blob store
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ContentRef {
    /// Content is inlined in the manifest.
    Inline { inline: String },
    /// Content is stored in the blob store.
    Blob { blob: String, size: u64 },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct OutputBlobRef {
    pub(crate) hash: String,
    pub(crate) size: u64,
    pub(crate) media_type: String,
}

impl ContentRef {
    /// Create a ContentRef from data, applying the inlining threshold.
    ///
    /// If the data is smaller than the threshold, it's inlined.
    /// Otherwise, it's stored in the blob store.
    pub async fn from_data(
        data: &str,
        media_type: &str,
        blob_store: &BlobStore,
        threshold: usize,
    ) -> io::Result<Self> {
        if data.len() < threshold {
            Ok(ContentRef::Inline {
                inline: data.to_string(),
            })
        } else {
            let hash = blob_store.put(data.as_bytes(), media_type).await?;
            Ok(ContentRef::Blob {
                blob: hash,
                size: data.len() as u64,
            })
        }
    }

    /// Resolve a ContentRef to its string content.
    ///
    /// For inline content, returns the content directly.
    /// For blob content, fetches from the blob store.
    pub async fn resolve(&self, blob_store: &BlobStore) -> io::Result<String> {
        match self {
            ContentRef::Inline { inline } => Ok(inline.clone()),
            ContentRef::Blob { blob, .. } => {
                let data = blob_store.get(blob).await?.ok_or_else(|| {
                    io::Error::new(io::ErrorKind::NotFound, format!("blob not found: {}", blob))
                })?;
                String::from_utf8(data).map_err(|e| {
                    io::Error::new(io::ErrorKind::InvalidData, format!("invalid UTF-8: {}", e))
                })
            }
        }
    }

    /// Returns true if the content is inlined.
    pub fn is_inline(&self) -> bool {
        matches!(self, ContentRef::Inline { .. })
    }

    /// Create a ContentRef from raw binary data, always using the blob store.
    ///
    /// Binary content (images, Arrow IPC, etc.) skips the inline threshold
    /// and is always stored as a blob. The raw bytes are stored directly —
    /// no base64 encoding — so the blob store holds the actual binary content
    /// and the HTTP server can serve it with the correct Content-Type.
    pub async fn from_binary(
        data: &[u8],
        media_type: &str,
        blob_store: &BlobStore,
    ) -> io::Result<Self> {
        let hash = blob_store.put(data, media_type).await?;
        Ok(ContentRef::Blob {
            blob: hash,
            size: data.len() as u64,
        })
    }

    /// Build a [`ContentRef::Blob`] from a hash already present in the
    /// blob store (e.g. just written by [`preflight_ref_buffers`]).
    pub fn from_hash(hash: String, size: u64) -> Self {
        ContentRef::Blob { blob: hash, size }
    }

    /// Resolve a ContentRef that holds binary content, returning base64.
    ///
    /// For inline content, returns the string as-is (it's already base64
    /// from the Jupyter wire protocol, kept inline for small images).
    /// For blob content, reads the raw bytes and base64-encodes them.
    ///
    /// Used by `resolve_data_bundle` for binary MIME types to reconstruct
    /// the Jupyter nbformat representation (base64 strings for images).
    pub async fn resolve_binary_as_base64(&self, blob_store: &BlobStore) -> io::Result<String> {
        match self {
            ContentRef::Inline { inline } => Ok(inline.clone()),
            ContentRef::Blob { blob, .. } => {
                let data = blob_store.get(blob).await?.ok_or_else(|| {
                    io::Error::new(io::ErrorKind::NotFound, format!("blob not found: {}", blob))
                })?;
                Ok(base64::engine::general_purpose::STANDARD.encode(&data))
            }
        }
    }
}

// =============================================================================
// Output manifest types
// =============================================================================

/// Transient data for display outputs (e.g., display_id for UpdateDisplayData).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct TransientData {
    /// Display ID for UpdateDisplayData support.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_id: Option<String>,
}

impl TransientData {
    /// Returns true if transient data is empty (no display_id).
    pub fn is_empty(&self) -> bool {
        self.display_id.is_none()
    }
}

/// Manifest for display_data and execute_result outputs.
///
/// These are the most common output types, containing MIME-typed data bundles.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DisplayDataManifest {
    /// Output type: "display_data" or "execute_result"
    pub output_type: String,
    /// MIME type -> content reference
    pub data: HashMap<String, ContentRef>,
    /// MIME type -> metadata (unchanged from Jupyter)
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub metadata: HashMap<String, Value>,
    /// Execution count (only for execute_result)
    #[serde(skip_serializing_if = "Option::is_none")]
    pub execution_count: Option<i32>,
}

/// Maximum head/tail size per side in bytes.
// Size/line caps for the head+tail preview we stamp on blob-spilled
// manifests. Sized so typical cell outputs (df.head, model.summary,
// short training logs) fit entirely under the cap — when the cap is
// tight, agents reading `get_cell`/`execute_cell` responses get a
// head/tail/elision marker instead of real output, and many agents
// don't follow the blob URL. Genuine multi-MB dumps (full training
// runs, scraped pages) still spill. Callers that need the full blob
// content can request it explicitly via `get_cell(full_output=true)`.
const PREVIEW_BYTE_CAP: usize = 8 * 1024;
/// Maximum head/tail size per side in lines.
const PREVIEW_LINE_CAP: usize = 200;

/// LLM-friendly summary of a spilled stream text blob. Populated at
/// manifest-creation time so readers never need to fetch the blob just
/// to describe it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StreamPreview {
    pub head: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub tail: String,
    pub total_bytes: u64,
    pub total_lines: u64,
}

impl StreamPreview {
    pub fn from_text(text: &str) -> Self {
        let total_bytes = text.len() as u64;
        let total_lines = text.lines().count() as u64;
        let head = take_head(text, PREVIEW_LINE_CAP, PREVIEW_BYTE_CAP);
        // Tail is drawn from the text *after* head coverage so the two are
        // always disjoint. Without this, a medium stream (e.g. 50 lines)
        // produces head=lines 0..40 and tail=lines 10..50, overlapping by
        // 30 lines and making `elided_lines` underflow to 0 downstream.
        let remainder = &text[head.len()..];
        let tail = if remainder.is_empty() {
            String::new()
        } else {
            take_tail(remainder, PREVIEW_LINE_CAP, PREVIEW_BYTE_CAP)
        };
        Self {
            head,
            tail,
            total_bytes,
            total_lines,
        }
    }
}

/// LLM-friendly summary of a spilled traceback blob.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ErrorPreview {
    pub last_frame: String,
    pub total_bytes: u64,
    pub frames: u32,
}

impl ErrorPreview {
    pub fn from_traceback_value(tb: &Value) -> Self {
        let frames_arr: Vec<&str> = tb
            .as_array()
            .map(|a| a.iter().filter_map(|v| v.as_str()).collect())
            .unwrap_or_default();
        let frames = frames_arr.len() as u32;
        let total_bytes = serde_json::to_string(tb)
            .map(|s| s.len() as u64)
            .unwrap_or(0);
        let raw_last = frames_arr
            .iter()
            .rev()
            .find(|s| !s.trim().is_empty())
            .copied()
            .unwrap_or("");
        let stripped = strip_ansi(raw_last);
        let last_frame = truncate_bytes(&stripped, PREVIEW_BYTE_CAP);
        Self {
            last_frame,
            total_bytes,
            frames,
        }
    }
}

fn take_head(text: &str, line_cap: usize, byte_cap: usize) -> String {
    let mut out = String::new();
    for (i, line) in text.split_inclusive('\n').enumerate() {
        if i >= line_cap {
            break;
        }
        if out.len() + line.len() > byte_cap {
            let remaining = byte_cap.saturating_sub(out.len());
            if remaining > 0 {
                out.push_str(&safe_byte_slice(line, 0, remaining));
            }
            break;
        }
        out.push_str(line);
    }
    if out.is_empty() && !text.is_empty() {
        out.push_str(&safe_byte_slice(text, 0, byte_cap));
    }
    out
}

fn take_tail(text: &str, line_cap: usize, byte_cap: usize) -> String {
    // Walk the last `line_cap` lines *backward*, accumulating full lines
    // until the next one would exceed `byte_cap`. If byte budget remains,
    // include a truncated prefix of the next-earlier line so the tail
    // always extends up to the very last line of the input.
    let lines: Vec<&str> = text.split_inclusive('\n').collect();
    let start = lines.len().saturating_sub(line_cap);
    let window = &lines[start..];

    let mut total = 0usize;
    let mut take_from = window.len();
    for i in (0..window.len()).rev() {
        let len = window[i].len();
        if total + len > byte_cap {
            break;
        }
        total += len;
        take_from = i;
    }

    let mut out = String::new();
    if take_from > 0 && total < byte_cap {
        let remaining = byte_cap - total;
        let line = window[take_from - 1];
        let start_byte = line.len().saturating_sub(remaining);
        out.push_str(&safe_byte_slice(line, start_byte, line.len()));
    }
    for line in &window[take_from..] {
        out.push_str(line);
    }

    // Pathological case: a single line larger than byte_cap. Fall back to
    // the final byte_cap bytes of the text itself so the tail still shows
    // the newest content rather than being empty.
    if out.is_empty() && !text.is_empty() {
        let start_byte = text.len().saturating_sub(byte_cap);
        out.push_str(&safe_byte_slice(text, start_byte, text.len()));
    }
    out
}

fn safe_byte_slice(s: &str, start: usize, end: usize) -> String {
    let mut lo = start.min(s.len());
    while lo > 0 && !s.is_char_boundary(lo) {
        lo -= 1;
    }
    let mut hi = end.min(s.len());
    while hi < s.len() && !s.is_char_boundary(hi) {
        hi += 1;
    }
    s[lo..hi].to_string()
}

fn truncate_bytes(s: &str, cap: usize) -> String {
    if s.len() <= cap {
        return s.to_string();
    }
    safe_byte_slice(s, 0, cap)
}

/// ANSI escape code stripper. Mirrors `runt-mcp::formatting::strip_ansi`.
fn strip_ansi(text: &str) -> String {
    use std::sync::LazyLock;
    static ANSI_RE: LazyLock<regex::Regex> = LazyLock::new(|| {
        #[allow(clippy::expect_used)]
        regex::Regex::new(r"\x1b\[[0-9;]*[A-Za-z]|\x1b\].*?\x07|\x1b\(B").expect("valid ANSI regex")
    });
    ANSI_RE.replace_all(text, "").to_string()
}

/// Manifest for stream outputs (stdout/stderr).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StreamManifest {
    /// Output type: always "stream"
    pub output_type: String,
    /// Stream name: "stdout" or "stderr"
    pub name: String,
    /// Stream text content
    pub text: ContentRef,
}

/// Manifest for error outputs.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ErrorManifest {
    /// Output type: always "error"
    pub output_type: String,
    /// Exception class name
    pub ename: String,
    /// Exception value/message
    pub evalue: String,
    /// Traceback lines (JSON array as string)
    pub traceback: ContentRef,
}

/// A unified output manifest enum for serialization.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "output_type")]
pub enum OutputManifest {
    #[serde(rename = "display_data")]
    DisplayData {
        #[serde(default)]
        output_id: String,
        data: HashMap<String, ContentRef>,
        #[serde(default, skip_serializing_if = "HashMap::is_empty")]
        metadata: HashMap<String, Value>,
        #[serde(default, skip_serializing_if = "TransientData::is_empty")]
        transient: TransientData,
    },
    #[serde(rename = "execute_result")]
    ExecuteResult {
        #[serde(default)]
        output_id: String,
        data: HashMap<String, ContentRef>,
        #[serde(default, skip_serializing_if = "HashMap::is_empty")]
        metadata: HashMap<String, Value>,
        execution_count: Option<i32>,
        #[serde(default, skip_serializing_if = "TransientData::is_empty")]
        transient: TransientData,
    },
    #[serde(rename = "stream")]
    Stream {
        #[serde(default)]
        output_id: String,
        name: String,
        text: ContentRef,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        llm_preview: Option<StreamPreview>,
    },
    #[serde(rename = "error")]
    Error {
        #[serde(default)]
        output_id: String,
        ename: String,
        evalue: String,
        traceback: ContentRef,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        llm_preview: Option<ErrorPreview>,
        /// Rich traceback sibling — the structured payload the frontend's
        /// `TracebackOutput` renders. Present when this error arrived
        /// with [`user_error::TRACEBACK_MIME`] from the launcher, OR was
        /// synthesized on load via the ANSI parser. In-memory only; not
        /// serialized to `.ipynb` (see `resolve_manifest`).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        rich: Option<ContentRef>,
    },
}

impl OutputManifest {
    /// Serialize the manifest to a JSON Value (for writing into the CRDT).
    #[allow(clippy::expect_used)]
    pub fn to_json(&self) -> serde_json::Value {
        serde_json::to_value(self).expect("OutputManifest should always serialize to JSON")
    }

    /// Return a reference to the `output_id` field.
    pub fn output_id(&self) -> &str {
        match self {
            OutputManifest::DisplayData { output_id, .. }
            | OutputManifest::ExecuteResult { output_id, .. }
            | OutputManifest::Stream { output_id, .. }
            | OutputManifest::Error { output_id, .. } => output_id,
        }
    }

    /// Mint a new UUIDv4 `output_id` if the current one is empty.
    /// Used during legacy-output migration.
    pub fn ensure_output_id(&mut self) {
        let id = match self {
            OutputManifest::DisplayData { output_id, .. }
            | OutputManifest::ExecuteResult { output_id, .. }
            | OutputManifest::Stream { output_id, .. }
            | OutputManifest::Error { output_id, .. } => output_id,
        };
        if id.is_empty() {
            *id = uuid::Uuid::new_v4().to_string();
        }
    }

    pub(crate) async fn blob_refs(&self, blob_store: &BlobStore) -> io::Result<Vec<OutputBlobRef>> {
        let mut refs = Vec::new();
        match self {
            OutputManifest::DisplayData { data, .. }
            | OutputManifest::ExecuteResult { data, .. } => {
                for (media_type, content_ref) in data {
                    push_blob_ref(&mut refs, content_ref, media_type);
                }
                if let Some(arrow_manifest) = data.get(ARROW_STREAM_MANIFEST_MIME) {
                    let content = arrow_manifest.resolve(blob_store).await?;
                    let manifest = serde_json::from_str(&content).map_err(|error| {
                        io::Error::new(
                            io::ErrorKind::InvalidData,
                            format!("failed to parse Arrow stream manifest: {error}"),
                        )
                    })?;
                    collect_arrow_manifest_blob_refs(&manifest, blob_store, &mut refs).await?;
                }
            }
            OutputManifest::Stream { text, .. } => {
                push_blob_ref(&mut refs, text, "text/plain");
            }
            OutputManifest::Error {
                traceback, rich, ..
            } => {
                push_blob_ref(&mut refs, traceback, "application/json");
                if let Some(rich) = rich {
                    push_blob_ref(&mut refs, rich, "application/json");
                }
            }
        }
        Ok(refs)
    }
}

fn push_blob_ref(refs: &mut Vec<OutputBlobRef>, content_ref: &ContentRef, media_type: &str) {
    if let ContentRef::Blob { blob, size } = content_ref {
        refs.push(OutputBlobRef {
            hash: blob.clone(),
            size: *size,
            media_type: media_type.to_string(),
        });
    }
}

async fn collect_arrow_manifest_blob_refs(
    manifest: &Value,
    blob_store: &BlobStore,
    refs: &mut Vec<OutputBlobRef>,
) -> io::Result<()> {
    let fallback_media_type = manifest
        .get("content_type")
        .and_then(Value::as_str)
        .unwrap_or(ARROW_STREAM_MIME);

    if let Some(chunks) = manifest.get("chunks").and_then(Value::as_array) {
        for chunk in chunks {
            push_arrow_manifest_blob_ref(refs, chunk, fallback_media_type, blob_store).await?;
        }
    }
    if let Some(blobs) = manifest.get("blobs").and_then(Value::as_array) {
        for blob in blobs {
            push_arrow_manifest_blob_ref(refs, blob, fallback_media_type, blob_store).await?;
        }
    }
    if let Some(coalesced) = manifest.get("coalesced") {
        push_arrow_manifest_blob_ref(refs, coalesced, fallback_media_type, blob_store).await?;
        if let Some(segments) = coalesced.get("segments").and_then(Value::as_array) {
            for segment in segments {
                push_arrow_manifest_blob_ref(refs, segment, fallback_media_type, blob_store)
                    .await?;
            }
        }
    }

    Ok(())
}

async fn push_arrow_manifest_blob_ref(
    refs: &mut Vec<OutputBlobRef>,
    value: &Value,
    fallback_media_type: &str,
    blob_store: &BlobStore,
) -> io::Result<()> {
    let Some(hash) = value
        .get("hash")
        .or_else(|| value.get("blob"))
        .and_then(Value::as_str)
    else {
        return Ok(());
    };

    let meta = if value.get("size").and_then(Value::as_u64).is_some()
        && value
            .get("media_type")
            .or_else(|| value.get("content_type"))
            .and_then(Value::as_str)
            .is_some()
    {
        None
    } else {
        blob_store.get_meta(hash).await?
    };
    let size = value
        .get("size")
        .and_then(Value::as_u64)
        .or_else(|| meta.as_ref().map(|meta| meta.size))
        .ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::NotFound,
                format!("Arrow stream blob metadata not found: {hash}"),
            )
        })?;
    let media_type = value
        .get("media_type")
        .or_else(|| value.get("content_type"))
        .and_then(Value::as_str)
        .map(str::to_string)
        .or_else(|| meta.as_ref().map(|meta| meta.media_type.clone()))
        .unwrap_or_else(|| fallback_media_type.to_string());

    refs.push(OutputBlobRef {
        hash: hash.to_string(),
        size,
        media_type,
    });
    Ok(())
}

// =============================================================================
// Manifest creation and resolution
// =============================================================================

/// Create an output manifest from a raw Jupyter output JSON value.
///
/// Applies the inlining threshold to text data fields:
/// - Text data smaller than the threshold is inlined
/// - Text data larger than the threshold is stored in the blob store
/// - Binary data is always stored in the blob store
///
/// This path does not redact environment values. Live kernel outputs must use
/// [`create_manifest_with_redactor`] so text is scrubbed before anything is
/// written into the runtime state document or blob store.
///
/// Returns the manifest struct directly. Use `OutputManifest::to_json()` to
/// serialize it for writing into the CRDT.
pub async fn create_manifest(
    output: &Value,
    blob_store: &BlobStore,
    threshold: usize,
) -> io::Result<OutputManifest> {
    create_manifest_inner(output, blob_store, threshold).await
}

/// Create an output manifest after redacting textual environment values.
pub(crate) async fn create_manifest_with_redactor(
    output: &Value,
    blob_store: &BlobStore,
    threshold: usize,
    redactor: &OutputRedactor,
) -> io::Result<OutputManifest> {
    if redactor.is_enabled() {
        let redacted = redactor.redact_output_value(output);
        create_manifest_inner(&redacted, blob_store, threshold).await
    } else {
        create_manifest_inner(output, blob_store, threshold).await
    }
}

async fn create_manifest_inner(
    output: &Value,
    blob_store: &BlobStore,
    threshold: usize,
) -> io::Result<OutputManifest> {
    let output_type = output
        .get("output_type")
        .and_then(|v| v.as_str())
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "missing output_type"))?;

    let existing_output_id = output
        .get("output_id")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());

    // Rich-MIME promotion. A display_data or execute_result carrying
    // `application/vnd.nteract.traceback+json` IS an error — the
    // launcher short-circuits `_showtraceback` to emit it this way. Keep
    // the CRDT shape aligned with the nbformat semantic by building an
    // `OutputManifest::Error` directly, with the rich payload carried
    // as a sibling `ContentRef`. On save, `resolve_manifest` emits the
    // classic nbformat shape and drops the sibling — .ipynb stays
    // standards-clean.
    if matches!(output_type, "display_data" | "execute_result") {
        if let Some(ue) = crate::user_error::UserErrorOutput::from_nbformat(output) {
            let (ename, evalue, traceback_strings) = ue.to_classic();
            let rich_payload = match &ue {
                crate::user_error::UserErrorOutput::Rich(rt) => Some(rt.as_ref().clone()),
                _ => None,
            };
            let manifest = build_error_manifest(
                existing_output_id,
                ename,
                evalue,
                traceback_strings,
                rich_payload,
                blob_store,
                threshold,
            )
            .await?;
            return Ok(manifest);
        }
    }

    let manifest = match output_type {
        "display_data" => {
            let data = convert_data_bundle(output.get("data"), blob_store, threshold).await?;
            let metadata =
                extract_metadata_with_blob_ref_hints(output.get("metadata"), output.get("data"));
            let transient = extract_transient(output.get("transient"));
            OutputManifest::DisplayData {
                output_id: existing_output_id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string()),
                data,
                metadata,
                transient,
            }
        }
        "execute_result" => {
            let data = convert_data_bundle(output.get("data"), blob_store, threshold).await?;
            let metadata =
                extract_metadata_with_blob_ref_hints(output.get("metadata"), output.get("data"));
            let transient = extract_transient(output.get("transient"));
            let execution_count = output
                .get("execution_count")
                .and_then(|v| v.as_i64())
                .map(|n| n as i32);
            OutputManifest::ExecuteResult {
                output_id: existing_output_id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string()),
                data,
                metadata,
                execution_count,
                transient,
            }
        }
        "stream" => {
            let name = output
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or("stdout")
                .to_string();
            let text_value = output
                .get("text")
                .cloned()
                .unwrap_or(Value::String(String::new()));
            let text_str = normalize_text(&text_value);
            let text =
                ContentRef::from_data(&text_str, "text/plain", blob_store, threshold).await?;
            let llm_preview = match &text {
                ContentRef::Blob { .. } => Some(StreamPreview::from_text(&text_str)),
                ContentRef::Inline { .. } => None,
            };
            OutputManifest::Stream {
                output_id: existing_output_id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string()),
                name,
                text,
                llm_preview,
            }
        }
        "error" => {
            // Go through UserErrorOutput so we can synthesize a rich
            // sibling from the ANSI traceback when loading classic
            // `.ipynb` error outputs. Missing ename/evalue fall through
            // as empty strings (matches the previous behavior).
            let ue = crate::user_error::UserErrorOutput::from_nbformat(output);
            let (ename, evalue, traceback_strings, rich_payload) = match ue {
                Some(u) => {
                    let rich = u.to_rich();
                    let (e, v, tb) = u.to_classic();
                    (e, v, tb, rich)
                }
                None => (
                    output
                        .get("ename")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string(),
                    output
                        .get("evalue")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string(),
                    output
                        .get("traceback")
                        .and_then(|v| v.as_array())
                        .map(|arr| {
                            arr.iter()
                                .filter_map(|v| v.as_str().map(str::to_string))
                                .collect()
                        })
                        .unwrap_or_default(),
                    None,
                ),
            };
            build_error_manifest(
                existing_output_id,
                ename,
                evalue,
                traceback_strings,
                rich_payload,
                blob_store,
                threshold,
            )
            .await?
        }
        _ => {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("unknown output_type: {}", output_type),
            ))
        }
    };

    Ok(manifest)
}

/// Build an `OutputManifest::Error` from the canonical fields.
///
/// Used by `create_manifest` for both the classic error branch and the
/// rich-MIME-promoted display_data/execute_result case. Centralizes:
/// - the traceback-as-JSON-array ContentRef encoding,
/// - llm_preview synthesis for blob'd tracebacks, and
/// - the optional rich sibling encoding.
async fn build_error_manifest(
    existing_output_id: Option<String>,
    ename: String,
    evalue: String,
    traceback_strings: Vec<String>,
    rich_payload: Option<crate::user_error::RichTraceback>,
    blob_store: &BlobStore,
    threshold: usize,
) -> io::Result<OutputManifest> {
    let traceback_value = Value::Array(
        traceback_strings
            .iter()
            .map(|s| Value::String(s.clone()))
            .collect(),
    );
    let traceback_json = serde_json::to_string(&traceback_value)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
    let traceback =
        ContentRef::from_data(&traceback_json, "application/json", blob_store, threshold).await?;
    let llm_preview = match &traceback {
        ContentRef::Blob { .. } => Some(ErrorPreview::from_traceback_value(&traceback_value)),
        ContentRef::Inline { .. } => None,
    };

    let rich = match rich_payload {
        Some(rt) => {
            let rich_json = serde_json::to_string(&rt)
                .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
            Some(
                ContentRef::from_data(
                    &rich_json,
                    crate::user_error::TRACEBACK_MIME,
                    blob_store,
                    threshold,
                )
                .await?,
            )
        }
        None => None,
    };

    Ok(OutputManifest::Error {
        output_id: existing_output_id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string()),
        ename,
        evalue,
        traceback,
        llm_preview,
        rich,
    })
}

/// Write ref-MIME buffers to the blob store before the manifest is built.
///
/// When a `display_data` / `execute_result` carries
/// [`BLOB_REF_MIME`](notebook_doc::mime::BLOB_REF_MIME) + trailing ZMQ
/// `buffers` frames, each blob-ref entry's `buffer_index` points into
/// the `buffers` list. We hash + store those bytes so the subsequent
/// [`create_manifest`] call resolves the ref against an existing blob.
///
/// Missing `buffer_index` defaults to 0. Out-of-range indices, missing
/// `hash` / `content_type`, computed-vs-declared hash mismatches, and
/// blob-store errors all log a `warn!` and skip the entry —
/// [`create_manifest`] then drops the ref because [`BlobStore::exists`]
/// fails on the declared hash.
///
/// Call from the IOPub task before [`create_manifest`].
pub async fn preflight_ref_buffers(
    nbformat: &serde_json::Value,
    buffers: &[Vec<u8>],
    blob_store: &BlobStore,
) {
    if buffers.is_empty() {
        return;
    }
    let Some(data) = nbformat.get("data").and_then(|v| v.as_object()) else {
        return;
    };
    for (mime, body) in data {
        if mime != notebook_doc::mime::BLOB_REF_MIME {
            continue;
        }
        let mut entries = Vec::new();
        if let Some(refs) = body.get("refs").and_then(|v| v.as_array()) {
            entries.extend(refs.iter());
        } else {
            entries.push(body);
        }
        for entry in entries {
            let declared_hash = entry.get("hash").and_then(|v| v.as_str()).unwrap_or("");
            let target_ct = entry
                .get("content_type")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let buf_idx = entry
                .get("buffer_index")
                .and_then(|v| v.as_u64())
                .unwrap_or(0) as usize;
            if target_ct.is_empty() || declared_hash.is_empty() {
                tracing::warn!(
                    "[dx] blob-ref MIME missing hash or content_type (skipping buffer preflight)"
                );
                continue;
            }
            let Some(buf) = buffers.get(buf_idx) else {
                tracing::warn!(
                    "[dx] blob-ref buffer_index {} out of range ({} buffers); skipping",
                    buf_idx,
                    buffers.len()
                );
                continue;
            };
            match blob_store.put(buf, target_ct).await {
                Ok(computed) => {
                    if computed != declared_hash {
                        tracing::warn!(
                            "[dx] blob-ref hash mismatch: declared={} computed={} — ContentRef will drop",
                            declared_hash,
                            computed
                        );
                    }
                }
                Err(err) => {
                    tracing::warn!("[dx] blob-ref buffer put failed: {}", err);
                }
            }
        }
    }
}

/// Get the display_id from an OutputManifest, if present.
///
/// Used by UpdateDisplayData to find the output to update.
pub fn get_display_id(manifest: &OutputManifest) -> Option<String> {
    match manifest {
        OutputManifest::DisplayData { transient, .. }
        | OutputManifest::ExecuteResult { transient, .. } => transient.display_id.clone(),
        _ => None,
    }
}

/// Update display data in a manifest with new data and metadata.
///
/// Returns the updated OutputManifest if the manifest is a display_data or execute_result
/// with matching display_id, otherwise returns None.
pub async fn update_manifest_display_data(
    manifest: &OutputManifest,
    display_id: &str,
    new_data: &serde_json::Value,
    new_metadata: &serde_json::Map<String, serde_json::Value>,
    blob_store: &BlobStore,
    threshold: usize,
) -> io::Result<Option<OutputManifest>> {
    update_manifest_display_data_inner(
        manifest,
        display_id,
        new_data,
        new_metadata,
        blob_store,
        threshold,
    )
    .await
}

/// Update display data after redacting textual environment values.
pub(crate) async fn update_manifest_display_data_with_redactor(
    manifest: &OutputManifest,
    display_id: &str,
    new_data: &serde_json::Value,
    new_metadata: &serde_json::Map<String, serde_json::Value>,
    blob_store: &BlobStore,
    threshold: usize,
    redactor: &OutputRedactor,
) -> io::Result<Option<OutputManifest>> {
    if redactor.is_enabled() {
        let redacted_data = redactor.redact_data_bundle_value(new_data);
        let redacted_metadata_value =
            redactor.redact_json_value(&Value::Object(new_metadata.clone()));
        let redacted_metadata = redacted_metadata_value
            .as_object()
            .cloned()
            .unwrap_or_default();
        update_manifest_display_data_inner(
            manifest,
            display_id,
            &redacted_data,
            &redacted_metadata,
            blob_store,
            threshold,
        )
        .await
    } else {
        update_manifest_display_data_inner(
            manifest,
            display_id,
            new_data,
            new_metadata,
            blob_store,
            threshold,
        )
        .await
    }
}

async fn update_manifest_display_data_inner(
    manifest: &OutputManifest,
    display_id: &str,
    new_data: &serde_json::Value,
    new_metadata: &serde_json::Map<String, serde_json::Value>,
    blob_store: &BlobStore,
    threshold: usize,
) -> io::Result<Option<OutputManifest>> {
    // Check if this manifest has the matching display_id
    let matches = match manifest {
        OutputManifest::DisplayData { transient, .. }
        | OutputManifest::ExecuteResult { transient, .. } => {
            transient.display_id.as_deref() == Some(display_id)
        }
        _ => false,
    };

    if !matches {
        return Ok(None);
    }

    // Create updated manifest with new data (preserves output_id). Use
    // the same `convert_data_bundle` the initial-display path uses so
    // blob-ref MIME entries get promoted to their wrapped content type.
    // Previously this went through a duplicate helper that skipped the
    // promotion, which left rich payloads (e.g. dx parquet) rendered as
    // raw JSON refs after `DisplayHandle.update()`.
    match manifest {
        OutputManifest::DisplayData {
            output_id,
            transient,
            ..
        } => {
            let data = convert_data_bundle(Some(new_data), blob_store, threshold).await?;
            let metadata_value = Value::Object(new_metadata.clone());
            let metadata =
                extract_metadata_with_blob_ref_hints(Some(&metadata_value), Some(new_data));
            let updated = OutputManifest::DisplayData {
                output_id: output_id.clone(),
                data,
                metadata,
                transient: transient.clone(),
            };
            Ok(Some(updated))
        }
        OutputManifest::ExecuteResult {
            output_id,
            execution_count,
            transient,
            ..
        } => {
            let data = convert_data_bundle(Some(new_data), blob_store, threshold).await?;
            let metadata_value = Value::Object(new_metadata.clone());
            let metadata =
                extract_metadata_with_blob_ref_hints(Some(&metadata_value), Some(new_data));
            let updated = OutputManifest::ExecuteResult {
                output_id: output_id.clone(),
                data,
                metadata,
                execution_count: *execution_count,
                transient: transient.clone(),
            };
            Ok(Some(updated))
        }
        _ => Ok(None),
    }
}

/// Resolve a manifest back to a full Jupyter output JSON value.
///
/// Fetches any blob-referenced content and reconstructs the original format.
pub async fn resolve_manifest(
    manifest: &OutputManifest,
    blob_store: &BlobStore,
) -> io::Result<Value> {
    match manifest {
        OutputManifest::DisplayData {
            output_id,
            data,
            metadata,
            transient,
            ..
        } => {
            let resolved_data = resolve_data_bundle(data, blob_store).await?;
            let mut output = serde_json::json!({
                "output_type": "display_data",
                "output_id": output_id,
                "data": resolved_data,
            });
            if !metadata.is_empty() {
                output["metadata"] = Value::Object(metadata.clone().into_iter().collect());
            } else {
                output["metadata"] = Value::Object(serde_json::Map::new());
            }
            if !transient.is_empty() {
                let mut transient_map = serde_json::Map::new();
                if let Some(display_id) = &transient.display_id {
                    transient_map
                        .insert("display_id".to_string(), Value::String(display_id.clone()));
                }
                output["transient"] = Value::Object(transient_map);
            }
            Ok(output)
        }
        OutputManifest::ExecuteResult {
            output_id,
            data,
            metadata,
            execution_count,
            transient,
            ..
        } => {
            let resolved_data = resolve_data_bundle(data, blob_store).await?;
            let mut output = serde_json::json!({
                "output_type": "execute_result",
                "output_id": output_id,
                "data": resolved_data,
                "execution_count": execution_count,
            });
            if !metadata.is_empty() {
                output["metadata"] = Value::Object(metadata.clone().into_iter().collect());
            } else {
                output["metadata"] = Value::Object(serde_json::Map::new());
            }
            if !transient.is_empty() {
                let mut transient_map = serde_json::Map::new();
                if let Some(display_id) = &transient.display_id {
                    transient_map
                        .insert("display_id".to_string(), Value::String(display_id.clone()));
                }
                output["transient"] = Value::Object(transient_map);
            }
            Ok(output)
        }
        OutputManifest::Stream {
            output_id,
            name,
            text,
            ..
        } => {
            let resolved_text = text.resolve(blob_store).await?;
            Ok(serde_json::json!({
                "output_type": "stream",
                "output_id": output_id,
                "name": name,
                "text": resolved_text,
            }))
        }
        OutputManifest::Error {
            output_id,
            ename,
            evalue,
            traceback,
            ..
        } => {
            let traceback_json = traceback.resolve(blob_store).await?;
            let traceback_array: Value = serde_json::from_str(&traceback_json)
                .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
            Ok(serde_json::json!({
                "output_type": "error",
                "output_id": output_id,
                "ename": ename,
                "evalue": evalue,
                "traceback": traceback_array,
            }))
        }
    }
}

// =============================================================================
// Helper functions
// =============================================================================

/// Convert a Jupyter data bundle (MIME type -> content) to ContentRefs.
///
/// Binary MIME types (images, Arrow IPC, etc.) are base64-decoded and stored
/// as raw bytes in the blob store. Text MIME types use the existing
/// inline/blob threshold logic.
async fn convert_data_bundle(
    data: Option<&Value>,
    blob_store: &BlobStore,
    threshold: usize,
) -> io::Result<HashMap<String, ContentRef>> {
    let mut result = HashMap::new();

    let Some(Value::Object(map)) = data else {
        return Ok(result);
    };

    // Normalize the bundle once through jupyter_protocol's typed Media
    // deserializer. It joins array-of-strings for text MIMEs, keeps
    // structured Value for `application/json` / `*+json`, and preserves
    // unknown MIMEs via `Other` with the same array-rejoin logic. This
    // replaces the per-MIME hand-roll that accidentally JSON-stringified
    // multi-line text (#2242) and flattened JSON objects (#2246).
    //
    // BLOB_REF_MIME is handled before Media ever sees it: its payload is
    // a transport-level `{hash, content_type, size}` object that the
    // typed enum doesn't know about, and we want to swap the MIME key out
    // for the target content_type anyway.
    let mut bundle: serde_json::Map<String, Value> = map.clone();
    if let Some(ref_value) = bundle.remove(notebook_doc::mime::BLOB_REF_MIME) {
        let hash = ref_value.get("hash").and_then(|v| v.as_str());
        let target_ct = ref_value.get("content_type").and_then(|v| v.as_str());
        let size = ref_value.get("size").and_then(|v| v.as_u64()).unwrap_or(0);
        match (hash, target_ct) {
            (Some(h), Some(ct)) => {
                if blob_store.exists(h) {
                    result.insert(ct.to_string(), ContentRef::from_hash(h.to_string(), size));
                    // Claimed the target MIME via the blob-ref. Any
                    // fallback entry the kernel inlined under the same
                    // key is redundant; strip it so the Media pass below
                    // doesn't overwrite the authoritative ContentRef.
                    bundle.remove(ct);
                } else {
                    tracing::warn!(
                        "[dx] blob-ref MIME references missing blob hash={} (falling back to \
                         inline entry if present)",
                        h
                    );
                }
            }
            _ => {
                if !ref_value.get("refs").is_some_and(|value| value.is_array()) {
                    tracing::warn!("[dx] blob-ref MIME missing hash or content_type (dropping)");
                }
            }
        }
    }
    if let Some(manifest_value) = bundle.get_mut(ARROW_STREAM_MANIFEST_MIME) {
        let keep_manifest = restore_arrow_manifest_refs(manifest_value, blob_store)?;
        if !keep_manifest {
            tracing::warn!(
                "[output-store] dropping Arrow stream manifest because a referenced chunk blob is missing"
            );
            bundle.remove(ARROW_STREAM_MANIFEST_MIME);
        }
    }

    let media: jupyter_protocol::media::Media = serde_json::from_value(Value::Object(bundle))
        .map_err(|e| {
            io::Error::new(
                io::ErrorKind::InvalidData,
                format!("failed to deserialize media bundle: {e}"),
            )
        })?;
    let normalized: HashMap<String, Value> =
        serde_json::from_value(serde_json::to_value(&media).map_err(|e| {
            io::Error::new(
                io::ErrorKind::InvalidData,
                format!("failed to re-serialize media bundle: {e}"),
            )
        })?)
        .map_err(|e| {
            io::Error::new(
                io::ErrorKind::InvalidData,
                format!("failed to collect normalized media bundle: {e}"),
            )
        })?;

    for (mime_type, value) in normalized {
        let content_ref = if is_binary_mime(&mime_type) {
            // Binary MIME type: Media leaves the base64 string intact;
            // decode to raw bytes so the blob store holds real binary
            // content and the HTTP server can serve it with the right
            // Content-Type.
            let base64_str = value_to_string(&value);
            let raw_bytes = base64::engine::general_purpose::STANDARD
                .decode(&base64_str)
                .map_err(|e| {
                    io::Error::new(
                        io::ErrorKind::InvalidData,
                        format!("base64 decode failed for {}: {}", mime_type, e),
                    )
                })?;
            ContentRef::from_binary(&raw_bytes, &mime_type, blob_store).await?
        } else {
            // Text or JSON MIME. For text MIMEs Media gave us a
            // `Value::String` (arrays already joined); for JSON MIMEs
            // it gave us the structured `Value`. `value_to_string`
            // handles both: strings pass through, objects/arrays are
            // serialized. `resolve_data_bundle` re-parses JSON MIMEs on
            // save.
            let content_str = value_to_string(&value);
            ContentRef::from_data(&content_str, &mime_type, blob_store, threshold).await?
        };
        result.insert(mime_type, content_ref);
    }

    maybe_insert_markdown_projection(&mut result, blob_store, threshold).await?;

    Ok(result)
}

async fn maybe_insert_markdown_projection(
    data: &mut HashMap<String, ContentRef>,
    blob_store: &BlobStore,
    threshold: usize,
) -> io::Result<()> {
    if data.contains_key(MARKDOWN_PROJECTION_MIME) {
        return Ok(());
    }

    let Some(markdown_ref) = data.get("text/markdown") else {
        return Ok(());
    };
    let markdown = match markdown_ref {
        ContentRef::Inline { inline } => inline.as_str(),
        // Avoid a blob-store read on the hot output path. Blob-backed
        // markdown can still project in the frontend after normal ContentRef
        // resolution; small inline markdown gets the zero-fetch plan sibling.
        ContentRef::Blob { .. } => return Ok(()),
    };
    let plan_json = nteract_markdown_engine::project_to_json(markdown, "rust-native");
    data.insert(
        MARKDOWN_PROJECTION_MIME.to_string(),
        ContentRef::from_data(&plan_json, MARKDOWN_PROJECTION_MIME, blob_store, threshold).await?,
    );
    Ok(())
}

/// Resolve a data bundle of ContentRefs back to string values.
///
/// Binary MIME types are resolved via `resolve_binary_as_base64` which
/// reads raw bytes from the blob store and base64-encodes them for the
/// Jupyter nbformat representation (used when saving .ipynb to disk).
///
/// Whitelisted MIMEs ([`REF_MIME_SAVE_WHITELIST`] — currently Arrow IPC and
/// parquet) are externalized as [`BLOB_REF_MIME`] entries instead of being
/// re-inlined as base64. The selected binary MIME key is dropped and replaced
/// by a `BLOB_REF_MIME` → `{hash, content_type, size}` entry.
/// The reverse transform is handled by `convert_data_bundle`'s
/// existing `BLOB_REF_MIME` branch on load.
async fn resolve_data_bundle(
    data: &HashMap<String, ContentRef>,
    blob_store: &BlobStore,
) -> io::Result<HashMap<String, Value>> {
    let mut result = HashMap::new();
    let externalizable_mimes: Vec<&str> = REF_MIME_SAVE_WHITELIST
        .iter()
        .copied()
        .filter(|mime_type| matches!(data.get(*mime_type), Some(ContentRef::Blob { .. })))
        .collect();
    let externalize_mime = externalizable_mimes.first().copied();
    if externalizable_mimes.len() > 1 {
        tracing::warn!(
            "[output-store] output bundle has multiple blob-ref table payloads; externalizing {} and base64-inlining the rest",
            externalize_mime.unwrap_or("<none>")
        );
    }

    for (mime_type, content_ref) in data {
        if mime_type == MARKDOWN_PROJECTION_MIME {
            continue;
        }

        // Spec 2: externalize whitelisted binary blobs as a BLOB_REF_MIME
        // entry instead of re-inlining them as base64 in the .ipynb.
        // Non-whitelisted MIMEs (images, PDFs, HTML, audio, video) keep
        // the legacy path so vanilla Jupyter renders them unchanged.
        if externalize_mime.is_some_and(|selected| selected == mime_type) {
            if let ContentRef::Blob { blob: hash, size } = content_ref {
                let ref_body = json!({
                    "hash": hash,
                    "content_type": mime_type,
                    "size": size,
                });
                result.insert(BLOB_REF_MIME.to_string(), ref_body);
                continue;
            }
        }

        let value = if mime_type == ARROW_STREAM_MANIFEST_MIME {
            let content = content_ref.resolve(blob_store).await?;
            let mut manifest = serde_json::from_str(&content).map_err(|e| {
                io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("failed to parse Arrow stream manifest: {e}"),
                )
            })?;
            externalize_arrow_manifest_refs(&mut manifest, blob_store).await?;
            manifest
        } else if is_binary_mime(mime_type) {
            // Binary: read raw bytes from blob → base64-encode for nbformat
            let base64_str = content_ref.resolve_binary_as_base64(blob_store).await?;
            Value::String(base64_str)
        } else if mime_type.ends_with("+json") || mime_type == "application/json" {
            // JSON: parse into structured Value
            let content = content_ref.resolve(blob_store).await?;
            serde_json::from_str(&content).unwrap_or(Value::String(content))
        } else {
            // Text: return as string
            let content = content_ref.resolve(blob_store).await?;
            Value::String(content)
        };
        result.insert(mime_type.clone(), value);
    }

    Ok(result)
}

async fn externalize_arrow_manifest_refs(
    manifest: &mut Value,
    blob_store: &BlobStore,
) -> io::Result<()> {
    if let Some(chunks) = manifest.get_mut("chunks").and_then(|v| v.as_array_mut()) {
        for chunk in chunks {
            if let Some(obj) = chunk.as_object_mut() {
                externalize_arrow_ref_object(obj, blob_store).await?;
            }
        }
    }

    if let Some(coalesced) = manifest
        .get_mut("coalesced")
        .and_then(|v| v.as_object_mut())
    {
        externalize_arrow_ref_object(coalesced, blob_store).await?;
        if let Some(segments) = coalesced.get_mut("segments").and_then(|v| v.as_array_mut()) {
            for segment in segments {
                if let Some(obj) = segment.as_object_mut() {
                    externalize_arrow_ref_object(obj, blob_store).await?;
                }
            }
        }
    }

    Ok(())
}

async fn externalize_arrow_ref_object(
    obj: &mut serde_json::Map<String, Value>,
    blob_store: &BlobStore,
) -> io::Result<()> {
    let Some(hash) = obj.get("hash").and_then(|v| v.as_str()).map(str::to_string) else {
        return Ok(());
    };

    if !blob_store.exists(&hash) {
        return Err(io::Error::new(
            io::ErrorKind::NotFound,
            format!("arrow manifest references missing blob: {hash}"),
        ));
    }

    let size = match obj.get("size").and_then(|v| v.as_u64()) {
        Some(size) => size,
        None => {
            blob_store
                .get_meta(&hash)
                .await?
                .ok_or_else(|| {
                    io::Error::new(
                        io::ErrorKind::NotFound,
                        format!("arrow manifest references missing blob metadata: {hash}"),
                    )
                })?
                .size
        }
    };

    obj.remove("hash");
    obj.insert("blob".to_string(), Value::String(hash));
    obj.insert("size".to_string(), json!(size));
    // Preserve explicit types so recovery can detect conflicting provenance.
    obj.entry("content_type".to_string())
        .or_insert_with(|| Value::String(ARROW_STREAM_MIME.to_string()));

    Ok(())
}

fn restore_arrow_manifest_refs(manifest: &mut Value, blob_store: &BlobStore) -> io::Result<bool> {
    if let Value::String(content) = manifest {
        let parsed: Value = serde_json::from_str(content).map_err(|e| {
            io::Error::new(
                io::ErrorKind::InvalidData,
                format!("failed to parse Arrow stream manifest: {e}"),
            )
        })?;
        *manifest = parsed;
    }

    if let Some(chunks) = manifest.get_mut("chunks").and_then(|v| v.as_array_mut()) {
        for chunk in chunks {
            if let Some(obj) = chunk.as_object_mut() {
                if !restore_arrow_ref_object(obj, blob_store)? {
                    return Ok(false);
                }
            }
        }
    }

    if let Some(coalesced) = manifest
        .get_mut("coalesced")
        .and_then(|v| v.as_object_mut())
    {
        if !restore_arrow_ref_object(coalesced, blob_store)? {
            return Ok(false);
        }
        if let Some(segments) = coalesced.get_mut("segments").and_then(|v| v.as_array_mut()) {
            for segment in segments {
                if let Some(obj) = segment.as_object_mut() {
                    if !restore_arrow_ref_object(obj, blob_store)? {
                        return Ok(false);
                    }
                }
            }
        }
    }

    Ok(true)
}

fn restore_arrow_ref_object(
    obj: &mut serde_json::Map<String, Value>,
    blob_store: &BlobStore,
) -> io::Result<bool> {
    if obj.get("hash").and_then(|v| v.as_str()).is_some() {
        return Ok(true);
    }

    let Some(hash) = obj.get("blob").and_then(|v| v.as_str()).map(str::to_string) else {
        return Ok(true);
    };
    let Some(size) = obj.get("size").and_then(|v| v.as_u64()) else {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("Arrow manifest blob ref missing size for blob: {hash}"),
        ));
    };

    if !blob_store.exists(&hash) {
        return Ok(false);
    }

    obj.remove("blob");
    obj.insert("hash".to_string(), Value::String(hash));
    obj.insert("size".to_string(), json!(size));
    obj.entry("content_type".to_string())
        .or_insert_with(|| Value::String(ARROW_STREAM_MIME.to_string()));

    Ok(true)
}

/// Extract metadata from a Jupyter output, preserving as Value.
fn extract_metadata(metadata: Option<&Value>) -> HashMap<String, Value> {
    match metadata {
        Some(Value::Object(map)) => map.clone().into_iter().collect(),
        _ => HashMap::new(),
    }
}

/// Extract metadata and lift transport-level blob-ref hints into the wrapped
/// MIME's metadata namespace.
///
/// Python emits `BLOB_REF_MIME` as the buffer transport envelope, with
/// `summary` and `query` describing the wrapped binary table payload. The
/// manifest stores the payload under the wrapped `content_type`, so these hints
/// need to move with it instead of being dropped with the transport MIME.
fn extract_metadata_with_blob_ref_hints(
    metadata: Option<&Value>,
    data: Option<&Value>,
) -> HashMap<String, Value> {
    let mut metadata = extract_metadata(metadata);
    merge_blob_ref_hints_into_metadata(&mut metadata, data);
    metadata
}

fn merge_blob_ref_hints_into_metadata(metadata: &mut HashMap<String, Value>, data: Option<&Value>) {
    let Some(Value::Object(data_map)) = data else {
        return;
    };
    let Some(Value::Object(ref_map)) = data_map.get(BLOB_REF_MIME) else {
        return;
    };
    let Some(content_type) = ref_map.get("content_type").and_then(Value::as_str) else {
        return;
    };

    let mut hints = serde_json::Map::new();
    if let Some(summary) = ref_map.get("summary").filter(|value| !value.is_null()) {
        hints.insert("summary".to_string(), summary.clone());
    }
    if let Some(query) = ref_map.get("query").filter(|value| !value.is_null()) {
        hints.insert("query".to_string(), query.clone());
    }
    if hints.is_empty() {
        return;
    }

    let per_mime = metadata
        .entry(content_type.to_string())
        .or_insert_with(|| Value::Object(serde_json::Map::new()));
    let Value::Object(per_mime_map) = per_mime else {
        tracing::warn!(
            "[dx] blob-ref hints ignored because metadata for content_type={} is not an object",
            content_type
        );
        return;
    };

    let nteract = per_mime_map
        .entry("nteract".to_string())
        .or_insert_with(|| Value::Object(serde_json::Map::new()));
    let Value::Object(nteract_map) = nteract else {
        tracing::warn!(
            "[dx] blob-ref hints ignored because metadata for content_type={}.nteract is not an \
             object",
            content_type
        );
        return;
    };

    for (key, value) in hints {
        // Explicit caller-supplied metadata wins over transport-derived hints.
        nteract_map.entry(key).or_insert(value);
    }
}

/// Extract transient data (display_id) from a Jupyter output.
fn extract_transient(transient: Option<&Value>) -> TransientData {
    match transient {
        Some(Value::Object(map)) => {
            let display_id = map
                .get("display_id")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            TransientData { display_id }
        }
        _ => TransientData::default(),
    }
}

/// Normalize text that may be a string or array of strings (Jupyter format).
fn normalize_text(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        Value::Array(arr) => arr
            .iter()
            .filter_map(|v| v.as_str())
            .collect::<Vec<_>>()
            .join(""),
        _ => String::new(),
    }
}

/// Convert a JSON value to a string for storage.
///
/// Strings are returned as-is. Other types are JSON-serialized.
fn value_to_string(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        _ => serde_json::to_string(value).unwrap_or_default(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn test_store(dir: &TempDir) -> BlobStore {
        BlobStore::new(dir.path().join("blobs"))
    }

    #[test]
    fn stream_preview_short_text_is_head_only() {
        let text = "line 1\nline 2\nline 3\n";
        let p = StreamPreview::from_text(text);
        assert_eq!(p.head, text);
        assert_eq!(p.tail, "");
        assert_eq!(p.total_bytes, text.len() as u64);
        assert_eq!(p.total_lines, 3);
    }

    #[test]
    fn stream_preview_long_text_has_head_and_tail() {
        // Enough lines to force head+tail+elided past the line cap.
        let total = PREVIEW_LINE_CAP * 4;
        let text = (0..total)
            .map(|i| format!("line {i}"))
            .collect::<Vec<_>>()
            .join("\n");
        let p = StreamPreview::from_text(&text);
        assert!(p.head.starts_with("line 0\n"));
        assert!(p.tail.ends_with(&format!("line {}", total - 1)));
        assert!(p.head.len() <= PREVIEW_BYTE_CAP);
        assert!(p.head.lines().count() <= PREVIEW_LINE_CAP);
        assert!(p.tail.len() <= PREVIEW_BYTE_CAP);
        assert!(p.tail.lines().count() <= PREVIEW_LINE_CAP);
        assert_eq!(p.total_bytes, text.len() as u64);
        assert_eq!(p.total_lines, total as u64);
    }

    #[test]
    fn stream_preview_caps_head_at_byte_limit_mid_line() {
        // Force one line longer than the byte cap.
        let total_bytes = PREVIEW_BYTE_CAP * 4;
        let text = "x".repeat(total_bytes);
        let p = StreamPreview::from_text(&text);
        assert!(p.head.len() <= PREVIEW_BYTE_CAP);
        assert_eq!(p.total_bytes, total_bytes as u64);
    }

    #[test]
    fn error_preview_keeps_last_frame() {
        let tb = serde_json::json!([
            "Traceback (most recent call last):",
            "  File \"<stdin>\", line 1",
            "ZeroDivisionError: division by zero",
        ]);
        let p = ErrorPreview::from_traceback_value(&tb);
        assert_eq!(p.last_frame, "ZeroDivisionError: division by zero");
        assert_eq!(p.frames, 3);
        assert!(p.total_bytes > 0);
    }

    #[test]
    fn error_preview_strips_ansi_in_last_frame() {
        let tb = serde_json::json!(["Traceback…", "\x1b[31mValueError: bad input\x1b[0m",]);
        let p = ErrorPreview::from_traceback_value(&tb);
        assert_eq!(p.last_frame, "ValueError: bad input");
    }

    #[test]
    fn error_preview_empty_traceback() {
        let tb = serde_json::json!([]);
        let p = ErrorPreview::from_traceback_value(&tb);
        assert_eq!(p.last_frame, "");
        assert_eq!(p.frames, 0);
    }

    #[tokio::test]
    async fn output_manifest_blob_refs_collect_direct_content_refs() {
        let dir = tempfile::tempdir().unwrap();
        let blob_store = test_store(&dir);
        let mut display_data = HashMap::new();
        display_data.insert(
            "image/png".to_string(),
            ContentRef::Blob {
                blob: "image-hash".to_string(),
                size: 123,
            },
        );
        display_data.insert(
            "text/plain".to_string(),
            ContentRef::Inline {
                inline: "inline fallback".to_string(),
            },
        );
        let display = OutputManifest::DisplayData {
            output_id: "out-display".to_string(),
            data: display_data,
            metadata: HashMap::new(),
            transient: TransientData::default(),
        };

        let stream = OutputManifest::Stream {
            output_id: "out-stream".to_string(),
            name: "stdout".to_string(),
            text: ContentRef::Blob {
                blob: "stream-hash".to_string(),
                size: 456,
            },
            llm_preview: None,
        };

        let error = OutputManifest::Error {
            output_id: "out-error".to_string(),
            ename: "ValueError".to_string(),
            evalue: "bad".to_string(),
            traceback: ContentRef::Blob {
                blob: "traceback-hash".to_string(),
                size: 789,
            },
            llm_preview: None,
            rich: Some(ContentRef::Blob {
                blob: "rich-hash".to_string(),
                size: 321,
            }),
        };

        let mut refs = Vec::new();
        refs.extend(display.blob_refs(&blob_store).await.unwrap());
        refs.extend(stream.blob_refs(&blob_store).await.unwrap());
        refs.extend(error.blob_refs(&blob_store).await.unwrap());
        refs.sort_by(|left, right| left.hash.cmp(&right.hash));

        assert_eq!(
            refs,
            vec![
                OutputBlobRef {
                    hash: "image-hash".to_string(),
                    size: 123,
                    media_type: "image/png".to_string(),
                },
                OutputBlobRef {
                    hash: "rich-hash".to_string(),
                    size: 321,
                    media_type: "application/json".to_string(),
                },
                OutputBlobRef {
                    hash: "stream-hash".to_string(),
                    size: 456,
                    media_type: "text/plain".to_string(),
                },
                OutputBlobRef {
                    hash: "traceback-hash".to_string(),
                    size: 789,
                    media_type: "application/json".to_string(),
                },
            ]
        );
    }

    #[tokio::test]
    async fn output_manifest_blob_refs_collect_inline_arrow_stream_chunks() {
        let dir = tempfile::tempdir().unwrap();
        let blob_store = test_store(&dir);
        let chunk = b"arrow stream chunk";
        let chunk_hash = blob_store.put(chunk, ARROW_STREAM_MIME).await.unwrap();
        let arrow_manifest = json!({
            "version": 1,
            "content_type": ARROW_STREAM_MIME,
            "chunks": [{
                "hash": chunk_hash,
                "size": chunk.len(),
                "row_count": 2
            }],
            "complete": true
        });
        let manifest = OutputManifest::DisplayData {
            output_id: "out-arrow".to_string(),
            data: HashMap::from([(
                ARROW_STREAM_MANIFEST_MIME.to_string(),
                ContentRef::Inline {
                    inline: arrow_manifest.to_string(),
                },
            )]),
            metadata: HashMap::new(),
            transient: TransientData::default(),
        };

        assert_eq!(
            manifest.blob_refs(&blob_store).await.unwrap(),
            vec![OutputBlobRef {
                hash: chunk_hash,
                size: chunk.len() as u64,
                media_type: ARROW_STREAM_MIME.to_string(),
            }]
        );
    }

    #[tokio::test]
    async fn output_manifest_blob_refs_collect_chunks_from_blob_backed_arrow_manifest() {
        let dir = tempfile::tempdir().unwrap();
        let blob_store = test_store(&dir);
        let chunk = b"arrow stream chunk";
        let chunk_hash = blob_store.put(chunk, ARROW_STREAM_MIME).await.unwrap();
        let arrow_manifest = json!({
            "version": 1,
            "content_type": ARROW_STREAM_MIME,
            "chunks": [{
                "blob": chunk_hash,
                "size": chunk.len(),
                "row_count": 2
            }],
            "complete": true
        })
        .to_string();
        let manifest_hash = blob_store
            .put(arrow_manifest.as_bytes(), ARROW_STREAM_MANIFEST_MIME)
            .await
            .unwrap();
        let manifest = OutputManifest::ExecuteResult {
            output_id: "out-arrow".to_string(),
            data: HashMap::from([(
                ARROW_STREAM_MANIFEST_MIME.to_string(),
                ContentRef::Blob {
                    blob: manifest_hash.clone(),
                    size: arrow_manifest.len() as u64,
                },
            )]),
            metadata: HashMap::new(),
            execution_count: Some(1),
            transient: TransientData::default(),
        };

        let mut refs = manifest.blob_refs(&blob_store).await.unwrap();
        refs.sort_by(|left, right| left.media_type.cmp(&right.media_type));

        assert_eq!(
            refs,
            vec![
                OutputBlobRef {
                    hash: chunk_hash,
                    size: chunk.len() as u64,
                    media_type: ARROW_STREAM_MIME.to_string(),
                },
                OutputBlobRef {
                    hash: manifest_hash,
                    size: arrow_manifest.len() as u64,
                    media_type: ARROW_STREAM_MANIFEST_MIME.to_string(),
                },
            ]
        );
    }

    #[test]
    fn stream_preview_caps_tail_on_long_single_line() {
        // A single multi-byte-cap line should cap the tail too. The tail
        // walks forward to the next char boundary, so allow a small
        // overrun on the advertised byte cap (≤ 3 bytes of slack for UTF-8).
        let total_bytes = PREVIEW_BYTE_CAP * 4;
        let text = "y".repeat(total_bytes);
        let p = StreamPreview::from_text(&text);
        assert_eq!(p.total_bytes, total_bytes as u64);
        assert!(p.tail.len() <= PREVIEW_BYTE_CAP + 3);
        // Head plus tail together should still sample both ends of the stream.
        assert!(p.head.starts_with('y'));
    }

    #[test]
    fn stream_preview_tail_contains_final_lines_when_capped_by_bytes() {
        // Regression: when the last `line_cap` lines exceed `byte_cap`,
        // the tail must still end at the newest line. The old implementation
        // iterated forward from `lines.len() - line_cap` and broke on the
        // byte cap, which silently dropped the newest lines.
        //
        // Build `line_cap * 2` lines each wide enough that the tail window
        // exceeds the byte cap. The tail should contain the very last line
        // even though it had to drop earlier ones to stay within the cap.
        let line_width = (PREVIEW_BYTE_CAP / PREVIEW_LINE_CAP) + 10;
        let total_lines = PREVIEW_LINE_CAP * 2;
        let text: String = (0..total_lines)
            .map(|i| format!("{}line {i}\n", "x".repeat(line_width)))
            .collect();
        let p = StreamPreview::from_text(&text);
        let last = format!("line {}", total_lines - 1);
        assert!(
            p.tail.contains(&last),
            "tail should contain the final line; got: {:?}",
            p.tail
        );
        assert!(p.tail.len() <= PREVIEW_BYTE_CAP + 3);
    }

    #[test]
    fn stream_preview_head_and_tail_are_disjoint() {
        // Regression: previously head and tail each independently took 40 lines
        // from the start/end, so a 50-line stream produced head=lines 0..40 and
        // tail=lines 10..50 — overlapping by 30 lines. The renderer would
        // duplicate them while reporting `elided_lines = 0` (saturating_sub).
        //
        // Build 50 short lines and verify that no line appears in both head
        // and tail.
        let text: String = (0..50).map(|i| format!("line {i}\n")).collect();
        let p = StreamPreview::from_text(&text);
        let head_set: std::collections::HashSet<&str> = p.head.lines().collect();
        let tail_set: std::collections::HashSet<&str> = p.tail.lines().collect();
        let overlap: Vec<&&str> = head_set.intersection(&tail_set).collect();
        assert!(
            overlap.is_empty(),
            "head and tail must be disjoint; overlap: {:?}\nhead: {:?}\ntail: {:?}",
            overlap,
            p.head,
            p.tail
        );
        // Accounting: head + tail + elided must sum to the total.
        let head_lines = p.head.lines().count() as u64;
        let tail_lines = p.tail.lines().count() as u64;
        assert!(head_lines + tail_lines <= p.total_lines);
    }

    #[test]
    fn stream_preview_respects_utf8_boundaries() {
        // Three-byte code point repeated past the cap — must not panic and
        // must produce valid UTF-8. Allow a few bytes of slack because
        // safe_byte_slice rounds to char boundaries.
        let char_count = PREVIEW_BYTE_CAP * 2; // each char = 3 bytes, so well past the cap
        let text = "日".repeat(char_count);
        let p = StreamPreview::from_text(&text);
        assert_eq!(p.total_bytes, (char_count * 3) as u64);
        assert!(p.head.chars().all(|c| c == '日'));
        assert!(p.tail.chars().all(|c| c == '日'));
        assert!(p.head.len() <= PREVIEW_BYTE_CAP + 3);
        assert!(p.tail.len() <= PREVIEW_BYTE_CAP + 3);
    }

    #[tokio::test]
    async fn dx_ref_mime_composes_content_ref_under_target_type() {
        let dir = tempfile::tempdir().unwrap();
        let blob_store = test_store(&dir);

        // Pre-populate: simulate the kernel's dx upload having already stored
        // the blob via the nteract.dx.blob comm handler.
        let raw = b"PAR1-fake-parquet-body";
        let hash = blob_store
            .put(raw, "application/vnd.apache.parquet")
            .await
            .unwrap();

        let output = serde_json::json!({
            "output_type": "display_data",
            "data": {
                notebook_doc::mime::BLOB_REF_MIME: {
                    "hash": hash,
                    "content_type": "application/vnd.apache.parquet",
                    "size": raw.len(),
                    "summary": {
                        "total_rows": 3,
                        "included_rows": 3,
                        "sampled": false,
                        "sample_strategy": "none"
                    },
                    "query": null,
                },
                "text/llm+plain": "DataFrame (pandas): 3 rows × 2 columns"
            },
        });

        let manifest = create_manifest(&output, &blob_store, 1024).await.unwrap();
        let (data, metadata) = match manifest {
            OutputManifest::DisplayData { data, metadata, .. } => (data, metadata),
            other => panic!("expected DisplayData, got {other:?}"),
        };

        assert!(!data.contains_key(notebook_doc::mime::BLOB_REF_MIME));
        assert!(data.contains_key("application/vnd.apache.parquet"));
        assert!(data.contains_key("text/llm+plain"));

        match data.get("application/vnd.apache.parquet").unwrap() {
            ContentRef::Blob { blob, size } => {
                assert_eq!(blob, &hash);
                assert_eq!(*size, raw.len() as u64);
            }
            other => panic!("expected blob ref, got {other:?}"),
        }

        assert_eq!(
            metadata["application/vnd.apache.parquet"]["nteract"]["summary"]["total_rows"],
            3
        );
        assert!(
            metadata["application/vnd.apache.parquet"]["nteract"]
                .get("query")
                .is_none(),
            "null query hints should not be promoted"
        );
    }

    #[tokio::test]
    async fn dx_ref_mime_drops_null_metadata_hints() {
        let dir = tempfile::tempdir().unwrap();
        let blob_store = test_store(&dir);

        let raw = b"PAR1-fake-parquet-body";
        let hash = blob_store
            .put(raw, "application/vnd.apache.parquet")
            .await
            .unwrap();

        let output = serde_json::json!({
            "output_type": "display_data",
            "data": {
                notebook_doc::mime::BLOB_REF_MIME: {
                    "hash": hash,
                    "content_type": "application/vnd.apache.parquet",
                    "size": raw.len(),
                    "summary": null,
                    "query": null,
                }
            },
        });

        let manifest = create_manifest(&output, &blob_store, 1024).await.unwrap();
        let metadata = match manifest {
            OutputManifest::DisplayData { metadata, .. } => metadata,
            other => panic!("expected DisplayData, got {other:?}"),
        };

        assert!(
            !metadata.contains_key("application/vnd.apache.parquet"),
            "null summary/query hints should not create per-MIME metadata"
        );
    }

    #[tokio::test]
    async fn dx_ref_mime_does_not_overwrite_explicit_metadata_hints() {
        let dir = tempfile::tempdir().unwrap();
        let blob_store = test_store(&dir);

        let raw = b"PAR1-fake-parquet-body";
        let hash = blob_store
            .put(raw, "application/vnd.apache.parquet")
            .await
            .unwrap();

        let output = serde_json::json!({
            "output_type": "display_data",
            "metadata": {
                "application/vnd.apache.parquet": {
                    "nteract": {
                        "summary": { "total_rows": 999, "sampled": true }
                    }
                }
            },
            "data": {
                notebook_doc::mime::BLOB_REF_MIME: {
                    "hash": hash,
                    "content_type": "application/vnd.apache.parquet",
                    "size": raw.len(),
                    "summary": { "total_rows": 3, "sampled": false },
                    "query": { "projection": ["x"] },
                }
            },
        });

        let manifest = create_manifest(&output, &blob_store, 1024).await.unwrap();
        let metadata = match manifest {
            OutputManifest::DisplayData { metadata, .. } => metadata,
            other => panic!("expected DisplayData, got {other:?}"),
        };
        let nteract = &metadata["application/vnd.apache.parquet"]["nteract"];

        assert_eq!(nteract["summary"]["total_rows"], 999);
        assert_eq!(nteract["summary"]["sampled"], true);
        assert_eq!(nteract["query"]["projection"][0], "x");
    }

    /// When a bundle carries BOTH a BLOB_REF_MIME and a fallback entry under
    /// the same target content_type (e.g. a kernel that emits `parquet` via
    /// a blob-ref but also inlines a small base64 body for backward
    /// compatibility), the blob-ref wins — it's the authoritative content
    /// and we don't want to double-store or reinterpret the base64.
    #[tokio::test]
    async fn blob_ref_wins_over_duplicate_fallback_entry() {
        let dir = tempfile::tempdir().unwrap();
        let blob_store = test_store(&dir);

        let raw = b"PAR1-authoritative-parquet-body";
        let hash = blob_store
            .put(raw, "application/vnd.apache.parquet")
            .await
            .unwrap();

        // Fallback body the kernel also included — a short base64 string
        // under the same MIME. If the blob-ref path didn't win, ingest
        // would base64-decode this instead and lose the canonical blob.
        let fallback_body = base64::engine::general_purpose::STANDARD.encode(b"fallback-bytes");

        let output = serde_json::json!({
            "output_type": "display_data",
            "data": {
                notebook_doc::mime::BLOB_REF_MIME: {
                    "hash": hash,
                    "content_type": "application/vnd.apache.parquet",
                    "size": raw.len(),
                },
                "application/vnd.apache.parquet": fallback_body,
            },
        });

        let manifest = create_manifest(&output, &blob_store, 1024).await.unwrap();
        let data = match manifest {
            OutputManifest::DisplayData { data, .. } => data,
            other => panic!("expected DisplayData, got {other:?}"),
        };

        match data.get("application/vnd.apache.parquet").unwrap() {
            ContentRef::Blob { blob, size } => {
                assert_eq!(blob, &hash, "blob-ref hash should win over fallback");
                assert_eq!(*size, raw.len() as u64);
            }
            other => panic!("expected blob ref to win, got {other:?}"),
        }
    }

    /// If the blob-ref references a hash that isn't in the store, the ref
    /// can't be honored. In that case the fallback body (if the bundle
    /// carries one under the target content_type) should be used instead
    /// of dropping the entry entirely.
    #[tokio::test]
    async fn missing_blob_ref_falls_back_to_duplicate_entry() {
        let dir = tempfile::tempdir().unwrap();
        let blob_store = test_store(&dir);

        let fallback_body = base64::engine::general_purpose::STANDARD.encode(b"fallback-bytes");

        let output = serde_json::json!({
            "output_type": "display_data",
            "data": {
                notebook_doc::mime::BLOB_REF_MIME: {
                    "hash": "0000000000000000000000000000000000000000000000000000000000000000",
                    "content_type": "application/vnd.apache.parquet",
                    "size": 999,
                },
                "application/vnd.apache.parquet": fallback_body,
            },
        });

        let manifest = create_manifest(&output, &blob_store, 1024).await.unwrap();
        let data = match manifest {
            OutputManifest::DisplayData { data, .. } => data,
            other => panic!("expected DisplayData, got {other:?}"),
        };

        let entry = data
            .get("application/vnd.apache.parquet")
            .expect("fallback should have landed");
        match entry {
            ContentRef::Blob { blob, .. } => {
                assert_ne!(
                    blob, "0000000000000000000000000000000000000000000000000000000000000000",
                    "should not reuse the missing blob-ref hash"
                );
            }
            ContentRef::Inline { .. } => {}
        }
    }

    #[tokio::test]
    async fn preflight_ref_buffers_writes_blob_when_present() {
        use sha2::Digest;
        let dir = tempfile::tempdir().unwrap();
        let blob_store = test_store(&dir);

        let raw = b"PAR1-fake-parquet-body";
        let declared_hash = hex::encode(sha2::Sha256::digest(raw));

        let nbformat = serde_json::json!({
            "output_type": "display_data",
            "data": {
                notebook_doc::mime::BLOB_REF_MIME: {
                    "hash": declared_hash.clone(),
                    "content_type": "application/vnd.apache.parquet",
                    "size": raw.len(),
                    "buffer_index": 0,
                },
                "text/llm+plain": "DataFrame (pandas): 3 rows × 2 columns"
            },
        });

        preflight_ref_buffers(&nbformat, &[raw.to_vec()], &blob_store).await;
        assert!(blob_store.exists(&declared_hash));

        // And the subsequent create_manifest composes a ContentRef from it.
        let manifest = create_manifest(&nbformat, &blob_store, 1024).await.unwrap();
        let data = match manifest {
            OutputManifest::DisplayData { data, .. } => data,
            other => panic!("expected DisplayData, got {other:?}"),
        };
        match data.get("application/vnd.apache.parquet").unwrap() {
            ContentRef::Blob { blob, size } => {
                assert_eq!(blob, &declared_hash);
                assert_eq!(*size, raw.len() as u64);
            }
            other => panic!("expected blob ref, got {other:?}"),
        }
        assert!(!data.contains_key(notebook_doc::mime::BLOB_REF_MIME));
    }

    #[tokio::test]
    async fn preflight_ref_buffers_writes_multiple_refs() {
        use sha2::Digest;
        let dir = tempfile::tempdir().unwrap();
        let blob_store = test_store(&dir);

        let first = b"ARROW-chunk-one";
        let second = b"ARROW-chunk-two";
        let first_hash = hex::encode(sha2::Sha256::digest(first));
        let second_hash = hex::encode(sha2::Sha256::digest(second));

        let nbformat = serde_json::json!({
            "output_type": "display_data",
            "data": {
                notebook_doc::mime::BLOB_REF_MIME: {
                    "refs": [
                        {
                            "hash": first_hash.clone(),
                            "content_type": "application/vnd.apache.arrow.stream",
                            "size": first.len(),
                            "buffer_index": 0,
                        },
                        {
                            "hash": second_hash.clone(),
                            "content_type": "application/vnd.apache.arrow.stream",
                            "size": second.len(),
                            "buffer_index": 1,
                        },
                    ],
                },
                "application/vnd.nteract.arrow-stream-manifest+json": {
                    "chunks": [
                        {"hash": first_hash.clone()},
                        {"hash": second_hash.clone()},
                    ],
                    "complete": true,
                },
            },
        });

        preflight_ref_buffers(&nbformat, &[first.to_vec(), second.to_vec()], &blob_store).await;

        assert!(blob_store.exists(&first_hash));
        assert!(blob_store.exists(&second_hash));

        let manifest = create_manifest(&nbformat, &blob_store, 1024).await.unwrap();
        let data = match manifest {
            OutputManifest::DisplayData { data, .. } => data,
            other => panic!("expected DisplayData, got {other:?}"),
        };
        assert!(!data.contains_key(notebook_doc::mime::BLOB_REF_MIME));
        assert!(data.contains_key("application/vnd.nteract.arrow-stream-manifest+json"));
    }

    #[tokio::test]
    async fn preflight_ref_buffers_with_no_buffers_is_noop() {
        let dir = tempfile::tempdir().unwrap();
        let blob_store = test_store(&dir);

        let nbformat = serde_json::json!({
            "output_type": "display_data",
            "data": {
                notebook_doc::mime::BLOB_REF_MIME: {
                    "hash": "abc",
                    "content_type": "image/png",
                    "size": 0,
                    "buffer_index": 0,
                },
            },
        });
        preflight_ref_buffers(&nbformat, &[], &blob_store).await;
        assert!(!blob_store.exists("abc"));
    }

    /// Regression for nteract/nteract#2242.
    ///
    /// Jupyter writes multi-line text MIME values as an array of strings
    /// (`["<div>\n", "<style>\n", ...]`). Ingest has to join that back into
    /// the canonical string form before storing it in the blob — otherwise
    /// the blob ends up holding the JSON-stringified array, which round-trips
    /// through save as `"[\"<div>\\n\",...]"` and renders as the literal
    /// array on screen.
    #[tokio::test]
    async fn text_mime_array_of_strings_is_joined_into_content() {
        let dir = tempfile::tempdir().unwrap();
        let blob_store = test_store(&dir);

        let output = serde_json::json!({
            "output_type": "execute_result",
            "execution_count": 1,
            "data": {
                "text/plain": ["line one\n", "line two\n", "line three"],
                "text/html": ["<div>\n", "<style>\n", "  x\n", "</style>\n", "</div>"],
            },
            "metadata": {},
        });

        let manifest = create_manifest(&output, &blob_store, DEFAULT_INLINE_THRESHOLD)
            .await
            .unwrap();

        let data = match manifest {
            OutputManifest::ExecuteResult { data, .. } => data,
            other => panic!("expected ExecuteResult, got {other:?}"),
        };

        let plain = data
            .get("text/plain")
            .expect("text/plain missing")
            .resolve(&blob_store)
            .await
            .unwrap();
        assert_eq!(plain, "line one\nline two\nline three");

        let html = data
            .get("text/html")
            .expect("text/html missing")
            .resolve(&blob_store)
            .await
            .unwrap();
        assert_eq!(html, "<div>\n<style>\n  x\n</style>\n</div>");
    }

    /// JSON-shaped MIME types (`application/json`, `*+json`) arrive from
    /// the kernel as structured `Value::Object` or `Value::Array`. They must
    /// be serialized to JSON before hitting the blob store — `normalize_text`
    /// would flatten them to empty string.
    #[tokio::test]
    async fn json_mime_object_value_is_serialized_to_json_text() {
        let dir = tempfile::tempdir().unwrap();
        let blob_store = test_store(&dir);

        let payload = serde_json::json!({
            "spec": {"mark": "bar"},
            "data": [1, 2, 3],
        });
        let output = serde_json::json!({
            "output_type": "display_data",
            "data": {
                "application/json": payload.clone(),
                "application/vnd.vegalite.v5+json": payload.clone(),
            },
            "metadata": {},
        });

        let manifest = create_manifest(&output, &blob_store, DEFAULT_INLINE_THRESHOLD)
            .await
            .unwrap();
        let data = match manifest {
            OutputManifest::DisplayData { data, .. } => data,
            other => panic!("expected DisplayData, got {other:?}"),
        };

        for mime in ["application/json", "application/vnd.vegalite.v5+json"] {
            let content = data
                .get(mime)
                .unwrap_or_else(|| panic!("{mime} missing"))
                .resolve(&blob_store)
                .await
                .unwrap();
            let parsed: Value =
                serde_json::from_str(&content).expect("stored content should parse as JSON");
            assert_eq!(parsed, payload, "round-trip mismatch for {mime}");
        }
    }

    /// SVG arrives as text in nbformat (Jupyter splits multi-line text MIMEs
    /// on save) but lands in `MediaType::Svg` on deserialize. Ingest should
    /// join the lines back into a single string, not JSON-stringify them.
    #[tokio::test]
    async fn svg_array_is_joined_like_other_text_mimes() {
        let dir = tempfile::tempdir().unwrap();
        let blob_store = test_store(&dir);

        let output = serde_json::json!({
            "output_type": "display_data",
            "data": {
                "image/svg+xml": [
                    "<svg xmlns=\"http://www.w3.org/2000/svg\">\n",
                    "  <circle r=\"10\"/>\n",
                    "</svg>",
                ],
            },
            "metadata": {},
        });

        let manifest = create_manifest(&output, &blob_store, DEFAULT_INLINE_THRESHOLD)
            .await
            .unwrap();
        let data = match manifest {
            OutputManifest::DisplayData { data, .. } => data,
            other => panic!("expected DisplayData, got {other:?}"),
        };

        let content = data
            .get("image/svg+xml")
            .expect("image/svg+xml missing")
            .resolve(&blob_store)
            .await
            .unwrap();
        assert_eq!(
            content,
            "<svg xmlns=\"http://www.w3.org/2000/svg\">\n  <circle r=\"10\"/>\n</svg>",
        );
    }

    #[tokio::test]
    async fn dx_ref_mime_with_missing_blob_is_dropped() {
        let dir = tempfile::tempdir().unwrap();
        let blob_store = test_store(&dir);

        let output = serde_json::json!({
            "output_type": "display_data",
            "data": {
                notebook_doc::mime::BLOB_REF_MIME: {
                    "hash": "0000000000000000000000000000000000000000000000000000000000000000",
                    "content_type": "image/png",
                    "size": 0,
                },
            },
        });

        let manifest = create_manifest(&output, &blob_store, 1024).await.unwrap();
        let data = match manifest {
            OutputManifest::DisplayData { data, .. } => data,
            other => panic!("expected DisplayData, got {other:?}"),
        };

        assert!(data.is_empty());
    }

    #[test]
    fn test_content_ref_serialization() {
        // Inline variant
        let inline = ContentRef::Inline {
            inline: "hello".to_string(),
        };
        let json = serde_json::to_string(&inline).unwrap();
        assert_eq!(json, r#"{"inline":"hello"}"#);

        // Blob variant
        let blob = ContentRef::Blob {
            blob: "abc123".to_string(),
            size: 1000,
        };
        let json = serde_json::to_string(&blob).unwrap();
        assert_eq!(json, r#"{"blob":"abc123","size":1000}"#);
    }

    #[test]
    fn test_content_ref_deserialization() {
        let inline: ContentRef = serde_json::from_str(r#"{"inline":"hello"}"#).unwrap();
        assert!(matches!(inline, ContentRef::Inline { inline } if inline == "hello"));

        let blob: ContentRef = serde_json::from_str(r#"{"blob":"abc123","size":1000}"#).unwrap();
        assert!(
            matches!(blob, ContentRef::Blob { blob, size } if blob == "abc123" && size == 1000)
        );
    }

    #[tokio::test]
    async fn test_content_ref_from_data_inlines_small() {
        let dir = TempDir::new().unwrap();
        let store = test_store(&dir);

        let small_data = "hello world";
        let content_ref = ContentRef::from_data(small_data, "text/plain", &store, 100)
            .await
            .unwrap();

        assert!(content_ref.is_inline());
        assert!(matches!(content_ref, ContentRef::Inline { inline } if inline == small_data));
    }

    #[tokio::test]
    async fn test_content_ref_from_data_blobs_large() {
        let dir = TempDir::new().unwrap();
        let store = test_store(&dir);

        let large_data = "x".repeat(200);
        let content_ref = ContentRef::from_data(&large_data, "text/plain", &store, 100)
            .await
            .unwrap();

        assert!(!content_ref.is_inline());
        assert!(matches!(content_ref, ContentRef::Blob { size, .. } if size == 200));
    }

    #[tokio::test]
    async fn test_content_ref_resolve_inline() {
        let dir = TempDir::new().unwrap();
        let store = test_store(&dir);

        let content_ref = ContentRef::Inline {
            inline: "hello".to_string(),
        };
        let resolved = content_ref.resolve(&store).await.unwrap();
        assert_eq!(resolved, "hello");
    }

    #[tokio::test]
    async fn test_content_ref_resolve_blob() {
        let dir = TempDir::new().unwrap();
        let store = test_store(&dir);

        let data = "blob content";
        let hash = store.put(data.as_bytes(), "text/plain").await.unwrap();

        let content_ref = ContentRef::Blob {
            blob: hash,
            size: data.len() as u64,
        };
        let resolved = content_ref.resolve(&store).await.unwrap();
        assert_eq!(resolved, data);
    }

    #[tokio::test]
    async fn test_create_manifest_display_data() {
        let dir = TempDir::new().unwrap();
        let store = test_store(&dir);

        let output = serde_json::json!({
            "output_type": "display_data",
            "data": {
                "text/plain": "hello",
                "text/html": "<b>hello</b>"
            },
            "metadata": {}
        });

        let manifest = create_manifest(&output, &store, DEFAULT_INLINE_THRESHOLD)
            .await
            .unwrap();
        assert!(matches!(manifest, OutputManifest::DisplayData { .. }));
    }

    #[tokio::test]
    async fn bokeh_display_data_preserves_exec_marker_mime() {
        let dir = TempDir::new().unwrap();
        let store = test_store(&dir);

        let output = serde_json::json!({
            "output_type": "display_data",
            "data": {
                "text/html": "<div id=\"p1011\"></div>",
                "application/javascript": "Bokeh.embed.embed_items_notebook([]);",
                "application/vnd.bokehjs_exec.v0+json": ""
            },
            "metadata": {
                "application/vnd.bokehjs_exec.v0+json": { "id": "p1011" }
            }
        });

        let manifest = create_manifest(&output, &store, DEFAULT_INLINE_THRESHOLD)
            .await
            .unwrap();
        let OutputManifest::DisplayData { data, .. } = manifest else {
            panic!("expected DisplayData");
        };

        assert!(data.contains_key("application/vnd.bokehjs_exec.v0+json"));
    }

    #[tokio::test]
    async fn panel_display_data_preserves_exec_marker_mime() {
        let dir = TempDir::new().unwrap();
        let store = test_store(&dir);

        let output = serde_json::json!({
            "output_type": "display_data",
            "data": {
                "text/html": "<div id=\"p1011\"></div><script>window.__panelHtmlRan = true;</script>",
                "application/javascript": "window.__panelExecRan = true;",
                "application/vnd.holoviews_exec.v0+json": ""
            },
            "metadata": {
                "application/vnd.holoviews_exec.v0+json": { "id": "p1011" }
            }
        });

        let manifest = create_manifest(&output, &store, DEFAULT_INLINE_THRESHOLD)
            .await
            .unwrap();
        let OutputManifest::DisplayData { data, .. } = manifest else {
            panic!("expected DisplayData");
        };

        assert!(data.contains_key("application/vnd.holoviews_exec.v0+json"));
    }

    #[tokio::test]
    async fn markdown_display_data_adds_projected_plan_sibling() {
        let dir = TempDir::new().unwrap();
        let store = test_store(&dir);

        let output = serde_json::json!({
            "output_type": "display_data",
            "data": {
                "text/markdown": "- [x] ship it\n\n$z^2$",
                "text/plain": "ship it"
            },
            "metadata": {}
        });

        let manifest = create_manifest(&output, &store, DEFAULT_INLINE_THRESHOLD)
            .await
            .unwrap();
        let OutputManifest::DisplayData { data, .. } = manifest else {
            panic!("expected DisplayData");
        };

        assert!(data.contains_key("text/markdown"));
        let projected = data
            .get(MARKDOWN_PROJECTION_MIME)
            .expect("projected markdown sibling");
        let plan = projected.resolve(&store).await.unwrap();
        let plan_json: Value = serde_json::from_str(&plan).unwrap();
        assert_eq!(plan_json["version"], 1);
        assert_eq!(plan_json["engine"], "rust-native");
        let runs = plan_json["runs"].as_array().expect("projected runs");
        assert!(
            runs.iter()
                .any(|run| run["listItemChecked"] == Value::Bool(true)),
            "projected plan should preserve checked task semantics: {plan_json}"
        );
    }

    #[tokio::test]
    async fn markdown_projection_mime_stays_out_of_saved_notebooks() {
        let dir = TempDir::new().unwrap();
        let store = test_store(&dir);

        let output = serde_json::json!({
            "output_type": "execute_result",
            "execution_count": 7,
            "data": {
                "text/markdown": "# Report\n\n- [ ] follow up"
            },
            "metadata": {}
        });

        let manifest = create_manifest(&output, &store, DEFAULT_INLINE_THRESHOLD)
            .await
            .unwrap();
        let resolved = resolve_manifest(&manifest, &store).await.unwrap();
        assert_eq!(
            resolved["data"]["text/markdown"],
            "# Report\n\n- [ ] follow up"
        );
        assert!(
            resolved["data"].get(MARKDOWN_PROJECTION_MIME).is_none(),
            "internal projection MIME must not be serialized to .ipynb"
        );
    }

    #[tokio::test]
    async fn blob_markdown_waits_for_frontend_projection_after_resolution() {
        let dir = TempDir::new().unwrap();
        let store = test_store(&dir);

        let output = serde_json::json!({
            "output_type": "display_data",
            "data": {
                "text/markdown": "- [x] blob-backed"
            },
            "metadata": {}
        });

        let manifest = create_manifest(&output, &store, 0).await.unwrap();
        let OutputManifest::DisplayData { data, .. } = manifest else {
            panic!("expected DisplayData");
        };

        assert!(matches!(
            data.get("text/markdown"),
            Some(ContentRef::Blob { .. })
        ));
        assert!(
            !data.contains_key(MARKDOWN_PROJECTION_MIME),
            "manifest creation should not fetch blob markdown just to project it"
        );
    }

    #[tokio::test]
    async fn test_create_manifest_stream() {
        let dir = TempDir::new().unwrap();
        let store = test_store(&dir);

        let output = serde_json::json!({
            "output_type": "stream",
            "name": "stdout",
            "text": "hello world\n"
        });

        let manifest = create_manifest(&output, &store, DEFAULT_INLINE_THRESHOLD)
            .await
            .unwrap();
        assert!(matches!(manifest, OutputManifest::Stream { name, .. } if name == "stdout"));
    }

    #[tokio::test]
    async fn test_create_manifest_error() {
        let dir = TempDir::new().unwrap();
        let store = test_store(&dir);

        let output = serde_json::json!({
            "output_type": "error",
            "ename": "ValueError",
            "evalue": "invalid value",
            "traceback": ["line 1", "line 2"]
        });

        let manifest = create_manifest(&output, &store, DEFAULT_INLINE_THRESHOLD)
            .await
            .unwrap();
        assert!(matches!(manifest, OutputManifest::Error { ename, .. } if ename == "ValueError"));
    }

    #[tokio::test]
    async fn test_create_manifest_error_from_ipynb_synthesizes_rich_sibling() {
        // A .ipynb-loaded classic error whose traceback carries recognizable
        // frames should build an Error manifest WITH a `rich` sibling,
        // synthesized via the ANSI parser. Lets loaded-from-disk notebooks
        // render rich without per-cell parsing on the frontend.
        let dir = TempDir::new().unwrap();
        let store = test_store(&dir);

        let output = serde_json::json!({
            "output_type": "error",
            "ename": "ZeroDivisionError",
            "evalue": "division by zero",
            "traceback": [
                "Traceback (most recent call last):",
                "  File \"/tmp/foo.py\", line 10, in main",
                "    return divide(1, 0)",
                "  File \"/tmp/foo.py\", line 4, in divide",
                "    return a / b",
                "ZeroDivisionError: division by zero",
            ],
        });

        let manifest = create_manifest(&output, &store, DEFAULT_INLINE_THRESHOLD)
            .await
            .unwrap();
        let OutputManifest::Error { rich, .. } = manifest else {
            panic!("expected Error manifest");
        };
        assert!(rich.is_some(), "rich sibling should be synthesized");
    }

    #[tokio::test]
    async fn test_create_manifest_error_no_frames_no_rich_sibling() {
        // If the ANSI parser can't recover any frames, we skip the rich
        // sibling rather than emit a header-only payload.
        let dir = TempDir::new().unwrap();
        let store = test_store(&dir);

        let output = serde_json::json!({
            "output_type": "error",
            "ename": "ValueError",
            "evalue": "bad",
            "traceback": ["just some noise", "ValueError: bad"],
        });
        let manifest = create_manifest(&output, &store, DEFAULT_INLINE_THRESHOLD)
            .await
            .unwrap();
        let OutputManifest::Error { rich, .. } = manifest else {
            panic!("expected Error manifest");
        };
        assert!(rich.is_none());
    }

    #[tokio::test]
    async fn test_create_manifest_display_data_with_mime_promotes_to_error() {
        // Launcher emits display_data carrying TRACEBACK_MIME. The manifest
        // created here must be OutputManifest::Error with the rich sibling
        // carrying the payload, and classic fields populated from
        // `to_classic()` projection. On save, .ipynb will emit output_type:
        // "error" with the recovered traceback[].
        let dir = TempDir::new().unwrap();
        let store = test_store(&dir);

        let payload = serde_json::json!({
            "ename": "KeyError",
            "evalue": "'missing'",
            "frames": [{"filename": "/tmp/x.py", "lineno": 2, "name": "f"}],
            "text": "Traceback (most recent call last):\n  File \"/tmp/x.py\", line 2, in f\n    user[\"missing\"]\nKeyError: 'missing'",
        });
        let output = serde_json::json!({
            "output_type": "display_data",
            "data": { crate::user_error::TRACEBACK_MIME: payload },
        });

        let manifest = create_manifest(&output, &store, DEFAULT_INLINE_THRESHOLD)
            .await
            .unwrap();
        let OutputManifest::Error {
            ename,
            evalue,
            rich,
            ..
        } = manifest
        else {
            panic!("expected Error manifest (promoted from display_data)");
        };
        assert_eq!(ename, "KeyError");
        assert_eq!(evalue, "'missing'");
        assert!(rich.is_some(), "rich sibling should survive promotion");
    }

    #[tokio::test]
    async fn test_error_manifest_resolves_back_to_classic_ipynb_shape() {
        // End-to-end: the save path (`resolve_manifest`) strips the rich
        // sibling so .ipynb stays standards-clean. Even a promoted
        // display_data becomes output_type="error" on disk.
        let dir = TempDir::new().unwrap();
        let store = test_store(&dir);

        let payload = serde_json::json!({
            "ename": "KeyError",
            "evalue": "'missing'",
            "frames": [],
            "text": "Traceback (most recent call last):\n  File \"/tmp/x.py\", line 1, in <module>\n    user[\"missing\"]\nKeyError: 'missing'",
        });
        let output = serde_json::json!({
            "output_type": "display_data",
            "data": { crate::user_error::TRACEBACK_MIME: payload },
        });
        let manifest = create_manifest(&output, &store, DEFAULT_INLINE_THRESHOLD)
            .await
            .unwrap();
        let resolved = resolve_manifest(&manifest, &store).await.unwrap();
        assert_eq!(resolved["output_type"], "error");
        assert_eq!(resolved["ename"], "KeyError");
        assert_eq!(resolved["evalue"], "'missing'");
        assert!(resolved["traceback"].is_array());
        assert!(
            resolved.get("rich").is_none(),
            "rich sibling must not leak to .ipynb"
        );
    }

    #[tokio::test]
    async fn test_round_trip_display_data() {
        let dir = TempDir::new().unwrap();
        let store = test_store(&dir);

        let original = serde_json::json!({
            "output_type": "display_data",
            "data": {
                "text/plain": "hello",
                "text/html": "<b>hello</b>"
            },
            "metadata": {}
        });

        let manifest = create_manifest(&original, &store, DEFAULT_INLINE_THRESHOLD)
            .await
            .unwrap();
        let resolved = resolve_manifest(&manifest, &store).await.unwrap();

        assert_eq!(resolved["output_type"], "display_data");
        assert_eq!(resolved["data"]["text/plain"], "hello");
        assert_eq!(resolved["data"]["text/html"], "<b>hello</b>");
    }

    #[tokio::test]
    async fn test_round_trip_execute_result() {
        let dir = TempDir::new().unwrap();
        let store = test_store(&dir);

        let original = serde_json::json!({
            "output_type": "execute_result",
            "data": {
                "text/plain": "42"
            },
            "metadata": {},
            "execution_count": 5
        });

        let manifest = create_manifest(&original, &store, DEFAULT_INLINE_THRESHOLD)
            .await
            .unwrap();
        let resolved = resolve_manifest(&manifest, &store).await.unwrap();

        assert_eq!(resolved["output_type"], "execute_result");
        assert_eq!(resolved["data"]["text/plain"], "42");
        assert_eq!(resolved["execution_count"], 5);
    }

    #[tokio::test]
    async fn test_round_trip_stream() {
        let dir = TempDir::new().unwrap();
        let store = test_store(&dir);

        let original = serde_json::json!({
            "output_type": "stream",
            "name": "stderr",
            "text": "error message\n"
        });

        let manifest = create_manifest(&original, &store, DEFAULT_INLINE_THRESHOLD)
            .await
            .unwrap();
        let resolved = resolve_manifest(&manifest, &store).await.unwrap();

        assert_eq!(resolved["output_type"], "stream");
        assert_eq!(resolved["name"], "stderr");
        assert_eq!(resolved["text"], "error message\n");
    }

    #[tokio::test]
    async fn test_round_trip_error() {
        let dir = TempDir::new().unwrap();
        let store = test_store(&dir);

        let original = serde_json::json!({
            "output_type": "error",
            "ename": "ZeroDivisionError",
            "evalue": "division by zero",
            "traceback": ["Traceback:", "  File \"test.py\"", "ZeroDivisionError"]
        });

        let manifest = create_manifest(&original, &store, DEFAULT_INLINE_THRESHOLD)
            .await
            .unwrap();
        let resolved = resolve_manifest(&manifest, &store).await.unwrap();

        assert_eq!(resolved["output_type"], "error");
        assert_eq!(resolved["ename"], "ZeroDivisionError");
        assert_eq!(resolved["evalue"], "division by zero");
        assert!(resolved["traceback"].is_array());
        assert_eq!(resolved["traceback"].as_array().unwrap().len(), 3);
    }

    #[tokio::test]
    async fn test_small_data_inlines_large_blobs() {
        let dir = TempDir::new().unwrap();
        let store = test_store(&dir);

        // Create output with data both above and below the threshold
        let large_html = format!("<html>{}</html>", "x".repeat(2000));
        let output = serde_json::json!({
            "output_type": "display_data",
            "data": {
                "text/plain": "small",
                "text/html": large_html
            },
            "metadata": {}
        });

        let manifest = create_manifest(&output, &store, DEFAULT_INLINE_THRESHOLD)
            .await
            .unwrap();

        if let OutputManifest::DisplayData { data, .. } = manifest {
            // text/plain should be inlined (< 1KB)
            assert!(data.get("text/plain").unwrap().is_inline());
            // text/html should be a blob (> 1KB)
            assert!(!data.get("text/html").unwrap().is_inline());
        } else {
            panic!("Expected DisplayData manifest");
        }
    }

    #[tokio::test]
    async fn test_stream_text_array_normalization() {
        let dir = TempDir::new().unwrap();
        let store = test_store(&dir);

        // Jupyter sometimes sends text as array of strings
        let output = serde_json::json!({
            "output_type": "stream",
            "name": "stdout",
            "text": ["line 1\n", "line 2\n"]
        });

        let manifest = create_manifest(&output, &store, DEFAULT_INLINE_THRESHOLD)
            .await
            .unwrap();
        let resolved = resolve_manifest(&manifest, &store).await.unwrap();

        assert_eq!(resolved["text"], "line 1\nline 2\n");
    }

    // ── Binary blob tests ───────────────────────────────────────────

    #[tokio::test]
    async fn test_from_binary_always_uses_blob() {
        let dir = TempDir::new().unwrap();
        let store = test_store(&dir);

        // Even tiny binary data should go to blob (no inline threshold)
        let tiny_png = b"\x89PNG\r\n\x1a\n";
        let content_ref = ContentRef::from_binary(tiny_png, "image/png", &store)
            .await
            .unwrap();

        assert!(
            !content_ref.is_inline(),
            "Binary content should always use blob, never inline"
        );
        if let ContentRef::Blob { size, .. } = &content_ref {
            assert_eq!(*size, tiny_png.len() as u64);
        }
    }

    #[tokio::test]
    async fn test_binary_round_trip_base64() {
        let dir = TempDir::new().unwrap();
        let store = test_store(&dir);

        // Known bytes → store as blob → resolve back as base64
        let raw_bytes: Vec<u8> = (0..=255).collect();
        let content_ref = ContentRef::from_binary(&raw_bytes, "image/png", &store)
            .await
            .unwrap();

        let base64_result = content_ref.resolve_binary_as_base64(&store).await.unwrap();

        // Decode the base64 and verify it matches the original bytes
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(&base64_result)
            .unwrap();
        assert_eq!(decoded, raw_bytes);
    }

    #[tokio::test]
    async fn test_binary_display_data_round_trip() {
        let dir = TempDir::new().unwrap();
        let store = test_store(&dir);

        // Simulate what the kernel sends: base64-encoded PNG in a display_data
        let raw_pixels = vec![0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
        let base64_from_kernel = base64::engine::general_purpose::STANDARD.encode(&raw_pixels);

        let output = serde_json::json!({
            "output_type": "display_data",
            "data": {
                "text/plain": "<Figure>",
                "image/png": base64_from_kernel
            },
            "metadata": {}
        });

        // Create manifest (should base64-decode the PNG and store raw bytes)
        let manifest = create_manifest(&output, &store, DEFAULT_INLINE_THRESHOLD)
            .await
            .unwrap();

        // Resolve manifest (should base64-encode raw bytes back for nbformat)
        let resolved = resolve_manifest(&manifest, &store).await.unwrap();

        assert_eq!(resolved["output_type"], "display_data");
        assert_eq!(resolved["data"]["text/plain"], "<Figure>");
        // The resolved base64 should match what the kernel originally sent
        assert_eq!(resolved["data"]["image/png"], base64_from_kernel);
    }

    // ── Manifest JSON serialization tests ───────────────────────────

    #[tokio::test]
    async fn test_manifest_to_json() {
        let dir = TempDir::new().unwrap();
        let store = test_store(&dir);

        let output = serde_json::json!({
            "output_type": "stream",
            "name": "stdout",
            "text": "hello\n"
        });

        let manifest = create_manifest(&output, &store, DEFAULT_INLINE_THRESHOLD)
            .await
            .unwrap();
        let json_value = manifest.to_json();

        assert_eq!(json_value["output_type"], "stream");
        assert_eq!(json_value["name"], "stdout");
        // Small text should be inlined
        assert_eq!(json_value["text"]["inline"], "hello\n");
    }

    #[tokio::test]
    async fn test_manifest_to_json_blob_ref() {
        let dir = TempDir::new().unwrap();
        let store = test_store(&dir);

        // Use threshold of 0 to force everything to blob
        let output = serde_json::json!({
            "output_type": "stream",
            "name": "stdout",
            "text": "hello\n"
        });

        let manifest = create_manifest(&output, &store, 0).await.unwrap();
        let json_value = manifest.to_json();

        assert_eq!(json_value["output_type"], "stream");
        assert_eq!(json_value["name"], "stdout");
        // With threshold=0, text should be a blob ref
        assert!(json_value["text"]["blob"].is_string());
        assert!(json_value["text"]["size"].is_number());
    }

    #[tokio::test]
    async fn test_manifest_to_json_round_trip() {
        let dir = TempDir::new().unwrap();
        let store = test_store(&dir);

        let output = serde_json::json!({
            "output_type": "display_data",
            "data": {
                "text/plain": "test"
            },
            "metadata": {}
        });

        let manifest = create_manifest(&output, &store, DEFAULT_INLINE_THRESHOLD)
            .await
            .unwrap();
        let json_value = manifest.to_json();

        // Should be deserializable back to OutputManifest
        let roundtripped: OutputManifest = serde_json::from_value(json_value).unwrap();
        let resolved = resolve_manifest(&roundtripped, &store).await.unwrap();

        assert_eq!(resolved["output_type"], "display_data");
        assert_eq!(resolved["data"]["text/plain"], "test");
    }

    #[tokio::test]
    async fn create_manifest_with_redactor_redacts_stream_blob_and_preview() {
        let dir = TempDir::new().unwrap();
        let store = test_store(&dir);
        let secret = "secret-token-123";
        let redactor = OutputRedactor::from_values_for_test(vec![secret.to_string()]);
        let output = serde_json::json!({
            "output_type": "stream",
            "name": "stdout",
            "text": format!("before {secret} after")
        });

        let manifest = create_manifest_with_redactor(&output, &store, 0, &redactor)
            .await
            .unwrap();

        let OutputManifest::Stream {
            text, llm_preview, ..
        } = &manifest
        else {
            panic!("expected stream manifest");
        };
        let resolved_text = text.resolve(&store).await.unwrap();
        assert_eq!(resolved_text, "before [redacted env] after");
        assert!(!resolved_text.contains(secret));
        let preview = llm_preview.as_ref().expect("blob stream has preview");
        assert!(preview
            .head
            .contains(crate::output_redaction::REDACTION_MARKER));
        assert!(!preview.head.contains(secret));
    }

    #[tokio::test]
    async fn create_manifest_with_disabled_redactor_preserves_output_text() {
        let dir = TempDir::new().unwrap();
        let store = test_store(&dir);
        let secret = "secret-token-123";
        let redactor = OutputRedactor::disabled();
        let output = serde_json::json!({
            "output_id": "stream-1",
            "output_type": "stream",
            "name": "stdout",
            "text": format!("before {secret} after")
        });

        let direct = create_manifest(&output, &store, DEFAULT_INLINE_THRESHOLD)
            .await
            .unwrap();
        let manifest =
            create_manifest_with_redactor(&output, &store, DEFAULT_INLINE_THRESHOLD, &redactor)
                .await
                .unwrap();
        assert_eq!(manifest.to_json(), direct.to_json());

        let resolved = resolve_manifest(&manifest, &store).await.unwrap();
        assert_eq!(resolved["text"], format!("before {secret} after"));
    }

    #[tokio::test]
    async fn create_manifest_with_redactor_redacts_textual_outputs_and_metadata() {
        let dir = TempDir::new().unwrap();
        let store = test_store(&dir);
        let secret = "secret-token-123";
        let redactor = OutputRedactor::from_values_for_test(vec![secret.to_string()]);
        let binary = base64::engine::general_purpose::STANDARD.encode(secret);

        let display = serde_json::json!({
            "output_type": "display_data",
            "data": {
                "text/plain": format!("plain {secret}"),
                "application/json": { "token": secret },
                "text/html": format!("<b>{secret}</b>"),
                "image/svg+xml": format!("<svg><text>{secret}</text></svg>"),
                "image/png": binary,
            },
            "metadata": {
                "text/plain": { "label": secret },
                "application/json": { "hint": secret }
            }
        });

        let manifest =
            create_manifest_with_redactor(&display, &store, DEFAULT_INLINE_THRESHOLD, &redactor)
                .await
                .unwrap();
        let resolved = resolve_manifest(&manifest, &store).await.unwrap();
        assert_eq!(resolved["data"]["text/plain"], "plain [redacted env]");
        assert_eq!(
            resolved["data"]["application/json"]["token"],
            "[redacted env]"
        );
        assert_eq!(resolved["data"]["text/html"], "<b>[redacted env]</b>");
        assert_eq!(
            resolved["data"]["image/svg+xml"],
            "<svg><text>[redacted env]</text></svg>"
        );
        assert_eq!(resolved["data"]["image/png"], display["data"]["image/png"]);
        assert_eq!(
            resolved["metadata"]["text/plain"]["label"],
            "[redacted env]"
        );
        assert_eq!(
            resolved["metadata"]["application/json"]["hint"],
            "[redacted env]"
        );

        let execute = serde_json::json!({
            "output_type": "execute_result",
            "execution_count": 1,
            "data": { "text/plain": format!("result {secret}") },
            "metadata": { "text/plain": { "title": secret } }
        });
        let manifest =
            create_manifest_with_redactor(&execute, &store, DEFAULT_INLINE_THRESHOLD, &redactor)
                .await
                .unwrap();
        let resolved = resolve_manifest(&manifest, &store).await.unwrap();
        assert_eq!(resolved["data"]["text/plain"], "result [redacted env]");
        assert_eq!(
            resolved["metadata"]["text/plain"]["title"],
            "[redacted env]"
        );
    }

    #[tokio::test]
    async fn create_manifest_with_redactor_redacts_errors_and_rich_tracebacks() {
        let dir = TempDir::new().unwrap();
        let store = test_store(&dir);
        let secret = "secret-token-123";
        let redactor = OutputRedactor::from_values_for_test(vec![secret.to_string()]);

        let error = serde_json::json!({
            "output_type": "error",
            "ename": format!("SecretError {secret}"),
            "evalue": format!("bad {secret}"),
            "traceback": [format!("Traceback {secret}")]
        });
        let manifest =
            create_manifest_with_redactor(&error, &store, DEFAULT_INLINE_THRESHOLD, &redactor)
                .await
                .unwrap();
        let resolved = resolve_manifest(&manifest, &store).await.unwrap();
        assert_eq!(resolved["ename"], "SecretError [redacted env]");
        assert_eq!(resolved["evalue"], "bad [redacted env]");
        assert_eq!(resolved["traceback"][0], "Traceback [redacted env]");

        let rich = serde_json::json!({
            "output_type": "display_data",
            "data": {
                crate::user_error::TRACEBACK_MIME: {
                    "ename": format!("SecretError {secret}"),
                    "evalue": format!("bad {secret}"),
                    "frames": [{
                        "filename": "cell.py",
                        "lineno": 1,
                        "name": "<module>",
                        "lines": [{ "lineno": 1, "source": format!("raise {secret}"), "highlight": true }]
                    }],
                    "language": "python",
                    "text": format!("Traceback\\n{secret}\\n")
                }
            },
            "metadata": {}
        });
        let manifest =
            create_manifest_with_redactor(&rich, &store, DEFAULT_INLINE_THRESHOLD, &redactor)
                .await
                .unwrap();
        let OutputManifest::Error { rich, .. } = &manifest else {
            panic!("expected rich traceback to promote to error");
        };
        let rich_json = rich
            .as_ref()
            .expect("rich payload should be stored")
            .resolve(&store)
            .await
            .unwrap();
        assert!(rich_json.contains(crate::output_redaction::REDACTION_MARKER));
        assert!(!rich_json.contains(secret));
        let resolved = resolve_manifest(&manifest, &store).await.unwrap();
        assert_eq!(resolved["evalue"], "bad [redacted env]");
        assert!(!serde_json::to_string(&resolved).unwrap().contains(secret));
    }

    // ── get_display_id / update tests ───────────────────────────────

    #[tokio::test]
    async fn test_get_display_id() {
        let dir = TempDir::new().unwrap();
        let store = test_store(&dir);

        let output = serde_json::json!({
            "output_type": "display_data",
            "data": {"text/plain": "hi"},
            "metadata": {},
            "transient": {"display_id": "my-display"}
        });

        let manifest = create_manifest(&output, &store, DEFAULT_INLINE_THRESHOLD)
            .await
            .unwrap();
        assert_eq!(get_display_id(&manifest), Some("my-display".to_string()));

        // Stream outputs have no display_id
        let stream_output = serde_json::json!({
            "output_type": "stream",
            "name": "stdout",
            "text": "hi"
        });
        let stream_manifest = create_manifest(&stream_output, &store, DEFAULT_INLINE_THRESHOLD)
            .await
            .unwrap();
        assert_eq!(get_display_id(&stream_manifest), None);
    }

    #[tokio::test]
    async fn test_update_manifest_display_data() {
        let dir = TempDir::new().unwrap();
        let store = test_store(&dir);

        let output = serde_json::json!({
            "output_type": "display_data",
            "data": {"text/plain": "old"},
            "metadata": {},
            "transient": {"display_id": "my-display"}
        });

        let manifest = create_manifest(&output, &store, DEFAULT_INLINE_THRESHOLD)
            .await
            .unwrap();

        let new_data = serde_json::json!({"text/plain": "new"});
        let new_metadata = serde_json::Map::new();

        let updated = update_manifest_display_data(
            &manifest,
            "my-display",
            &new_data,
            &new_metadata,
            &store,
            DEFAULT_INLINE_THRESHOLD,
        )
        .await
        .unwrap();

        assert!(updated.is_some());
        let updated = updated.unwrap();
        let resolved = resolve_manifest(&updated, &store).await.unwrap();
        assert_eq!(resolved["data"]["text/plain"], "new");

        // Non-matching display_id returns None
        let not_updated = update_manifest_display_data(
            &manifest,
            "wrong-id",
            &new_data,
            &new_metadata,
            &store,
            DEFAULT_INLINE_THRESHOLD,
        )
        .await
        .unwrap();
        assert!(not_updated.is_none());
    }

    #[tokio::test]
    async fn update_manifest_display_data_with_redactor_redacts_text_and_metadata() {
        let dir = TempDir::new().unwrap();
        let store = test_store(&dir);
        let secret = "secret-token-123";
        let redactor = OutputRedactor::from_values_for_test(vec![secret.to_string()]);

        let output = serde_json::json!({
            "output_type": "display_data",
            "data": {"text/plain": "old"},
            "metadata": {},
            "transient": {"display_id": "my-display"}
        });
        let manifest = create_manifest(&output, &store, DEFAULT_INLINE_THRESHOLD)
            .await
            .unwrap();

        let new_data = serde_json::json!({
            "text/plain": format!("new {secret}"),
            "application/json": { "token": secret },
            "image/png": base64::engine::general_purpose::STANDARD.encode(secret),
        });
        let mut new_metadata = serde_json::Map::new();
        new_metadata.insert(
            "text/plain".to_string(),
            serde_json::json!({ "label": secret }),
        );

        let updated = update_manifest_display_data_with_redactor(
            &manifest,
            "my-display",
            &new_data,
            &new_metadata,
            &store,
            DEFAULT_INLINE_THRESHOLD,
            &redactor,
        )
        .await
        .unwrap()
        .expect("matching display id should update");
        let resolved = resolve_manifest(&updated, &store).await.unwrap();
        assert_eq!(resolved["data"]["text/plain"], "new [redacted env]");
        assert_eq!(
            resolved["data"]["application/json"]["token"],
            "[redacted env]"
        );
        assert_eq!(resolved["data"]["image/png"], new_data["image/png"]);
        assert_eq!(
            resolved["metadata"]["text/plain"]["label"],
            "[redacted env]"
        );
    }

    #[tokio::test]
    async fn test_update_manifest_promotes_blob_ref_mime() {
        // Regression for task #14: `DisplayHandle.update()` previously went
        // through a duplicate data-bundle converter that didn't promote
        // `application/vnd.nteract.blob-ref+json` entries to their wrapped
        // content type. dx parquet outputs stayed as raw ref JSON after
        // update; only the initial display path promoted.
        let dir = TempDir::new().unwrap();
        let store = test_store(&dir);

        // Seed the blob store with a payload and get its hash (mimics the
        // kernel-side `nteract.dx.blob` upload that happens before the
        // display_data message lands).
        let payload_bytes = b"fake-parquet-bytes-for-the-test";
        let hash = store
            .put(payload_bytes, "application/vnd.apache.parquet")
            .await
            .unwrap();

        // Initial display_data: a blob-ref entry wrapping parquet.
        let initial = serde_json::json!({
            "output_type": "display_data",
            "data": {
                "application/vnd.nteract.blob-ref+json": {
                    "hash": hash,
                    "content_type": "application/vnd.apache.parquet",
                    "size": payload_bytes.len(),
                }
            },
            "metadata": {},
            "transient": { "display_id": "my-df" }
        });
        let manifest = create_manifest(&initial, &store, DEFAULT_INLINE_THRESHOLD)
            .await
            .unwrap();

        // An update comes in with a new blob-ref pointing at the same hash
        // (it would be a fresh hash in practice, but reuse for simplicity).
        let new_data = serde_json::json!({
            "application/vnd.nteract.blob-ref+json": {
                "hash": hash,
                "content_type": "application/vnd.apache.parquet",
                "size": payload_bytes.len(),
                "summary": {
                    "total_rows": 5,
                    "included_rows": 5,
                    "sampled": false,
                    "sample_strategy": "none"
                },
                "query": { "projection": ["a", "b"] },
            }
        });

        let updated = update_manifest_display_data(
            &manifest,
            "my-df",
            &new_data,
            &serde_json::Map::new(),
            &store,
            DEFAULT_INLINE_THRESHOLD,
        )
        .await
        .unwrap()
        .expect("update should produce a manifest");

        // After update, the manifest's data map MUST contain the wrapped
        // content-type, not the raw blob-ref MIME. This is the fix: before
        // this change, the update path stored the ref MIME as-is.
        let OutputManifest::DisplayData { data, metadata, .. } = updated else {
            panic!("expected DisplayData variant");
        };
        assert!(
            data.contains_key("application/vnd.apache.parquet"),
            "update must promote blob-ref to wrapped content type; got keys: {:?}",
            data.keys().collect::<Vec<_>>()
        );
        assert!(
            !data.contains_key("application/vnd.nteract.blob-ref+json"),
            "raw blob-ref MIME must not appear in promoted manifest"
        );
        assert_eq!(
            metadata["application/vnd.apache.parquet"]["nteract"]["summary"]["total_rows"],
            5
        );
        assert_eq!(
            metadata["application/vnd.apache.parquet"]["nteract"]["query"]["projection"][0],
            "a"
        );
    }

    #[test]
    fn test_is_binary_mime() {
        // Binary image types
        assert!(is_binary_mime("image/png"));
        assert!(is_binary_mime("image/jpeg"));
        assert!(is_binary_mime("image/gif"));
        assert!(is_binary_mime("image/webp"));

        // SVG is text (plain XML in Jupyter)
        assert!(!is_binary_mime("image/svg+xml"));

        // Audio/video
        assert!(is_binary_mime("audio/mpeg"));
        assert!(is_binary_mime("video/mp4"));

        // Binary application types
        assert!(is_binary_mime("application/pdf"));
        assert!(is_binary_mime("application/octet-stream"));
        assert!(is_binary_mime("application/vnd.apache.arrow.stream"));
        assert!(is_binary_mime("application/wasm"));

        // Text-like application types
        assert!(!is_binary_mime("application/json"));
        assert!(!is_binary_mime("application/javascript"));
        assert!(!is_binary_mime("application/xml"));
        assert!(!is_binary_mime("application/vnd.vegalite.v5+json"));
        assert!(!is_binary_mime("application/xhtml+xml"));

        // Text types
        assert!(!is_binary_mime("text/plain"));
        assert!(!is_binary_mime("text/html"));
        assert!(!is_binary_mime("text/latex"));
    }

    // ── Ref-MIME save whitelist (Spec 2) ────────────────────────────

    #[tokio::test]
    async fn test_resolve_data_bundle_emits_blob_ref_for_whitelisted_mime() {
        let dir = TempDir::new().unwrap();
        let store = test_store(&dir);

        let raw = b"PAR1-parquet-payload-bytes";
        let hash = store
            .put(raw, "application/vnd.apache.parquet")
            .await
            .unwrap();

        let mut data = HashMap::new();
        data.insert(
            "application/vnd.apache.parquet".to_string(),
            ContentRef::Blob {
                blob: hash.clone(),
                size: raw.len() as u64,
            },
        );
        data.insert(
            "text/plain".to_string(),
            ContentRef::Inline {
                inline: "DataFrame (pandas): 3 rows × 2 columns".to_string(),
            },
        );

        let resolved = resolve_data_bundle(&data, &store).await.unwrap();

        // Original whitelisted MIME key is absent; BLOB_REF_MIME took its place.
        assert!(
            !resolved.contains_key("application/vnd.apache.parquet"),
            "whitelisted MIME should be rewritten, not kept: {:?}",
            resolved.keys().collect::<Vec<_>>()
        );
        let ref_entry = resolved
            .get(BLOB_REF_MIME)
            .expect("BLOB_REF_MIME entry present");
        assert_eq!(ref_entry["hash"], hash);
        assert_eq!(ref_entry["content_type"], "application/vnd.apache.parquet");
        assert_eq!(ref_entry["size"], raw.len());

        // Non-binary siblings are untouched.
        assert_eq!(
            resolved.get("text/plain").and_then(|v| v.as_str()),
            Some("DataFrame (pandas): 3 rows × 2 columns")
        );
    }

    #[tokio::test]
    async fn test_resolve_data_bundle_emits_blob_ref_for_arrow_stream() {
        let dir = TempDir::new().unwrap();
        let store = test_store(&dir);

        let raw = b"ARROW1-stream-payload-bytes";
        let hash = store
            .put(raw, "application/vnd.apache.arrow.stream")
            .await
            .unwrap();

        let mut data = HashMap::new();
        data.insert(
            "application/vnd.apache.arrow.stream".to_string(),
            ContentRef::Blob {
                blob: hash.clone(),
                size: raw.len() as u64,
            },
        );
        data.insert(
            "text/plain".to_string(),
            ContentRef::Inline {
                inline: "pyarrow.Table\nid: int64".to_string(),
            },
        );

        let resolved = resolve_data_bundle(&data, &store).await.unwrap();

        assert!(!resolved.contains_key("application/vnd.apache.arrow.stream"));
        let ref_entry = resolved
            .get(BLOB_REF_MIME)
            .expect("BLOB_REF_MIME entry present");
        assert_eq!(ref_entry["hash"], hash);
        assert_eq!(
            ref_entry["content_type"],
            "application/vnd.apache.arrow.stream"
        );
        assert_eq!(ref_entry["size"], raw.len());
        assert_eq!(
            resolved.get("text/plain").and_then(|v| v.as_str()),
            Some("pyarrow.Table\nid: int64")
        );
    }

    #[tokio::test]
    async fn test_resolve_data_bundle_keeps_multiple_table_payloads() {
        let dir = TempDir::new().unwrap();
        let store = test_store(&dir);

        let arrow = b"ARROW1-stream-payload-bytes";
        let arrow_hash = store
            .put(arrow, "application/vnd.apache.arrow.stream")
            .await
            .unwrap();
        let parquet = b"PAR1-parquet-payload-bytes";
        let parquet_hash = store
            .put(parquet, "application/vnd.apache.parquet")
            .await
            .unwrap();

        let mut data = HashMap::new();
        data.insert(
            "application/vnd.apache.arrow.stream".to_string(),
            ContentRef::Blob {
                blob: arrow_hash.clone(),
                size: arrow.len() as u64,
            },
        );
        data.insert(
            "application/vnd.apache.parquet".to_string(),
            ContentRef::Blob {
                blob: parquet_hash,
                size: parquet.len() as u64,
            },
        );

        let resolved = resolve_data_bundle(&data, &store).await.unwrap();

        assert!(!resolved.contains_key("application/vnd.apache.arrow.stream"));
        assert!(
            resolved
                .get("application/vnd.apache.parquet")
                .and_then(|v| v.as_str())
                .is_some(),
            "secondary whitelisted table payload should be base64-inlined, not dropped"
        );
        let ref_entry = resolved
            .get(BLOB_REF_MIME)
            .expect("BLOB_REF_MIME entry present");
        assert_eq!(ref_entry["hash"], arrow_hash);
        assert_eq!(
            ref_entry["content_type"],
            "application/vnd.apache.arrow.stream"
        );
        assert_eq!(ref_entry["size"], arrow.len());
    }

    #[tokio::test]
    async fn test_resolve_data_bundle_non_whitelisted_binary_stays_base64() {
        let dir = TempDir::new().unwrap();
        let store = test_store(&dir);

        // A "large" image blob — whitelist-based externalization only applies
        // to table payloads, so images keep the classic base64 path
        // regardless of size.
        let raw = vec![0xAAu8; 64 * 1024];
        let content_ref = ContentRef::from_binary(&raw, "image/png", &store)
            .await
            .unwrap();

        let mut data = HashMap::new();
        data.insert("image/png".to_string(), content_ref);

        let resolved = resolve_data_bundle(&data, &store).await.unwrap();

        assert!(
            !resolved.contains_key(BLOB_REF_MIME),
            "non-whitelisted binary must NOT emit BLOB_REF_MIME"
        );
        let b64 = resolved
            .get("image/png")
            .and_then(|v| v.as_str())
            .expect("image/png should be present as base64 string");
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(b64)
            .unwrap();
        assert_eq!(decoded, raw);
    }

    #[tokio::test]
    async fn test_resolve_data_bundle_round_trip_blob_ref() {
        let dir = TempDir::new().unwrap();
        let store = test_store(&dir);

        // Pre-populate a blob that will become a blob-ref on save.
        let raw = b"PAR1-this-payload-is-larger-than-sixteen-bytes-for-sure";
        let hash = store
            .put(raw, "application/vnd.apache.parquet")
            .await
            .unwrap();

        // Initial manifest: a display_data holding a parquet ContentRef::Blob
        // directly (mimics dx.display having already uploaded the payload).
        let mut data = HashMap::new();
        data.insert(
            "application/vnd.apache.parquet".to_string(),
            ContentRef::Blob {
                blob: hash.clone(),
                size: raw.len() as u64,
            },
        );
        data.insert(
            "text/html".to_string(),
            ContentRef::Inline {
                inline: "<table/>".to_string(),
            },
        );
        let manifest_a = OutputManifest::DisplayData {
            output_id: uuid::Uuid::new_v4().to_string(),
            data,
            metadata: HashMap::new(),
            transient: TransientData::default(),
        };

        // Resolve → save-shape JSON (ref-MIME appears).
        let saved = resolve_manifest(&manifest_a, &store).await.unwrap();
        assert!(saved["data"].get(BLOB_REF_MIME).is_some());
        assert!(saved["data"]
            .get("application/vnd.apache.parquet")
            .is_none());

        // Load that JSON back via create_manifest → ContentRef::Blob composed
        // under the original content_type. Round-trip should land on an
        // equivalent manifest shape.
        let reloaded = create_manifest(&saved, &store, DEFAULT_INLINE_THRESHOLD)
            .await
            .unwrap();
        match reloaded {
            OutputManifest::DisplayData { data, .. } => {
                assert!(!data.contains_key(BLOB_REF_MIME));
                let parquet = data
                    .get("application/vnd.apache.parquet")
                    .expect("parquet key restored on load");
                match parquet {
                    ContentRef::Blob { blob, size } => {
                        assert_eq!(blob, &hash);
                        assert_eq!(*size, raw.len() as u64);
                    }
                    other => panic!("expected ContentRef::Blob, got {other:?}"),
                }
                // Sibling HTML survived as well.
                assert!(data.contains_key("text/html"));
            }
            other => panic!("expected DisplayData, got {other:?}"),
        }

        // And saving the reloaded manifest again gives the same shape
        // (idempotent under repeated save/load cycles).
        let saved_again = resolve_manifest(
            &create_manifest(&saved, &store, DEFAULT_INLINE_THRESHOLD)
                .await
                .unwrap(),
            &store,
        )
        .await
        .unwrap();
        assert_eq!(
            saved_again["data"][BLOB_REF_MIME],
            saved["data"][BLOB_REF_MIME]
        );
    }

    #[tokio::test]
    async fn test_resolve_data_bundle_externalizes_arrow_stream_manifest_chunks() {
        let dir = TempDir::new().unwrap();
        let store = test_store(&dir);

        let first = b"arrow-stream-chunk-1";
        let second = b"arrow-stream-chunk-2";
        let first_hash = store
            .put(first, "application/vnd.apache.arrow.stream")
            .await
            .unwrap();
        let second_hash = store
            .put(second, "application/vnd.apache.arrow.stream")
            .await
            .unwrap();
        let manifest = serde_json::json!({
            "version": 1,
            "kind": "arrow-stream",
            "complete": true,
            "row_count": 10,
            "schema": {"hash": "schema-fingerprint-only"},
            "chunks": [
                {"hash": first_hash, "size": first.len(), "row_count": 5},
                {"hash": second_hash, "size": second.len(), "row_count": 5}
            ],
            "summary": {"columns": 2},
            "unknown_future_field": {"keep": true}
        });

        let mut data = HashMap::new();
        data.insert(
            "application/vnd.nteract.arrow-stream-manifest+json".to_string(),
            ContentRef::Inline {
                inline: manifest.to_string(),
            },
        );
        data.insert(
            "text/plain".to_string(),
            ContentRef::Inline {
                inline: "10 rows x 2 columns".to_string(),
            },
        );

        let resolved = resolve_data_bundle(&data, &store).await.unwrap();
        let saved_manifest = resolved
            .get("application/vnd.nteract.arrow-stream-manifest+json")
            .expect("manifest MIME should be preserved");

        assert_eq!(saved_manifest["chunks"][0]["blob"], first_hash);
        assert_eq!(saved_manifest["chunks"][0]["size"], first.len());
        assert_eq!(
            saved_manifest["chunks"][0]["content_type"],
            "application/vnd.apache.arrow.stream"
        );
        assert!(saved_manifest["chunks"][0].get("hash").is_none());
        assert_eq!(saved_manifest["chunks"][1]["blob"], second_hash);
        assert_eq!(
            saved_manifest["schema"]["hash"], "schema-fingerprint-only",
            "schema.hash is a fingerprint, not a blob ref"
        );
        assert_eq!(saved_manifest["unknown_future_field"]["keep"], true);
        assert_eq!(
            resolved.get("text/plain").and_then(|v| v.as_str()),
            Some("10 rows x 2 columns")
        );
    }

    #[tokio::test]
    async fn arrow_manifest_roundtrip_preserves_explicit_content_types() {
        let dir = TempDir::new().unwrap();
        let store = test_store(&dir);
        let hash = store.put(b"chunk", ARROW_STREAM_MIME).await.unwrap();
        for explicit in [
            json!(ARROW_STREAM_MIME),
            json!("application/conflicting"),
            Value::Null,
        ] {
            let mut manifest = json!({"chunks":[{"hash":hash,"size":5,"content_type":explicit}]});
            externalize_arrow_manifest_refs(&mut manifest, &store)
                .await
                .unwrap();
            assert_eq!(manifest["chunks"][0]["content_type"], explicit);
            assert!(restore_arrow_manifest_refs(&mut manifest, &store).unwrap());
            assert_eq!(manifest["chunks"][0]["content_type"], explicit);
        }
    }

    #[tokio::test]
    async fn test_create_manifest_restores_arrow_stream_manifest_chunk_refs() {
        let dir = TempDir::new().unwrap();
        let store = test_store(&dir);

        let raw = b"arrow-stream-chunk";
        let hash = store
            .put(raw, "application/vnd.apache.arrow.stream")
            .await
            .unwrap();
        let output = serde_json::json!({
            "output_type": "display_data",
            "data": {
                "application/vnd.nteract.arrow-stream-manifest+json": {
                    "version": 1,
                    "chunks": [
                        {
                            "blob": hash,
                            "size": raw.len(),
                            "content_type": "application/vnd.apache.arrow.stream",
                            "row_count": 7
                        }
                    ],
                    "schema": {"hash": "schema-fingerprint-only"}
                },
                "text/plain": "7 rows x 1 column"
            },
            "metadata": {}
        });

        let manifest = create_manifest(&output, &store, DEFAULT_INLINE_THRESHOLD)
            .await
            .unwrap();
        let OutputManifest::DisplayData { data, .. } = manifest else {
            panic!("expected display data manifest");
        };
        let content = data
            .get("application/vnd.nteract.arrow-stream-manifest+json")
            .expect("manifest MIME should survive load")
            .resolve(&store)
            .await
            .unwrap();
        let runtime_manifest: Value = serde_json::from_str(&content).unwrap();

        assert_eq!(runtime_manifest["chunks"][0]["hash"], hash);
        assert_eq!(runtime_manifest["chunks"][0]["size"], raw.len());
        assert_eq!(runtime_manifest["chunks"][0]["row_count"], 7);
        assert!(runtime_manifest["chunks"][0].get("blob").is_none());
        assert_eq!(
            runtime_manifest["chunks"][0]["content_type"],
            "application/vnd.apache.arrow.stream"
        );
        assert_eq!(
            runtime_manifest["schema"]["hash"],
            "schema-fingerprint-only"
        );
        assert!(data.contains_key("text/plain"));
    }

    #[tokio::test]
    async fn test_resolve_data_bundle_errors_for_missing_arrow_manifest_chunk_blob() {
        let dir = TempDir::new().unwrap();
        let store = test_store(&dir);
        let manifest = serde_json::json!({
            "version": 1,
            "chunks": [{"hash": "0".repeat(64), "size": 12}]
        });
        let mut data = HashMap::new();
        data.insert(
            "application/vnd.nteract.arrow-stream-manifest+json".to_string(),
            ContentRef::Inline {
                inline: manifest.to_string(),
            },
        );

        let err = resolve_data_bundle(&data, &store).await.unwrap_err();

        assert_eq!(err.kind(), io::ErrorKind::NotFound);
        assert!(
            err.to_string()
                .contains("arrow manifest references missing blob"),
            "unexpected error: {err}"
        );
    }

    #[tokio::test]
    async fn test_create_manifest_drops_arrow_manifest_with_missing_chunk_blob() {
        let dir = TempDir::new().unwrap();
        let store = test_store(&dir);
        let output = serde_json::json!({
            "output_type": "display_data",
            "data": {
                "application/vnd.nteract.arrow-stream-manifest+json": {
                    "version": 1,
                    "chunks": [
                        {
                            "blob": "0".repeat(64),
                            "size": 12,
                            "content_type": "application/vnd.apache.arrow.stream"
                        }
                    ]
                },
                "text/plain": "fallback survives"
            },
            "metadata": {}
        });

        let manifest = create_manifest(&output, &store, DEFAULT_INLINE_THRESHOLD)
            .await
            .unwrap();
        let OutputManifest::DisplayData { data, .. } = manifest else {
            panic!("expected display data manifest");
        };

        assert!(
            !data.contains_key("application/vnd.nteract.arrow-stream-manifest+json"),
            "unloadable manifest MIME should be dropped without removing fallback siblings"
        );
        assert!(data.contains_key("text/plain"));
    }

    #[tokio::test]
    async fn small_stream_has_no_preview() {
        let dir = TempDir::new().unwrap();
        let store = test_store(&dir);
        let out = serde_json::json!({
            "output_type": "stream",
            "name": "stdout",
            "text": "hello\n",
        });
        let m = create_manifest(&out, &store, DEFAULT_INLINE_THRESHOLD)
            .await
            .unwrap();
        let OutputManifest::Stream {
            text, llm_preview, ..
        } = m
        else {
            panic!("expected Stream");
        };
        assert!(matches!(text, ContentRef::Inline { .. }));
        assert!(llm_preview.is_none());
    }

    #[tokio::test]
    async fn large_stream_has_preview() {
        let dir = TempDir::new().unwrap();
        let store = test_store(&dir);
        let big = (0..500).map(|i| format!("line {i}\n")).collect::<String>();
        let out = serde_json::json!({
            "output_type": "stream",
            "name": "stdout",
            "text": big.clone(),
        });
        let m = create_manifest(&out, &store, DEFAULT_INLINE_THRESHOLD)
            .await
            .unwrap();
        let OutputManifest::Stream {
            text, llm_preview, ..
        } = m
        else {
            panic!("expected Stream");
        };
        assert!(matches!(text, ContentRef::Blob { .. }));
        let p = llm_preview.expect("preview when blob-stored");
        assert_eq!(p.total_lines, 500);
        assert_eq!(p.total_bytes, big.len() as u64);
        assert!(p.head.starts_with("line 0\n"));
        assert!(p.tail.trim_end().ends_with("line 499"));
    }

    #[tokio::test]
    async fn small_error_has_no_preview() {
        let dir = TempDir::new().unwrap();
        let store = test_store(&dir);
        let out = serde_json::json!({
            "output_type": "error",
            "ename": "NameError",
            "evalue": "x",
            "traceback": ["frame 1", "frame 2"],
        });
        let m = create_manifest(&out, &store, DEFAULT_INLINE_THRESHOLD)
            .await
            .unwrap();
        let OutputManifest::Error {
            traceback,
            llm_preview,
            ..
        } = m
        else {
            panic!("expected Error");
        };
        assert!(matches!(traceback, ContentRef::Inline { .. }));
        assert!(llm_preview.is_none());
    }

    #[tokio::test]
    async fn large_error_has_preview_with_last_frame() {
        let dir = TempDir::new().unwrap();
        let store = test_store(&dir);
        let frames: Vec<String> = (0..200).map(|i| format!("frame line {i}")).collect();
        let out = serde_json::json!({
            "output_type": "error",
            "ename": "RecursionError",
            "evalue": "maximum recursion depth",
            "traceback": frames,
        });
        let m = create_manifest(&out, &store, DEFAULT_INLINE_THRESHOLD)
            .await
            .unwrap();
        let OutputManifest::Error {
            traceback,
            llm_preview,
            ..
        } = m
        else {
            panic!("expected Error");
        };
        assert!(matches!(traceback, ContentRef::Blob { .. }));
        let p = llm_preview.expect("preview when blob-stored");
        assert_eq!(p.frames, 200);
        assert_eq!(p.last_frame, "frame line 199");
    }

    #[test]
    fn manifest_without_preview_field_deserializes_to_none() {
        let legacy = serde_json::json!({
            "output_type": "stream",
            "name": "stdout",
            "text": {"inline": "hello"},
        });
        let m: OutputManifest = serde_json::from_value(legacy).unwrap();
        let OutputManifest::Stream { llm_preview, .. } = m else {
            panic!("expected Stream");
        };
        assert!(llm_preview.is_none());
    }

    #[tokio::test]
    async fn output_id_uniqueness_across_manifest_types() {
        let dir = TempDir::new().unwrap();
        let store = test_store(&dir);
        let mut ids = std::collections::HashSet::new();

        let outputs = vec![
            serde_json::json!({"output_type": "stream", "name": "stdout", "text": "a\n"}),
            serde_json::json!({"output_type": "stream", "name": "stderr", "text": "b\n"}),
            serde_json::json!({"output_type": "display_data", "data": {"text/plain": "c"}, "metadata": {}}),
            serde_json::json!({"output_type": "execute_result", "data": {"text/plain": "d"}, "metadata": {}, "execution_count": 1}),
            serde_json::json!({"output_type": "error", "ename": "E", "evalue": "v", "traceback": []}),
        ];
        for out in &outputs {
            let m = create_manifest(out, &store, DEFAULT_INLINE_THRESHOLD)
                .await
                .unwrap();
            let id = m.output_id().to_string();
            assert!(!id.is_empty(), "output_id must be non-empty");
            assert!(ids.insert(id), "output_id must be unique");
        }
        assert_eq!(ids.len(), 5);
    }

    #[test]
    fn ensure_output_id_mints_for_empty() {
        let mut m = OutputManifest::Stream {
            output_id: String::new(),
            name: "stdout".to_string(),
            text: ContentRef::Inline {
                inline: "hi".to_string(),
            },
            llm_preview: None,
        };
        assert!(m.output_id().is_empty());
        m.ensure_output_id();
        assert!(!m.output_id().is_empty());
        let first_id = m.output_id().to_string();
        m.ensure_output_id();
        assert_eq!(m.output_id(), first_id, "must be idempotent");
    }

    #[test]
    fn legacy_manifest_without_output_id_deserializes() {
        let legacy = serde_json::json!({
            "output_type": "display_data",
            "data": {"text/plain": {"inline": "x"}},
        });
        let m: OutputManifest = serde_json::from_value(legacy).unwrap();
        assert!(m.output_id().is_empty());
    }

    #[tokio::test]
    async fn output_id_survives_json_round_trip() {
        let dir = TempDir::new().unwrap();
        let store = test_store(&dir);
        let out = serde_json::json!({"output_type": "stream", "name": "stdout", "text": "hi\n"});
        let m = create_manifest(&out, &store, DEFAULT_INLINE_THRESHOLD)
            .await
            .unwrap();
        let id = m.output_id().to_string();
        let json = m.to_json();
        let m2: OutputManifest = serde_json::from_value(json).unwrap();
        assert_eq!(m2.output_id(), id);
    }
}
