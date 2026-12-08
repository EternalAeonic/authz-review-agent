import fs from 'node:fs';
import path from 'node:path';
import type { AnalysisResult, VerifiedFinding } from '../analysis/index.js';
import type { ContextResult } from '../context/index.js';
import type { DraftEntry, DraftsResult, ReviewComment } from '../drafts/index.js';
import type { OwnershipRule } from '../ownership/index.js';

export type RunStatus =
  | 'running'
  | 'awaiting_ownership_confirmation'
  | 'awaiting_review'
  | 'stopped'
  | 'failed';

export type AuditEventType =
  | 'plan_step'
  | 'tool_call'
  | 'approval'
  | 'rejection'
  | 'stop'
  | 'error';

export interface AuditEntry {
  id: string;
  timestamp: string;
  runId: string;
  type: AuditEventType;
  message: string;
  data?: Record<string, unknown>;
}

export interface PlanStep {
  step: string;
  status: 'pending' | 'in_progress' | 'completed' | 'stopped' | 'failed';
}

export type StoredReviewComment = Omit<ReviewComment, 'status'> & {
  status: 'pending' | 'approved' | 'rejected';
};

export interface StoredFinding {
  id: string;
  runId: string;
  finding: VerifiedFinding;
  draft?: DraftEntry;
  comment: StoredReviewComment | null;
  reviewerNote?: string;
}

export interface RunRecord {
  id: string;
  repoPath: string;
  status: RunStatus;
  stopped: boolean;
  createdAt: string;
  plan: PlanStep[];
  events: AuditEntry[];
  context?: ContextResult;
  proposedRules?: OwnershipRule[];
  confirmedRules?: OwnershipRule[];
  analysis?: AnalysisResult;
  drafts?: DraftsResult;
  findingIds: string[];
  error?: string;
}

export interface ProjectRecord {
  id: string;
  owner: string;
  repo: string;
  ref?: string;
  path: string;
  fileCount: number;
  createdAt: string;
}

interface PersistedState {
  projects: Record<string, ProjectRecord>;
  runs: Record<string, RunRecord>;
  findings: Record<string, StoredFinding>;
  audit: AuditEntry[];
}

export class RunStore {
  private projects = new Map<string, ProjectRecord>();
  private runs = new Map<string, RunRecord>();
  private findings = new Map<string, StoredFinding>();
  private audit: AuditEntry[] = [];
  private readonly storageFile?: string;
  private auditSeq = 1;
  private runSeq = 1;
  private findingSeq = 1;

  constructor(storageFile?: string) {
    this.storageFile = storageFile ? path.resolve(storageFile) : undefined;
    if (this.storageFile && fs.existsSync(this.storageFile)) {
      const raw = JSON.parse(
        fs.readFileSync(this.storageFile, 'utf8'),
      ) as PersistedState;
      for (const [k, v] of Object.entries(raw.projects ?? {})) {
        this.projects.set(k, v);
      }
      for (const [k, v] of Object.entries(raw.runs ?? {})) {
        this.runs.set(k, v);
      }
      for (const [k, v] of Object.entries(raw.findings ?? {})) {
        this.findings.set(k, v);
      }
      this.audit = raw.audit ?? [];
      this.auditSeq = this.audit.length + 1;
      this.runSeq = this.runs.size + 1;
      this.findingSeq = this.findings.size + 1;
    }
  }

  private persist(): void {
    if (!this.storageFile) return;
    fs.mkdirSync(path.dirname(this.storageFile), { recursive: true });
    const state: PersistedState = {
      projects: Object.fromEntries(this.projects.entries()),
      runs: Object.fromEntries(this.runs.entries()),
      findings: Object.fromEntries(this.findings.entries()),
      audit: this.audit,
    };
    fs.writeFileSync(this.storageFile, JSON.stringify(state, null, 2), 'utf8');
  }

  saveProject(project: ProjectRecord): void {
    this.projects.set(project.id, project);
    this.persist();
  }

  getProject(id: string): ProjectRecord | undefined {
    return this.projects.get(id);
  }

  createRun(repoPath: string): RunRecord {
    const id = `run_${this.runSeq++}`;
    const run: RunRecord = {
      id,
      repoPath,
      status: 'running',
      stopped: false,
      createdAt: new Date().toISOString(),
      plan: [
        { step: 'parse_routes', status: 'pending' },
        { step: 'build_context', status: 'pending' },
        { step: 'infer_ownership', status: 'pending' },
        { step: 'human_confirm_ownership', status: 'pending' },
        { step: 'analyze_authorization', status: 'pending' },
        { step: 'draft_tests_and_comments', status: 'pending' },
      ],
      events: [],
      findingIds: [],
    };
    this.runs.set(id, run);
    this.persist();
    return run;
  }

  getRun(id: string): RunRecord | undefined {
    return this.runs.get(id);
  }

  saveRun(run: RunRecord): void {
    this.runs.set(run.id, run);
    this.persist();
  }

  createFinding(
    runId: string,
    finding: VerifiedFinding,
    draft?: DraftEntry,
  ): StoredFinding {
    const id = `finding_${this.findingSeq++}`;
    // Comments always start as pending; only POST /api/findings/:id/approve can approve them.
    const comment: StoredReviewComment | null = draft
      ? { ...draft.comment, status: 'pending' }
      : null;

    const record: StoredFinding = {
      id,
      runId,
      finding,
      draft,
      comment,
    };
    this.findings.set(id, record);
    this.persist();
    return record;
  }

  getFinding(id: string): StoredFinding | undefined {
    return this.findings.get(id);
  }

  saveFinding(finding: StoredFinding): void {
    this.findings.set(finding.id, finding);
    this.persist();
  }

  appendAudit(
    runId: string,
    type: AuditEventType,
    message: string,
    data?: Record<string, unknown>,
  ): AuditEntry {
    const entry: AuditEntry = {
      id: `audit_${this.auditSeq++}`,
      timestamp: new Date().toISOString(),
      runId,
      type,
      message,
      ...(data ? { data } : {}),
    };
    this.audit.push(entry);
    const run = this.runs.get(runId);
    if (run) {
      run.events.push(entry);
    }
    this.persist();
    return entry;
  }

  getAuditLog(): AuditEntry[] {
    return [...this.audit];
  }
}
