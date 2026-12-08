import fs from 'node:fs';
import path from 'node:path';
import express, { type Express, type Request, type Response } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import {
  OwnershipRuleSchema,
  type LlmCallOptions,
  type LlmConfig,
} from '../ownership/index.js';
import { RunOrchestrator } from './orchestrator.js';
import { RunStore } from './store.js';

const StartRunBodySchema = z.object({
  repoPath: z.string().min(1),
});

const ConfirmOwnershipBodySchema = z.object({
  rules: z.array(OwnershipRuleSchema),
});

const DecisionBodySchema = z
  .object({
    reviewerNote: z.string().optional(),
  })
  .optional()
  .default({});

export interface CreateAppOptions {
  llmConfig: LlmConfig;
  llmOptions?: LlmCallOptions;
  storageFile?: string;
  draftsBaseDir?: string;
  targetsDir?: string;
  frontendOrigin?: string;
  runsRateLimitMax?: number;
}

function resolveAllowedRepoDir(
  repoPath: string,
  targetsDir: string | undefined,
): string | null {
  if (!targetsDir) return null;

  let realTargetsRoot: string;
  try {
    realTargetsRoot = fs.realpathSync(path.resolve(targetsDir));
    if (!fs.statSync(realTargetsRoot).isDirectory()) return null;
  } catch {
    return null;
  }

  const candidate = path.resolve(realTargetsRoot, repoPath);
  let realRepo: string;
  try {
    realRepo = fs.realpathSync(candidate);
    if (!fs.statSync(realRepo).isDirectory()) return null;
  } catch {
    return null;
  }

  if (
    realRepo !== realTargetsRoot &&
    !realRepo.startsWith(realTargetsRoot + path.sep)
  ) {
    return null;
  }

  return realRepo;
}

export interface AppInstance {
  app: Express;
  store: RunStore;
  orchestrator: RunOrchestrator;
}

export function createApp(options: CreateAppOptions): AppInstance {
  const store = new RunStore(options.storageFile);
  const orchestrator = new RunOrchestrator({
    store,
    llmConfig: options.llmConfig,
    llmOptions: options.llmOptions,
    draftsBaseDir: options.draftsBaseDir,
  });

  const app = express();
  app.use(express.json({ limit: '1mb' }));

  const allowedOrigin = (
    options.frontendOrigin ??
    process.env.FRONTEND_ORIGIN ??
    ''
  ).trim();

  app.use((req: Request, res: Response, next) => {
    const reqOrigin = req.headers.origin;
    if (allowedOrigin && reqOrigin === allowedOrigin) {
      res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    }
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  const runsLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: options.runsRateLimitMax ?? 10,
    standardHeaders: true,
    legacyHeaders: false,
  });

  app.post('/api/runs', runsLimiter, (req: Request, res: Response) => {
    const parsed = StartRunBodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid request body', details: parsed.error.issues });
      return;
    }

    const targetsDir = options.targetsDir ?? process.env.TARGETS_DIR;
    const resolvedRepo = resolveAllowedRepoDir(parsed.data.repoPath, targetsDir);
    if (!resolvedRepo) {
      res.status(400).json({
        error: 'Repository path must be a directory inside TARGETS_DIR',
      });
      return;
    }

    const run = orchestrator.startRun(resolvedRepo);
    res.status(201).json({
      runId: run.id,
      status: run.status,
      repoPath: run.repoPath,
      plan: run.plan,
    });
  });

  app.get('/api/runs/:id/events', (req: Request, res: Response) => {
    const run = store.getRun(String(req.params.id));
    if (!run) {
      res.status(404).json({ error: `Run '${req.params.id}' not found` });
      return;
    }

    const findings = run.findingIds
      .map((fid) => store.getFinding(fid))
      .filter((f): f is NonNullable<typeof f> => Boolean(f));

    res.json({
      runId: run.id,
      status: run.status,
      plan: run.plan,
      events: run.events,
      proposedRules: run.proposedRules ?? [],
      findings,
      notChecked: run.analysis?.notChecked ?? [],
      skippedDrafts: run.drafts?.skipped ?? [],
      error: run.error,
    });
  });

  app.post('/api/runs/:id/ownership/confirm', (req: Request, res: Response) => {
    const run = store.getRun(String(req.params.id));
    if (!run) {
      res.status(404).json({ error: `Run '${req.params.id}' not found` });
      return;
    }

    if (run.stopped || run.status !== 'awaiting_ownership_confirmation') {
      res.status(409).json({
        error: `Run '${run.id}' is in status '${run.status}' and cannot confirm ownership`,
      });
      return;
    }

    const parsed = ConfirmOwnershipBodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid request body', details: parsed.error.issues });
      return;
    }

    const updated = orchestrator.confirmOwnership(run.id, parsed.data.rules);
    res.json({
      runId: updated.id,
      status: updated.status,
    });
  });

  app.post('/api/findings/:id/approve', (req: Request, res: Response) => {
    const finding = store.getFinding(String(req.params.id));
    if (!finding) {
      res.status(404).json({ error: `Finding '${req.params.id}' not found` });
      return;
    }

    const parsed = DecisionBodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid request body', details: parsed.error.issues });
      return;
    }

    if (!finding.comment) {
      res.status(400).json({ error: `Finding '${finding.id}' has no drafted comment` });
      return;
    }

    if (finding.comment.status !== 'pending') {
      res.status(409).json({
        error: `Finding '${finding.id}' comment is already '${finding.comment.status}'`,
      });
      return;
    }

    finding.comment = { ...finding.comment, status: 'approved' };
    if (parsed.data.reviewerNote) {
      finding.reviewerNote = parsed.data.reviewerNote;
    }
    store.saveFinding(finding);
    store.appendAudit(finding.runId, 'approval', `Approved finding ${finding.id}`, {
      findingId: finding.id,
      route: finding.finding.route,
      reviewerNote: parsed.data.reviewerNote,
    });

    res.json({ finding });
  });

  app.post('/api/findings/:id/reject', (req: Request, res: Response) => {
    const finding = store.getFinding(String(req.params.id));
    if (!finding) {
      res.status(404).json({ error: `Finding '${req.params.id}' not found` });
      return;
    }

    const parsed = DecisionBodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid request body', details: parsed.error.issues });
      return;
    }

    if (!finding.comment) {
      res.status(400).json({ error: `Finding '${finding.id}' has no drafted comment` });
      return;
    }

    if (finding.comment.status !== 'pending') {
      res.status(409).json({
        error: `Finding '${finding.id}' comment is already '${finding.comment.status}'`,
      });
      return;
    }

    finding.comment = { ...finding.comment, status: 'rejected' };
    if (parsed.data.reviewerNote) {
      finding.reviewerNote = parsed.data.reviewerNote;
    }
    store.saveFinding(finding);
    store.appendAudit(finding.runId, 'rejection', `Rejected finding ${finding.id}`, {
      findingId: finding.id,
      route: finding.finding.route,
      reviewerNote: parsed.data.reviewerNote,
    });

    res.json({ finding });
  });

  app.post('/api/runs/:id/stop', (req: Request, res: Response) => {
    const run = store.getRun(String(req.params.id));
    if (!run) {
      res.status(404).json({ error: `Run '${req.params.id}' not found` });
      return;
    }

    const updated = orchestrator.stopRun(run.id);
    res.json({
      runId: updated.id,
      status: updated.status,
    });
  });

  app.get('/api/audit', (_req: Request, res: Response) => {
    res.json({ entries: store.getAuditLog() });
  });

  return { app, store, orchestrator };
}
