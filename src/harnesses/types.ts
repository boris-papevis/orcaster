export interface Target {
  id: string;
  name: string;
  project: string;
  kind?: 'bot' | 'bot-chat' | 'chat' | 'terminal';
  parentBot?: string;
  home?: boolean;
  specialty?: string;
  lastActivityAt?: number;
  state?: TargetStatus['state'];
  lastPreview?: string;
  capabilities: {
    independent: boolean;
    nativeRetry: boolean;
    steer: boolean;
    cancel: boolean;
  };
}

export type SendResult =
  | { status: 'sent'; receipt?: string }
  | { status: 'failed'; reason: string }
  | { status: 'unknown'; reason: string };

export interface TargetStatus {
  state: 'running' | 'waiting_for_input' | 'done' | 'failed' | 'unreachable' | 'unknown';
  observedAt: string;
  lastOutputAt?: string;
  detail?: string;
}

export interface HarnessMessage {
  role: string;
  text: string;
  at?: string;
}

export interface SearchHit {
  targetId?: string;
  title?: string;
  project?: string;
  snippet: string;
  updatedAt?: string;
}

export interface HarnessAdapter {
  readonly id: string;
  listTargets(allowedProjects: string[]): Promise<Target[]>;
  getStatus(targetId: string): Promise<TargetStatus>;
  read(targetId: string, limit: number): Promise<HarnessMessage[]>;
  send(targetId: string, text: string, idempotencyKey: string): Promise<SendResult>;
  searchHistory?(query: string, limit: number, allowedProjects: string[]): Promise<SearchHit[]>;
  reconcile?(receipt: string): Promise<{ state: string; detail?: string }>;
  steer?(targetId: string, text: string): Promise<SendResult>;
  cancel?(targetId: string): Promise<{ ok: boolean; detail?: string }>;
}
