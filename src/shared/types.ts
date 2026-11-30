/**
 * Types shared by the API and the web UI. This file must stay import-free so
 * both TypeScript projects (NodeNext and Bundler resolution) can include it.
 */

export const ROLES = ['viewer', 'support', 'admin'] as const;
export type Role = (typeof ROLES)[number];

export const PROVIDERS = ['stripe', 'hubspot', 'shopify', 'slack'] as const;
export type Provider = (typeof PROVIDERS)[number];

export const CONNECTION_STATUSES = ['active', 'refresh_failed', 'revoked'] as const;
export type ConnectionStatus = (typeof CONNECTION_STATUSES)[number];

export const SIGNATURE_STATUSES = ['valid', 'invalid', 'missing'] as const;
export type SignatureStatus = (typeof SIGNATURE_STATUSES)[number];

export const PROCESSING_STATUSES = [
  'received',
  'processing',
  'processed',
  'failed',
  'duplicate',
  'rejected',
] as const;
export type ProcessingStatus = (typeof PROCESSING_STATUSES)[number];

export const SYNC_JOB_STATUSES = ['queued', 'running', 'succeeded', 'failed'] as const;
export type SyncJobStatus = (typeof SYNC_JOB_STATUSES)[number];

export const TIMELINE_KINDS = ['delivery', 'api_call', 'sync_job'] as const;
export type TimelineKind = (typeof TIMELINE_KINDS)[number];

/** Every source status collapses to one of these for filtering and status chips. */
export const TIMELINE_STATUSES = ['ok', 'failed', 'pending'] as const;
export type TimelineStatus = (typeof TIMELINE_STATUSES)[number];

export interface User {
  id: string;
  username: string;
  displayName: string;
  role: Role;
}

export interface Customer {
  id: string;
  name: string;
  slug: string;
  plan: string;
  createdAt: string;
}

export interface Connection {
  id: string;
  customerId: string;
  provider: Provider;
  externalAccountId: string;
  status: ConnectionStatus;
  scopes: string[];
  tokenExpiresAt: string | null;
  lastRefreshAt: string | null;
  lastRefreshError: string | null;
}

export interface CustomerDetail extends Customer {
  connections: Connection[];
}

export interface TimelineItem {
  kind: TimelineKind;
  id: string;
  provider: Provider;
  occurredAt: string;
  status: TimelineStatus;
  /** The source row's own status, e.g. `duplicate` or `succeeded`. */
  rawStatus: string;
  title: string;
  detail: string | null;
}

export interface TimelinePage {
  items: TimelineItem[];
  nextCursor: string | null;
}

export interface DeliveryAttempt {
  attemptNo: number;
  trigger: 'webhook' | 'replay';
  actorId: string | null;
  startedAt: string;
  finishedAt: string | null;
  outcome: string | null;
  error: string | null;
}

export interface DeliveryDetail {
  id: string;
  customerId: string;
  provider: Provider;
  providerEventId: string;
  eventType: string;
  signatureStatus: SignatureStatus;
  processingStatus: ProcessingStatus;
  attempts: number;
  lastError: string | null;
  receivedAt: string;
  processedAt: string | null;
  headers: unknown;
  payload: unknown;
  /** JSON paths that were masked. Empty when the caller revealed the payload. */
  redactedPaths: string[];
  history: DeliveryAttempt[];
}

export type ReplayOutcome =
  | 'processed'
  | 'failed'
  | 'duplicate'
  | 'already_processed'
  | 'in_progress'
  | 'invalid_signature'
  | 'attempt_limit'
  | 'replay_disabled'
  | 'not_found';

export interface ReplayResult {
  outcome: ReplayOutcome;
  attemptNo: number | null;
  error: string | null;
}

export type TokenHealthState = 'healthy' | 'expiring' | 'expired' | 'refresh_failed' | 'revoked';

export interface TokenHealthEntry {
  connectionId: string;
  customerId: string;
  customerName: string;
  provider: Provider;
  state: TokenHealthState;
  tokenExpiresAt: string | null;
  lastRefreshError: string | null;
}

export interface ProviderHealthSummary {
  provider: Provider;
  total: number;
  healthy: number;
  expiring: number;
  expired: number;
  refreshFailed: number;
  revoked: number;
}

export interface TokenHealthReport {
  withinDays: number;
  generatedAt: string;
  atRisk: TokenHealthEntry[];
  summary: ProviderHealthSummary[];
}

export interface Settings {
  replayEnabled: boolean;
  maxReplayAttempts: number;
  tokenHealthWindowDays: number;
}

export interface AuditEntry {
  id: string;
  at: string;
  actorId: string | null;
  actorRole: Role | null;
  action: string;
  targetType: string;
  targetId: string | null;
  outcome: string;
  details: unknown;
}

export interface ApiError {
  error: string;
  message: string;
}
