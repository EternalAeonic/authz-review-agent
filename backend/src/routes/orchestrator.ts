import os from 'node:os';
import path from 'node:path';
import { listRoutes } from '../analyzer/index.js';
import { analyzeAuthorization } from '../analysis/index.js';
import { buildContext } from '../context/index.js';
import { generateDrafts } from '../drafts/index.js';
import {
  inferOwnership,
  type LlmCallOptions,
  type LlmConfig,
  type OwnershipRule,
} from '../ownership/index.js';
import type { PlanStep, RunRecord, RunStore } from './store.js';

export interface OrchestratorOptions {
  store: RunStore;
  llmConfig: LlmConfig;
  llmOptions?: LlmCallOptions;
  draftsBaseDir?: string;
}

export class RunOrchestrator {
  private readonly store: RunStore;
  private readonly llmConfig: LlmConfig;
  private readonly llmOptions: LlmCallOptions;
  private readonly draftsBaseDir: string;
  private readonly activeTasks = new Map<string, Promise<void>>();

  constructor(options: OrchestratorOptions) {
    this.store = options.store;
    this.llmConfig = options.llmConfig;
    this.llmOptions = options.llmOptions ?? {};
    this.draftsBaseDir =
      options.draftsBaseDir ?? path.join(os.tmpdir(), 'authz-review-drafts');
  }

  private setPlanStep(
    run: RunRecord,
    stepName: string,
    status: PlanStep['status'],
  ): void {
    const step = run.plan.find((p) => p.step === stepName);
    if (step) {
      step.status = status;
    }
    this.store.appendAudit(run.id, 'plan_step', `${stepName}: ${status}`, {
      step: stepName,
      status,
    });
    this.store.saveRun(run);
  }

  startRun(repoPath: string): RunRecord {
    const run = this.store.createRun(repoPath);
    const task = this.executeDiscoveryPhase(run).finally(() => {
      this.activeTasks.delete(run.id);
    });
    this.activeTasks.set(run.id, task);
    return run;
  }

  confirmOwnership(runId: string, rules: OwnershipRule[]): RunRecord {
    const run = this.store.getRun(runId);
    if (!run) {
      throw new Error(`Run '${runId}' not found`);
    }
    run.confirmedRules = rules;
    run.status = 'running';
    this.setPlanStep(run, 'human_confirm_ownership', 'completed');

    const task = this.executeAnalysisAndDraftsPhase(run).finally(() => {
      this.activeTasks.delete(run.id);
    });
    this.activeTasks.set(run.id, task);
    return run;
  }

  stopRun(runId: string): RunRecord {
    const run = this.store.getRun(runId);
    if (!run) {
      throw new Error(`Run '${runId}' not found`);
    }
    run.stopped = true;
    run.status = 'stopped';
    for (const step of run.plan) {
      if (step.status === 'in_progress') {
        step.status = 'stopped';
      }
    }
    this.store.appendAudit(run.id, 'stop', 'Run stopped by user');
    this.store.saveRun(run);
    return run;
  }

  async waitForRun(runId: string): Promise<void> {
    const task = this.activeTasks.get(runId);
    if (task) {
      await task;
    }
  }

  private llmOptionsForRun(runId: string): LlmCallOptions {
    return {
      ...this.llmOptions,
      onPromptSize: ({ promptChars }) => {
        this.store.appendAudit(runId, 'tool_call', 'llmPrompt', { promptChars });
      },
    };
  }

  private markRunFailed(run: RunRecord, err: unknown): void {
    if (run.stopped) return;
    const msg = err instanceof Error ? err.message : String(err);
    run.status = 'failed';
    run.error = msg;
    for (const step of run.plan) {
      if (step.status === 'in_progress') {
        step.status = 'failed';
      }
    }
    this.store.appendAudit(run.id, 'error', msg);
    this.store.saveRun(run);
  }

