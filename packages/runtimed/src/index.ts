/**
 * runtimed — transport-agnostic notebook client library.
 *
 * Sync with the runtimed daemon from any JS runtime (Tauri, browser,
 * Node, Deno) without framework-specific dependencies.
 */

// Core
export { SyncEngine } from "./sync-engine";
export type {
  KeyedDocFrame,
  KeyedDocResync,
  NegotiatedCapabilities,
  PresenceHeartbeatOptions,
  SyncEngineOptions,
  SyncEngineLogger,
} from "./sync-engine";
export {
  isValidKeyedDocFrameHeader,
  parseKeyedDocFrameHeader,
  type KeyedDocFrameHeader,
} from "./keyed-doc-frame";

// Transport
export type {
  ConnectionStatus,
  FrameListener,
  NotebookRequestOptions,
  NotebookTransport,
} from "./transport";
export {
  FrameType,
  MAX_CONTROL_FRAME_SIZE,
  MAX_FRAME_SIZE,
  frameSizeLimits,
  sendAutomergeSyncFrame,
  sendPresenceFrame,
  type FrameSizeLimits,
  type FrameTypeValue,
} from "./transport";

// Protocol contract
export {
  DISPLAY_CAPABLE_JUPYTER_OUTPUT_TYPES,
  INITIAL_LOAD_PHASES,
  NOTEBOOK_DOC_PHASES,
  NOTEBOOK_REQUEST_TYPES,
  NOTEBOOK_RESPONSE_RESULTS,
  RUNTIME_STATE_PHASES,
  SESSION_CONTROL_TYPES,
  isDisplayCapableJupyterOutput,
  isDisplayCapableJupyterOutputType,
  isInitialLoadFailed,
  isInitialLoadStreaming,
  type DisplayCapableJupyterOutput,
  type DisplayCapableJupyterOutputType,
  type SessionControlMessage,
} from "./protocol-contract";

// Reactive runtime-state store (framework-agnostic RxJS projections)
export { BUSY_THROTTLE_MS, RuntimeStateStore, throttleBusyStatus } from "./runtime-state-store";

// Observable store base + free select helper (source stores extend this)
export { ObservableStore, select } from "./observable-store";
export { NotebookMetadataStore, type NotebookMetadataHandle } from "./notebook-metadata-store";
export {
  EnvironmentSelectionStore,
  INITIAL_KERNELSPEC_CATALOG,
  transitionKernelspecCatalog,
  type EnvironmentSelectionState,
  type KernelspecCatalogEvent,
  type KernelspecCatalogState,
} from "./environment-selection-store";
export type {
  InstalledCondaPackage,
  InstalledCondaPackageInventory,
  InstalledKernelspec,
  KernelspecInventory,
} from "@runtimed/contract/requests";

export {
  borrowedEnvironmentKind,
  projectRunningEnvironment,
  runningEnvironmentFallbackName,
  type BorrowedEnvironmentKind,
  type RunningEnvironment,
  type RunningEnvironmentFacts,
} from "./environment-selection-projection";

// Polling + fetch-on-input primitives (injected scheduler/fetch, abort-wired)
export {
  createPoll,
  fetchLatest,
  type AfterSettlePoll,
  type FixedRatePoll,
  type PollDefinition,
} from "./poll";

// Client reconnect policy: exponential backoff with jitter plus a terminal
// failed-load latch (see reconnect-governor.ts)
export {
  ReconnectGovernor,
  type ReconnectGovernorOptions,
  type ReconnectGovernorState,
} from "./reconnect-governor";

