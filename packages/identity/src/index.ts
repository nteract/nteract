export {
  BEARER_AUTH_TOKEN_PROTOCOL_PREFIX,
  DEV_AUTH_TOKEN_HEADER,
  DEV_AUTH_TOKEN_PROTOCOL_PREFIX,
  NOTEBOOK_CLOUD_WEBSOCKET_PROTOCOL,
  encodePrincipalComponent,
  isLoopbackHostHeader,
  isLoopbackHostname,
  trustsLoopbackRequestHeaders,
} from "./auth-protocol";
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
} from "./scope-capabilities";
export {
  CURSOR_COLORS,
  colorForActorIdentity,
  contrastColorForActorIdentity,
  identityColorKey,
  peerColor,
  readableForegroundForColor,
} from "./notebook-actor-color";
export { normalizeInviteEmail } from "./invite-email";
export type {
  AuthenticatedConnection,
  AuthenticatedConnectionMetadata,
} from "./authenticated-connection";
