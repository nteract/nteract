declare global {
  const __PAGES_BUILD__: string | undefined;
  const __PAGES_LIBRARY_CHUNKS__: string | undefined;
  const __PAGES_LIBRARY_CATALOG__: string | undefined;
  const __PAGES_THEME_SCRIPT__: string | undefined;
  const __PAGES_BOOTSTRAP_SHA256__: string | undefined;
  const __PAGES_STYLESHEET__: string | undefined;
  const __PAGES_AUTOMERGE_WASM_URL__: string | undefined;
}

export interface PagesDomainAccess {
  domain: string;
  namespace?: string;
  expiresAt?: number;
}

export interface PagesOrganizationLease {
  id: string;
  role?: string;
  namespace?: string;
  expiresAt?: number;
}

export interface PagesActor {
  id: string;
}

export interface PagesAgentAssertion {
  name?: string;
  id?: string;
  model?: string;
  icon?: string;
}

export interface PagesCompactIdentity {
  principal: string;
  displayName?: string;
  namespace?: string;
  credentialKind?: string;
  driver?: string;
  actor?: PagesActor;
  agent?: string;
  session?: string;
  canWrite: boolean;
  expiresAt?: number;
  domainAccess?: PagesDomainAccess;
  organizations?: readonly PagesOrganizationLease[];
}

export interface PagesIdentity extends PagesCompactIdentity {
  email?: string;
  avatarUrl?: string;
  entitledPageLimit?: number;
  scopes?: readonly string[];
  [key: string]: unknown;
}

export interface PagesDurableObjectStorage {
  get<T = unknown>(key: string): Promise<T | undefined>;
  get<T = unknown>(keys: string[]): Promise<Map<string, T>>;
  put(key: string, value: unknown): Promise<void>;
  put(entries: Record<string, unknown>): Promise<void>;
  delete(key: string): Promise<boolean | void>;
  delete(keys: string[]): Promise<number | void>;
  list<T = unknown>(options?: {
    prefix?: string;
    start?: string;
    startAfter?: string;
    end?: string;
    reverse?: boolean;
    limit?: number;
  }): Promise<Map<string, T>>;
  sync?(): Promise<void>;
  getAlarm?(): Promise<number | null>;
  setAlarm?(scheduledTime: number | Date): Promise<void>;
  deleteAlarm?(): Promise<void>;
  sql?: PagesSqlStorage;
}

type SqlValue = import("@cloudflare/workers-types").SqlStorageValue;
type SqlRow = Record<string, SqlValue>;

export interface PagesSqlCursor<T extends SqlRow = SqlRow> extends Iterable<T> {
  toArray(): T[];
  one(): T;
  raw<R extends SqlValue[] = SqlValue[]>(): IterableIterator<R>;
  columnNames: string[];
  rowsRead: number;
  rowsWritten: number;
}

export interface PagesSqlStorage {
  exec<T extends SqlRow = SqlRow>(query: string, ...bindings: SqlValue[]): PagesSqlCursor<T>;
  databaseSize?: number;
}

export interface PagesD1Result<T = Record<string, unknown>> {
  results?: T[];
  success?: boolean;
  meta?: Record<string, unknown>;
}

export interface PagesD1PreparedStatement {
  bind(...values: unknown[]): PagesD1PreparedStatement;
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>;
  run<T = Record<string, unknown>>(): Promise<PagesD1Result<T>>;
  all<T = Record<string, unknown>>(): Promise<PagesD1Result<T>>;
}

export interface PagesD1Database {
  prepare(query: string): PagesD1PreparedStatement;
  batch?<T = Record<string, unknown>>(
    statements: PagesD1PreparedStatement[],
  ): Promise<PagesD1Result<T>[]>;
  exec?(query: string): Promise<unknown>;
}

export interface PagesDurableObjectStub {
  id?: unknown;
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

export interface PagesDurableObjectNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): PagesDurableObjectStub;
}

export interface PagesR2Object {
  key?: string;
  size: number;
  etag?: string;
  httpMetadata?: { contentType?: string; cacheControl?: string };
  customMetadata?: Record<string, string>;
  body: ReadableStream<Uint8Array> | null;
  arrayBuffer(): Promise<ArrayBuffer>;
  text(): Promise<string>;
  json<T = unknown>(): Promise<T>;
}

export interface PagesR2Bucket {
  get(key: string, options?: Record<string, unknown>): Promise<PagesR2Object | null>;
  head?(key: string): Promise<PagesR2Object | null>;
  put(
    key: string,
    value: ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob | null,
    options?: Record<string, unknown>,
  ): Promise<PagesR2Object | null>;
  delete(keys: string | string[]): Promise<void>;
  list?(options?: Record<string, unknown>): Promise<{
    objects: PagesR2Object[];
    truncated?: boolean;
    cursor?: string;
  }>;
}

export interface PagesEnv {
  PAGES_DB?: PagesD1Database;
  PAGES_BUCKET?: PagesR2Bucket;
  PAGES_IMAGES?: PagesR2Bucket;
  PAGE?: PagesDurableObjectNamespace;
  CATALOG?: PagesDurableObjectNamespace;
  SPACE?: PagesDurableObjectNamespace;
  [key: string]: unknown;
}

export interface PageBlock {
  position: unknown;
  richText: string;
}

export interface PageDoc {
  schema?: { features?: string[] };
  format?: number;
  page_id?: string;
  title?: string;
  blocks: Record<string, PageBlock>;
  images?: Record<string, Record<string, unknown>>;
  [key: string]: unknown;
}

export interface SourcesDoc {
  schema?: { features?: string[] };
  format?: number;
  page_id?: string;
  sources?: Record<string, Record<string, unknown>>;
  [key: string]: unknown;
}

export interface ViewsDoc {
  schema?: { features?: string[] };
  format?: number;
  page_id?: string;
  views?: Record<string, Record<string, unknown>>;
  [key: string]: unknown;
}

export interface PagesSourceBinding {
  source_id: string;
  revision?: string;
}

export interface PagesViewDependency {
  name: string;
  role: string;
  location: string;
  source: PagesSourceBinding;
  mediaType?: string;
  /** What a data key holds instead of a file object (shared/module-view.ts). */
  as?: "bytes" | "json";
}

export interface PagesSessionCheckEntry {
  kid: string;
  id: string;
}

export interface PagesSessionCheck {
  entries: readonly PagesSessionCheckEntry[];
  origin: string;
}

export interface PagesUsageState {
  name: string;
  nextAt?: number;
  [key: string]: unknown;
}

export interface PagesSocketAttachment {
  v: number;
  senderId: string;
  started: number;
  expiresAt?: number;
  reauthAt?: number;
  projectBound?: boolean;
  joined: string[];
  joinedStored?: boolean;
  features: string[];
  formats?: unknown[];
  access: { role: string; [key: string]: unknown };
  identity: PagesCompactIdentity;
  sessionCheck: PagesSessionCheck;
  usageState?: PagesUsageState;
  pageId?: string | null;
  stateFrames?: boolean;
}