// Local-first persistence: the NotebookDoc seed record plus the render-only
// RuntimeStateDoc paint cache (see notebookDocChanged$ and the key-segment
// docs in notebook-doc-persistence.ts)
export {
  IndexedDbStorageAdapter,
  type IndexedDbStorageAdapterOptions,
} from "./persistence/indexeddb-storage-adapter";
export {
  NOTEBOOK_DOC_CHUNKS_KEY_SEGMENT,
  NOTEBOOK_DOC_SNAPSHOT_KEY_SEGMENT,
  NotebookDocPersistence,
  RUNTIME_STATE_CACHE_KEY_SEGMENT,
  clearPersistedNotebookDoc,
  clearPersistedNotebookDocChunks,
  clearPersistedNotebookRecord,
  decodeNotebookDocChunkMeta,
  decodePersistedNotebookDoc,
  encodeNotebookDocChunkMeta,
  encodePersistedNotebookDoc,
  loadAllPersistedNotebookDocChunkStores,
  loadPersistedNotebookDoc,
  loadPersistedNotebookDocChunks,
  loadPersistedNotebookRecord,
  notebookDocChunkMetaKey,
  notebookDocChunksPrefix,
  notebookDocIncrementalChunkKey,
  notebookDocPrincipalChunksPrefix,
  notebookDocSnapshotChunkKey,
  type NotebookDocChunkInfo,
  type NotebookDocChunkedOptions,
  type NotebookDocPersistenceLogger,
  type NotebookDocPersistenceMeta,
  type NotebookDocPersistenceOptions,
  type PersistedNotebookDoc,
  type PersistedNotebookDocChunkStore,
  type PersistedNotebookDocChunks,
} from "./persistence/notebook-doc-persistence";
export {
  SaveBatchEntryError,
  saveBatch,
  type StorageAdapter,
  type StorageChunk,
  type StorageKey,
} from "./persistence/storage-adapter";

// Cross-tab convergence bridge (BroadcastChannel; same notebook, same
// principal — see notebook-tab-bridge.ts)
export {
  NOTEBOOK_TAB_BRIDGE_CHANNEL_PREFIX,
  NOTEBOOK_TAB_BRIDGE_MESSAGE_VERSION,
  NotebookTabBridge,
  createNotebookTabBridge,
  notebookTabBridgeChannelName,
  type NotebookTabBridgeChangesMessage,
  type NotebookTabBridgeChannel,
  type NotebookTabBridgeLogger,
  type NotebookTabBridgeOptions,
} from "./notebook-tab-bridge";

// Scope capabilities (generated from nteract_identity::ConnectionScope)
export {
  CONNECTION_SCOPES,
  allowsAclMutation,
  allowsBlobUpload,
  allowsExecutionRequestSubmit,
  allowsNotebookWrite,
  allowsPublish,
  allowsRuntimeStateWrite,
  isConnectionScope,
  parseConnectionScope,
  type ConnectionScope,
} from "@nteract/identity";

// Handle
export type {
  CommentAnchor,
  CommentThreadSnapshot,
  CommentsProjection,
  ExecutionQueueProjection,
  ExecutionViewChangeset,
  ExecutionViewSnapshot,
  SyncableHandle,
  FrameEvent,
  HostedBridgeStatus,
  LocalMutationResult,
  InitialLoadPhase,
  NotebookDocPhase,
  RuntimeStatePhase,
  SessionStatus,
  TextAttribution,
} from "./handle";

// Notebook handle host
export {
  NotebookHandleHost,
  type HostedNotebookHandle,
  type NotebookHandleHostOptions,
  type NotebookHandleSlot,
} from "./notebook-handle-host";

// Text attribution events
export {
  createTextAttributionEvent,
  isTextAttributionEvent,
  TEXT_ATTRIBUTION_EVENT_TYPE,
  type TextAttributionEvent,
} from "./text-attribution-event";

// Cell changeset
export {
  classifyCellChangesetMaterialization,
  cellChangesetTouchesChrome,
  type CellPointerRefreshPlan,
  type CellChangeset,
  type CellChangesetMaterialization,
  type CellChangesetProjectionPlan,
  type ChangedCell,
  type ChangedFields,
  type IncrementalCellProjection,
  type StructuralCellProjection,
  mergeChangesets,
  planCellPointerRefresh,
  planCellChangesetProjection,
  summarizeChangedFields,
} from "./cell-changeset";