  private async executeDiscoveryPhase(run: RunRecord): Promise<void> {
    try {
      if (run.stopped) return;
      this.setPlanStep(run, 'parse_routes', 'in_progress');
      this.store.appendAudit(run.id, 'tool_call', 'listRoutes', {
        repoPath: run.repoPath,
      });
      const analyzed = listRoutes(run.repoPath);
      this.setPlanStep(run, 'parse_routes', 'completed');

      if (run.stopped) return;
      this.setPlanStep(run, 'build_context', 'in_progress');
      this.store.appendAudit(run.id, 'tool_call', 'buildContext', {
        routeCount: analyzed.routes.length,
      });
      const context = buildContext(analyzed, run.repoPath);
      run.context = context;
      this.setPlanStep(run, 'build_context', 'completed');

      if (run.stopped) return;
      this.setPlanStep(run, 'infer_ownership', 'in_progress');
      this.store.appendAudit(run.id, 'tool_call', 'inferOwnership', {
        routeCount: context.routes.length,
      });
      const inferred = await inferOwnership(context, this.llmConfig, {
        ...this.llmOptionsForRun(run.id),
        onTruncated: (dropped) => {
          this.store.appendAudit(run.id, 'tool_call', 'ownershipPromptTruncated', {
            droppedFiles: dropped,
          });
        },
      });
      if (run.stopped) return;
      run.proposedRules = inferred.rules;
      this.setPlanStep(run, 'infer_ownership', 'completed');

      run.status = 'awaiting_ownership_confirmation';
      this.setPlanStep(run, 'human_confirm_ownership', 'in_progress');
      this.store.saveRun(run);
    } catch (err) {
      this.markRunFailed(run, err);
    }
  }

  private async executeAnalysisAndDraftsPhase(run: RunRecord): Promise<void> {
    try {
      if (run.stopped || !run.context || !run.confirmedRules) return;

      this.setPlanStep(run, 'analyze_authorization', 'in_progress');
      this.store.appendAudit(run.id, 'tool_call', 'analyzeAuthorization', {
        ruleCount: run.confirmedRules.length,
      });
      const analysis = await analyzeAuthorization(
        run.context,
        run.confirmedRules,
        run.repoPath,
        this.llmConfig,
        this.llmOptionsForRun(run.id),
      );
      if (run.stopped) return;
      run.analysis = analysis;

      // Persist analysis-stage findings immediately so detection is scorable even if drafting fails
      const findingByRoute = new Map<string, ReturnType<typeof this.store.createFinding>>();
      for (const finding of analysis.findings) {
        const stored = this.store.createFinding(run.id, finding);
        run.findingIds.push(stored.id);
        findingByRoute.set(`${finding.route}:${finding.cwe}`, stored);
      }
      this.store.saveRun(run);
      this.setPlanStep(run, 'analyze_authorization', 'completed');

      this.setPlanStep(run, 'draft_tests_and_comments', 'in_progress');
      const draftsOutDir = path.join(this.draftsBaseDir, run.id);
      this.store.appendAudit(run.id, 'tool_call', 'generateDrafts', {
        findingCount: analysis.findings.length,
        outputDir: draftsOutDir,
      });
      const drafts = await generateDrafts(
        analysis.findings,
        run.confirmedRules,
        run.repoPath,
        draftsOutDir,
        this.llmConfig,
        this.llmOptionsForRun(run.id),
      );
      if (run.stopped) return;
      run.drafts = drafts;

      for (const draft of drafts.drafts) {
        const stored = findingByRoute.get(`${draft.route}:${draft.cwe}`);
        if (stored) {
          stored.draft = draft;
          stored.comment = { ...draft.comment, status: 'pending' };
          this.store.saveFinding(stored);
        }
      }

      this.setPlanStep(run, 'draft_tests_and_comments', 'completed');
      run.status = 'awaiting_review';
      this.store.saveRun(run);
    } catch (err) {
      this.markRunFailed(run, err);
    }
  }
}
