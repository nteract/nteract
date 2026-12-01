declare global {
  const __PAGES_BUILD__: string | undefined;
  const __PAGES_LIBRARY_CATALOG__: string | undefined;
  const __PAGES_THEME_SCRIPT__: string | undefined;
  const __PAGES_STYLESHEET__: string | undefined;
  const __PAGES_CHART_WORKER_URL__: string | undefined;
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

export interface PagesAgentAssertion {
  name?: string;
  id?: string;
  model?: string;
}

export interface PagesCompactIdentity {
  principal: string;
  displayName?: string;
  namespace?: string;
  credentialKind?: string;
  driver?: string;
  agent?: PagesAgentAssertion;
  session?: string;
  canWrite: boolean;
  expiresAt?: number;
  domainAccess?: PagesDomainAccess;
  organizations?: readonly PagesOrganizationLease[];
}

export interface PagesIdentity extends PagesCompactIdentity {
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
}

export interface PagesSessionCheckEntry {
  kid: string;
  id: string;
}

export interface PagesSessionCheck {
  entries: PagesSessionCheckEntry[];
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
}