// Runtime state
export {
  type BokehSessionState,
  type BokehSessionStatus,
  type CommDocEntry,
  DEFAULT_PROJECT_TRUST_STATE,
  DEFAULT_RUNTIME_STATE,
  type EnvState,
  type EnvProgressEnvType,
  type EnvProgressEvent,
  type EnvProgressPhase,
  type ExecutionState,
  type ExecutionTransition,
  type DisplacedEdits,
  type FileCheckpointState,
  type FileSourceIssue,
  KERNEL_ERROR_REASON,
  type KernelActivity,
  type KernelErrorPayload,
  type KernelErrorReasonKey,
  type KernelState,
  type ProjectContext,
  type ProjectFile,
  type ProjectFileExtras,
  type ProjectFileKind,
  type ProjectFileParsed,
  type ProjectTrustManifestKind,
  type ProjectTrustState,
  type ProjectTrustStatus,
  type ProjectTrustSummary,
  type QueueEntry,
  type QueueState,
  type RuntimeLifecycle,
  type RuntimeState,
  type TrustState,
  type RelatedChannelReview,
  type RelatedChannelRelation,
  type TrustStatus,
  type WorkstationAcceleratorReadiness,
  type WorkstationAcceleratorState,
  type WorkstationAttachmentState,
  diffExecutions,
} from "@runtimed/contract/runtime-state";

// Pool state
export { type PoolState, type RuntimePoolState, DEFAULT_POOL_STATE } from "./pool-state";

// Broadcast types
export {
  type BokehSessionEventsBroadcast,
  type CommBroadcast,
  isBokehSessionEventsBroadcast,
  isCommBroadcast,
  type KnownBroadcast,
} from "./broadcast-types";

// Env progress projection
export {
  EMPTY_ENV_PROGRESS,
  envProgressKey,
  type EnvProgressState,
  getEnvProgressStatusText,
  projectEnvProgress,
} from "./env-progress";

// Notebook outline projection
export {
  buildNotebookOutlineTree,
  deriveNotebookOutlineItems,
  notebookCellAnchorHref,
  notebookCellAnchorId,
  notebookHeadingAnchorHref,
  notebookHeadingAnchorId,
  notebookOutlineItemHref,
  notebookOutputAnchorId,
  projectNotebookOutline,
  resolveNotebookOutlineContextItemId,
  resolveNotebookOutlineSelection,
  slugifyNotebookHeading,
  type NotebookOutlineHrefTarget,
  type NotebookOutlineItem,
  type NotebookOutlineItemKind,
  type NotebookOutlineImagePreview,
  type NotebookOutlineMarkdownAnchor,
  type NotebookOutlineMarkdownProjection,
  type NotebookOutlineMarkdownRun,
  type NotebookOutlineProjection,
  type NotebookOutlineSelectionInput,
  type NotebookOutlineSourceCell,
  type NotebookOutlineSourceOutput,
  type NotebookOutlineTitleSegment,
  type NotebookOutlineTreeNode,
  type ProjectNotebookOutlineOptions,
} from "./notebook-outline";

// Notebook edit access projection
export {
  isNotebookRoomAccessLevel,
  isNotebookRoomConnectionScope,
  notebookRoomAccessLevelCanEditDocument,
  notebookRoomAccessLevelFromConnectionScope,
  projectNotebookEditAccess,
  projectNotebookRoomEditAccess,
  type NotebookEditAccessProjection,
  type NotebookEditHostSupport,
  type NotebookEditMode,
  type NotebookEditPermission,
  type NotebookEditState,
  type NotebookRoomAccessLevel,
  type NotebookRoomConnectionScope,
  type NotebookRoomEditAccessProjection,
  type NotebookRoomRequestedScope,
  type ProjectNotebookEditAccessOptions,
  type ProjectNotebookRoomEditAccessOptions,
} from "./notebook-edit-access";

// Notebook actor projection
export {
  friendlyNotebookActorLabel,
  friendlyNotebookOperatorLabel,
  notebookActorIdentityFromAccess,
  notebookActorIdentityFromProjection,
  notebookActorIdentityFromRuntime,
  notebookActorProjectionFromAccess,
  notebookActorProjectionFromLabel,
  notebookActorProjectionFromRuntime,
  notebookActorProjectionWithPrincipalImage,
  notebookAgentBrandSlug,
  parseNotebookActorLabel,
  parseNotebookOperatorLabel,
  splitNotebookActorPrincipalOperator,
  type NotebookActorIdentity,
  type NotebookActorKind,
  type NotebookActorOperator,
  type NotebookActorPrincipal,
  type NotebookActorProjection,
  type NotebookActorProjectionFromLabelOptions,
  type NotebookActorSourceProvider,
  type ParsedNotebookActorKind,
  type ParsedNotebookActorLabel,
} from "./notebook-actor-projection";

// Notebook actor colors
export {
  CURSOR_COLORS,
  colorForActorIdentity,
  contrastColorForActorIdentity,
  identityColorKey,
  peerColor,
  readableForegroundForColor,
} from "@nteract/identity";

// Notebook actor display
export { onBehalfOfPhrase, onBehalfOfText } from "./notebook-actor-attribution";
export {
  actorInitials,
  resolveActorDisplay,
  type ActorDisplay,
  type ActorDisplayPeer,
  type ResolveActorDisplayOptions,
} from "./notebook-actor-display";

// Notebook shell capability projection
export {
  notebookShellRuntimeTargetSummary,
  notebookShellWorkstationAttachmentCacheKey,
  notebookShellWorkstationAcceleratorsCacheKey,
  projectNotebookShellCapabilities,
  projectNotebookRuntimeTargetFromWorkstationAttachment,
  readOnlyNotebookShellCapabilities,
  resolveNotebookShellRuntimeTarget,
  stabilizeNotebookShellCapabilities,
  workstationAttachmentCanExecute,
  workstationAttachmentIsConnected,
  type NotebookShellAccessCapabilities,
  type NotebookShellAccessLevel,
  type NotebookShellAccessSource,
  type NotebookShellAuthCapabilities,
  type NotebookShellCapabilities,
  type NotebookShellControlPolicy,
  type NotebookShellExecutionPolicy,
  type NotebookShellPackagePolicy,
  type NotebookShellRoomLinkProjection,
  type NotebookShellRoomLinkStatus,
  type NotebookShellRuntimeCapabilities,
  type NotebookShellRuntimeTargetKind,
  type NotebookShellRuntimeTargetProjection,
  type NotebookShellRuntimeTargetStatus,
  type NotebookShellSharingPolicy,
  type ProjectNotebookRuntimeTargetFromWorkstationAttachmentOptions,
  type ProjectNotebookShellCapabilitiesOptions,
} from "./notebook-shell-capabilities";

// Notebook workstation panel projection
export {
  clearNotebookWorkstationPanelProjectionCacheForTests,
  projectNotebookWorkstationPanel,
  type NotebookWorkstationFactKind,
  type NotebookWorkstationFactProjection,
  type NotebookWorkstationPanelProjection,
  type NotebookWorkstationPanelTone,
} from "./notebook-workstation-panel";

// Notebook workstation selection projection
export {
  clearNotebookWorkstationSelectionProjectionCacheForTests,
  projectNotebookWorkstationAcceleratorSummary,
  projectNotebookWorkstationSelection,
  type NotebookRegisteredWorkstation,
  type NotebookRegisteredWorkstationEnvironment,
  type NotebookRegisteredWorkstationFactKind,
  type NotebookRegisteredWorkstationFactProjection,
  type NotebookRegisteredWorkstationFactTone,
  type NotebookRegisteredWorkstationProjection,
  type NotebookRegisteredWorkstationStatus,
  type NotebookWorkstationEnvironmentPolicy,
  type NotebookWorkstationEnvironmentProjection,
  type NotebookWorkstationAcceleratorSummary,
  type NotebookWorkstationSelectionProjection,
  type NotebookWorkstationSelectionState,
  type ProjectNotebookWorkstationSelectionOptions,
} from "./notebook-workstation-selection";

// Notebook workstation attachment projections
export {
  projectNotebookWorkstationAttachmentFromClaim,
  type NotebookWorkstationAttachmentClaim,
  type NotebookWorkstationAttachmentClaimStatus,
  type NotebookWorkstationAttachmentTarget,
  type ProjectNotebookWorkstationAttachmentFromClaimOptions,
} from "./notebook-workstation-attachment";

// Notebook compute session projection
export {
  clearNotebookComputeSessionProjectionCacheForTests,
  isNotebookComputeSessionStatus,
  isNotebookComputeSessionSummary,
  projectNotebookComputeSessionFact,
  projectNotebookComputeSessionSummary,
  type NotebookComputeSessionFactProjection,
  type NotebookComputeSessionStatus,
  type NotebookComputeSessionSummary,
  type ProjectNotebookComputeSessionSummaryOptions,
} from "./notebook-compute-session";

// Notebook workstation launch-readiness projection
export {
  clearNotebookWorkstationLaunchReadinessProjectionCacheForTests,
  projectNotebookWorkstationLaunchReadiness,
  type NotebookWorkstationLaunchActionKind,
  type NotebookWorkstationLaunchActionProjection,
  type NotebookWorkstationLaunchReadinessProjection,
  type NotebookWorkstationLaunchReadinessState,
  type ProjectNotebookWorkstationLaunchReadinessOptions,
} from "./notebook-workstation-launch";

// Notebook workstation surface projection
export {
  clearNotebookWorkstationSurfaceProjectionCacheForTests,
  projectNotebookWorkstationSurface,
  type NotebookWorkstationSurfaceMutationProjection,
  type NotebookWorkstationSurfaceProjection,
  type NotebookWorkstationToolbarActionProjection,
  type ProjectNotebookWorkstationSurfaceOptions,
} from "./notebook-workstation-surface";

// Notebook launch environment projection
export {
  clearNotebookLaunchEnvironmentProjectionCacheForTests,
  projectNotebookLaunchEnvironment,
  type NotebookLaunchEnvironmentOptionKind,
  type NotebookLaunchEnvironmentOptionProjection,
  type NotebookLaunchEnvironmentProjection,
  type NotebookLaunchEnvironmentSource,
  type NotebookLaunchKernelSpecProjection,
  type ProjectNotebookLaunchEnvironmentOptions,
} from "./notebook-launch-environment";

// Projection cache helpers
export { getBoundedCacheValue, setBoundedCacheValue, stableCacheKey } from "./projection-cache";

// Notebook interaction projection
export {
  createNotebookInteractionStore,
  notebookInteractionTargetCellId,
  notebookInteractionTargetsEqual,
  notebookInteractionTargetToPresenceTarget,
  notebookPresenceInteractionTargetsEqual,
  notebookPresenceTargetToInteractionTarget,
  type NotebookInteractionSnapshot,
  type NotebookInteractionStore,
  type NotebookInteractionTarget,
  type PresenceInteractionTarget,
} from "./notebook-interaction";

// Comm diffing
export {
  type CommChanges,
  type CommDiffResult,
  type CommDiffState,
  detectOutputManifestHashes,
  detectUnresolvedOutputs,
  diffComms,
  isManifestHash,
  type OutputManifestHashes,
  type ResolvedComm,
  type UnresolvedOutputs,
} from "./comm-diff";

// Snapshot widget comm projection
export {
  normalizeSnapshotWidgetComms,
  resolveSnapshotWidgetComms,
  snapshotWidgetCommsFromRuntimeAndCommsState,
  snapshotWidgetCommsFromRuntimeState,
  type SnapshotWidgetComm,
  widgetCommStoreState,
} from "./snapshot-widget-comms";

// Derived state
export {
  type DaemonQueueState,
  deriveEnvironmentYml,
  deriveEnvManager,
  deriveEnvSyncState,
  deriveKernelInfo,
  derivePixiInfo,
  derivePyproject,
  deriveQueueState,
  deriveRuntimeKind,
  type EnvManager,
  type EnvManagerMetadataInputs,
  type EnvSyncDiff,
  type EnvSyncState,
  type EnvironmentYmlDeps,
  type EnvironmentYmlInfo,
  isKernelStatus,
  KERNEL_STATUS,
  type KernelInfo,
  type KernelStatus,
  lifecycleToLegacyStatus,
  type PixiInfo,
  type PyProjectDeps,
  type PyProjectInfo,
  RUNTIME_STATUS,
  runtimeStatusKey,
  type RuntimeKind,
  type RuntimeStatusKey,
  statusKeyToLegacyStatus,
} from "./derived-state";

// Notebook command runtime projection
export {
  clearNotebookCommandRuntimeStatusCacheForTests,
  getLifecycleLabel,
  getStatusKeyLabel,
  notebookCommandRuntimeStateForStatusKey,
  projectNotebookCommandRuntimeActions,
  projectNotebookCommandRuntimeStatus,
  projectNotebookCommandRuntimeStatusFromRuntimeState,
  RUNTIME_STATUS_LABELS,
  type NotebookCommandRuntimeActionAvailability,
  type NotebookCommandRuntimeActionsProjection,
  type NotebookCommandRuntimeState,
  type NotebookCommandRuntimeStatusProjection,
  type ProjectNotebookCommandRuntimeActionsOptions,
  type ProjectNotebookCommandRuntimeStatusOptions,
} from "./notebook-command-runtime";

// Notebook client
export {
  type ApplyBokehSessionPatchOptions,
  type BokehPatchBuffer,
  type GuardedNotebookProvenance,
  NotebookClient,
  type ExecuteCellOptions,
  type NotebookClientOptions,
  type ReconcileNotebookSourceOutcome,
  type RunAllCellsOptions,
  type SaveNotebookOutcome,
} from "./notebook-client";
export type {
  BokehSessionBufferRef,
  BokehSessionDataTail,
  BokehSessionEvents,
  BokehSessionPatchReply,
  BlobDurability,
  BlobUploadErrorKind,
  CommRequestMessage,
  CompletionItem,
  CondaEnvironmentInventory,
  DependencyGuard,
  DenoLaunchedConfig,
  EnvSource,
  EnvironmentSelectionSnapshot,
  HistoryEntry,
  LaunchedEnvConfig,
  LaunchSpec,
  LocalCondaEnvironment,
  LocalEnvironmentTarget,
  NotebookRequest,
  NotebookResponse,
  PackageManager,
  SaveBlockedReason,
  SourceReconciliation,
  SourceReconciliationBlockedReason,
  SourceReconciliationOperation,
} from "@runtimed/contract/requests";

// Blob upload
export { BlobUploadError, PUT_BLOB_TIMEOUT_MS, putBlob, type PutBlobResult } from "./blob-upload";
export {
  createBlobResolver,
  createHttpBlobResolver,
  normalizeBlobResolver,
  type BlobRef,
  type BlobResolver,
  type BlobResolverInput,
  type BlobResolverOptions,
} from "./blob-resolver";

// MIME priority
export { DEFAULT_MIME_PRIORITY } from "./mime-priority";

// Testing
export { DirectTransport } from "./direct-transport";
export type { ServerHandle } from "./direct-transport";

export { createNotebookExecutionStore } from "./execution-store";
export type {
  NotebookExecutionStore,
  ExecutionSnapshot,
  NotebookQueueProjectionSnapshot,
  ExecutionQueueSnapshot,
  ExecutionView,
} from "./execution-store";
