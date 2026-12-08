import { useEffect, useMemo, useRef, useState } from 'react';
import { sound } from './sounds.ts';

function normalizeApiBase(raw: string | undefined): {
  baseUrl: string;
  configError: string | null;
} {
  const trimmed = (raw ?? '').trim().replace(/^["']+|["']+$/g, '').trim();
  if (!trimmed) {
    if (import.meta.env.DEV) {
      return { baseUrl: '', configError: null };
    }
    return {
      baseUrl: '',
      configError:
        'VITE_API_URL is empty or not configured. Set VITE_API_URL to your backend URL (e.g. https://your-backend.onrender.com).',
    };
  }
  const defaultProto = /^(localhost|127\.0\.0\.1)(:|\/|$)/i.test(trimmed)
    ? 'http://'
    : 'https://';
  const withProto = /^https?:\/\//i.test(trimmed)
    ? trimmed
    : `${defaultProto}${trimmed}`;
  const cleaned = withProto.replace(/\/+$/, '');
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('Invalid protocol');
    }
    return { baseUrl: cleaned, configError: null };
  } catch {
    return {
      baseUrl: '',
      configError: `VITE_API_URL is invalid ("${trimmed}"). Expected a valid http(s) URL.`,
    };
  }
}

const { baseUrl: API_BASE, configError: API_CONFIG_ERROR } = normalizeApiBase(
  import.meta.env.VITE_API_URL,
);

async function readJsonSafe<T>(res: Response): Promise<T> {
  const text = await res.text();
  if (!text) return {} as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`HTTP ${res.status} (non-JSON response): ${text.slice(0, 120)}`);
  }
}

type Policy =
  | 'owner_only'
  | 'owner_or_admin'
  | 'admin_only'
  | 'any_logged_in'
  | 'public';

interface OwnershipRule {
  resource: string;
  routes: string[];
  ownerField: string | null;
  policy: Policy;
  evidence: Array<{ sourceId: string; lines: number[] }>;
  question: string;
}

interface PlanStep {
  step: string;
  status: string;
}

interface AuditEntry {
  id: string;
  timestamp: string;
  runId: string;
  type: string;
  message: string;
  data?: Record<string, unknown>;
}

interface StoredFinding {
  id: string;
  finding: {
    route: string;
    cwe: string;
    severity: string;
    confidence: string;
    explanation: string;
    verificationStatus: 'verified' | 'unverified';
    verificationReason?: string;
    evidence: {
      file: string;
      startLine: number;
      endLine: number;
      snippet: string;
    };
  };
  draft?: {
    testFile: string;
    assumptions: string[];
    parseStatus: string;
  };
  comment: {
    status: 'pending' | 'approved' | 'rejected';
    suggestedFix: string;
    body: string;
  } | null;
}

interface RunEventsResponse {
  runId: string;
  status: string;
  plan: PlanStep[];
  events: AuditEntry[];
  proposedRules: OwnershipRule[];
  findings: StoredFinding[];
  notChecked: Array<{ route: string; reason: string }>;
  error?: string;
}

type RuleChoice = 'yes' | 'no' | 'depends_on_role';

const STEP_LABELS: Record<string, string> = {
  parse_routes: 'Parse routes & middleware',
  build_context: 'Build comment-blanked context',
  infer_ownership: 'Infer ownership rules',
  human_confirm_ownership: 'Confirm ownership rules',
  analyze_authorization: 'Analyze authorization',
  draft_tests_and_comments: 'Draft tests & review comments',
};

const SEVERITY_RANK: Record<string, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
};

const SEVERITY_BADGE: Record<string, string> = {
  critical: 'bg-red-950/80 text-[#f87171] border-[#f87171]/60',
  high: 'bg-orange-950/80 text-orange-300 border-orange-400/60',
  medium: 'bg-amber-950/80 text-[#fbbf24] border-[#fbbf24]/60',
  low: 'bg-slate-800 text-slate-300 border-slate-600',
};

function formatElapsed(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
}

function SpeakerIcon({ on }: { on: boolean }) {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      className="pixel-svg shrink-0"
    >
      <path d="M2 6H5L9 3V13L5 10H2V6Z" fill="currentColor" />
      {on ? (
        <path
          d="M11 5H12V11H11V5ZM13 3H14V13H13V3Z"
          fill="#39ff88"
        />
      ) : (
        <path
          d="M11 6H12V7H13V6H14V7H13V9H14V10H13V9H12V10H11V9H12V7H11V6Z"
          fill="#f87171"
        />
      )}
    </svg>
  );
}

function PixelShieldIcon() {
  return (
    <svg
      width="32"
      height="32"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      className="pixel-svg shrink-0"
    >
      <path
        d="M3 1H13V2H14V8H13V11H11V13H9V15H7V13H5V11H3V8H2V2H3V1Z"
        fill="#0f172a"
      />
      <path
        d="M3 1H13V2H3V1ZM2 2H3V8H2V2ZM13 2H14V8H13V2ZM3 8H4V11H3V8ZM12 8H13V11H12V8ZM4 11H6V13H4V11ZM10 11H12V13H10V11ZM6 13H10V14H6V13ZM7 14H9V15H7V14Z"
        fill="#22d3ee"
      />
      <path
        d="M6 6H10V7H11V10H5V7H6V6ZM7 4H9V6H7V4ZM7 7V9H9V7H7Z"
        fill="#39ff88"
      />
    </svg>
  );
}

function StepIcon({ status }: { status: string }) {
  if (status === 'completed') {
    return (
      <span
        aria-label="Completed"
        className="font-cyber-mono flex h-6 w-6 shrink-0 items-center justify-center border border-[#39ff88] bg-[#39ff88]/15 text-xs font-bold text-[#39ff88]"
      >
        ✓
      </span>
    );
  }
  if (status === 'in_progress') {
    return (
      <span
        aria-label="In progress"
        className="flex h-6 w-6 shrink-0 items-center justify-center border-2 border-[#22d3ee] border-t-transparent animate-spin"
      />
    );
  }
  if (status === 'failed' || status === 'stopped') {
    return (
      <span
        aria-label={status}
        className="font-cyber-mono flex h-6 w-6 shrink-0 items-center justify-center border border-[#f87171] bg-[#f87171]/15 text-xs font-bold text-[#f87171]"
      >
        ✕
      </span>
    );
  }
  return (
    <span
      aria-label="Pending"
      className="font-cyber-mono flex h-6 w-6 shrink-0 items-center justify-center border border-slate-700 bg-slate-900 text-xs text-slate-500"
    >
      ·
    </span>
  );
}

function deriveAuditActor(entry: AuditEntry): string {
  if (entry.type === 'approval' || entry.type === 'rejection' || entry.type === 'stop') {
    return 'Human';
  }
  if (entry.type === 'tool_call') {
    return 'Tool';
  }
  return 'Agent';
}

function deriveAuditOutcome(entry: AuditEntry): string {
  if (entry.type === 'error') return 'Failed';
  if (entry.type === 'stop') return 'Stopped';
  if (entry.type === 'approval') return 'Approved';
  if (entry.type === 'rejection') return 'Rejected';
  if (entry.data?.status && typeof entry.data.status === 'string') {
    return entry.data.status;
  }
  return 'OK';
}

export default function App() {
  const [repoPath, setRepoPath] = useState('');
  const [githubSlug, setGithubSlug] = useState('');
  const [runId, setRunId] = useState<string | null>(null);
  const [runData, setRunData] = useState<RunEventsResponse | null>(null);
  const [ruleChoices, setRuleChoices] = useState<Record<number, RuleChoice>>({});
  const [auditEntries, setAuditEntries] = useState<AuditEntry[]>([]);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [decidingId, setDecidingId] = useState<string | null>(null);
  const [auditLoading, setAuditLoading] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [soundEnabled, setSoundEnabled] = useState(() => {
    try {
      return localStorage.getItem('authz_sound_enabled') === 'true';
    } catch {
      return false;
    }
  });

  const seenCompletedStepsRef = useRef<Set<string>>(new Set());
  const seenAskRef = useRef(false);
  const seenFindingIdsRef = useRef<Set<string>>(new Set());
  const seenVerifiedIdsRef = useRef<Set<string>>(new Set());
  const lastErrorRef = useRef<string | null>(null);

  useEffect(() => {
    sound.setEnabled(soundEnabled);
    try {
      localStorage.setItem('authz_sound_enabled', String(soundEnabled));
    } catch {
      // Ignore storage errors
    }
  }, [soundEnabled]);

  async function fetchAudit() {
    if (API_CONFIG_ERROR) return;
    setAuditLoading(true);
    try {
      const res = await fetch(`${API_BASE}/api/audit`);
      if (res.ok) {
        const data = (await res.json()) as { entries: AuditEntry[] };
        setAuditEntries(data.entries);
      }
    } finally {
      setAuditLoading(false);
    }
  }

  async function fetchRunEvents(id: string) {
    if (API_CONFIG_ERROR) return;
    const res = await fetch(`${API_BASE}/api/runs/${id}/events`);
    if (!res.ok) return;
    const data = (await res.json()) as RunEventsResponse;
    setRunData(data);
    if (data.status === 'awaiting_ownership_confirmation') {
      setRuleChoices((prev) => {
        if (Object.keys(prev).length > 0) return prev;
        const init: Record<number, RuleChoice> = {};
        data.proposedRules.forEach((_, idx) => {
          init[idx] = 'yes';
        });
        return init;
      });
    }
  }

  useEffect(() => {
    fetchAudit().catch(() => {});
  }, []);

  useEffect(() => {
    if (!runId) return;
    fetchRunEvents(runId).catch(() => {});

    const interval = setInterval(() => {
      if (runData?.status && runData.status !== 'running') {
        return;
      }
      fetchRunEvents(runId).catch(() => {});
      fetchAudit().catch(() => {});
    }, 1000);

    return () => clearInterval(interval);
  }, [runId, runData?.status]);

  useEffect(() => {
    if (runData?.status !== 'running') return;
    const ticker = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(ticker);
  }, [runData?.status]);

  useEffect(() => {
    if (!runData) return;

    let playedStep = false;
    for (const p of runData.plan) {
      if (p.status === 'completed' && !seenCompletedStepsRef.current.has(p.step)) {
        seenCompletedStepsRef.current.add(p.step);
        if (!playedStep) {
          sound.step();
          playedStep = true;
        }
      }
    }

    if (
      runData.status === 'awaiting_ownership_confirmation' &&
      !seenAskRef.current
    ) {
      seenAskRef.current = true;
      sound.ask();
    }

    let playedFinding = false;
    let playedVerified = false;
    for (const item of runData.findings) {
      if (!seenFindingIdsRef.current.has(item.id)) {
        seenFindingIdsRef.current.add(item.id);
        if (!playedFinding) {
          sound.finding();
          playedFinding = true;
        }
      }
      if (
        item.finding.verificationStatus === 'verified' &&
        !seenVerifiedIdsRef.current.has(item.id)
      ) {
        seenVerifiedIdsRef.current.add(item.id);
        if (!playedVerified) {
          sound.verified();
          playedVerified = true;
        }
      }
    }
  }, [runData]);

  useEffect(() => {
    const activeError = errorMsg ?? runData?.error ?? null;
    if (activeError && activeError !== lastErrorRef.current) {
      lastErrorRef.current = activeError;
      sound.error();
    } else if (!activeError) {
      lastErrorRef.current = null;
    }
  }, [errorMsg, runData?.error]);

  const elapsedText = useMemo(() => {
    if (!runData || runData.events.length === 0) return '0s';
    const firstMs = Date.parse(runData.events[0].timestamp);
    if (Number.isNaN(firstMs)) return '0s';
    const endMs =
      runData.status === 'running'
        ? nowMs
        : Date.parse(runData.events[runData.events.length - 1].timestamp);
    return formatElapsed(endMs - firstMs);
  }, [runData, nowMs]);

  const sortedFindings = useMemo(() => {
    if (!runData?.findings) return [];
    return [...runData.findings].sort((a, b) => {
      const ra = SEVERITY_RANK[a.finding.severity.toLowerCase()] ?? 99;
      const rb = SEVERITY_RANK[b.finding.severity.toLowerCase()] ?? 99;
      return ra - rb;
    });
  }, [runData?.findings]);

  async function handleStartRun(e: React.FormEvent) {
    e.preventDefault();
    if (API_CONFIG_ERROR) {
      setErrorMsg(API_CONFIG_ERROR);
      return;
    }
    setErrorMsg(null);
    setStarting(true);
    setRuleChoices({});
    setRunData(null);
    seenCompletedStepsRef.current = new Set();
    seenAskRef.current = false;
    seenFindingIdsRef.current = new Set();
    seenVerifiedIdsRef.current = new Set();

    try {
      let payload: { repoPath: string } | { projectId: string };
      const trimmedSlug = githubSlug.trim();
      if (trimmedSlug) {
        const parts = trimmedSlug.split('/');
        if (parts.length !== 2 || !parts[0] || !parts[1]) {
          setErrorMsg('Enter GitHub repo as owner/repo');
          return;
        }
        const projRes = await fetch(`${API_BASE}/api/projects`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ owner: parts[0], repo: parts[1] }),
        });
        const projBody = await readJsonSafe<{ projectId?: string; error?: string }>(projRes);
        if (!projRes.ok || !projBody.projectId) {
          setErrorMsg(projBody.error ?? 'Failed to fetch GitHub repo');
          return;
        }
        payload = { projectId: projBody.projectId };
      } else {
        payload = { repoPath };
      }

      const res = await fetch(`${API_BASE}/api/runs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const body = await readJsonSafe<{ runId?: string; error?: string }>(res);
      if (!res.ok || !body.runId) {
        setErrorMsg(body.error ?? 'Failed to start run');
        return;
      }
      setRunId(body.runId);
      sound.start();
      await fetchRunEvents(body.runId);
      await fetchAudit();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Network error starting run');
    } finally {
      setStarting(false);
    }
  }

  async function handleStopRun() {
    if (!runId) return;
    sound.stop();
    setErrorMsg(null);
    setStopping(true);
    try {
      const res = await fetch(`${API_BASE}/api/runs/${runId}/stop`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      if (!res.ok) {
        const body = await readJsonSafe<{ error?: string }>(res);
        setErrorMsg(body.error ?? 'Failed to stop run');
      }
      await fetchRunEvents(runId);
      await fetchAudit();
    } finally {
      setStopping(false);
    }
  }

  async function handleConfirmOwnership() {
    if (!runId || !runData) return;
    setErrorMsg(null);
    setConfirming(true);
    try {
      const confirmed = runData.proposedRules.flatMap((rule, idx) => {
        const choice = ruleChoices[idx] ?? 'yes';
        if (choice === 'no') return [];
        if (choice === 'depends_on_role') {
          const rolePolicy: Policy = rule.ownerField ? 'owner_or_admin' : 'admin_only';
          return [{ ...rule, policy: rolePolicy }];
        }
        return [rule];
      });

      const res = await fetch(`${API_BASE}/api/runs/${runId}/ownership/confirm`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rules: confirmed }),
      });
      if (!res.ok) {
        const body = await readJsonSafe<{ error?: string }>(res);
        setErrorMsg(body.error ?? 'Failed to confirm ownership');
        return;
      }
      await fetchRunEvents(runId);
      await fetchAudit();
    } finally {
      setConfirming(false);
    }
  }

  async function handleFindingDecision(
    findingId: string,
    action: 'approve' | 'reject',
  ) {
    setErrorMsg(null);
    setDecidingId(findingId);
    try {
      const res = await fetch(`${API_BASE}/api/findings/${findingId}/${action}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      if (!res.ok) {
        const body = await readJsonSafe<{ error?: string }>(res);
        setErrorMsg(body.error ?? `Failed to ${action} finding`);
        return;
      }
      if (action === 'approve') {
        sound.approve();
      } else {
        sound.reject();
      }
      if (runId) {
        await fetchRunEvents(runId);
      }
      await fetchAudit();
    } finally {
      setDecidingId(null);
    }
  }

  return (
    <div
      className="cyber-bg text-[14px] text-slate-200"
      onClickCapture={(e) => {
        if ((e.target as HTMLElement | null)?.closest('button')) {
          sound.click();
        }
      }}
    >
      <div className="cyber-scanlines" aria-hidden="true" />
      <div className="relative z-10 mx-auto max-w-5xl space-y-6 px-4 py-8">
        <header className="pixel-card flex flex-wrap items-center justify-between gap-4 p-5">
          <div className="flex items-center gap-3.5">
            <PixelShieldIcon />
            <div>
              <h1 className="font-cyber-mono text-xl font-bold tracking-tight text-[#22d3ee]">
                AUTHORIZATION REVIEW AGENT
              </h1>
              <p className="mt-1 text-sm text-slate-300">
                Deterministic route &amp; evidence verification with human-in-the-loop approval.
              </p>
            </div>
          </div>
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => setSoundEnabled((v) => !v)}
              aria-pressed={soundEnabled}
              className="font-cyber-mono inline-flex items-center gap-2 border border-slate-700 bg-[#0a0e1a] px-3 py-2 text-xs font-medium text-slate-200 hover:border-[#22d3ee]"
            >
              <SpeakerIcon on={soundEnabled} />
              Sound: {soundEnabled ? 'on' : 'off'}
            </button>
            {runId && (
              <button
                type="button"
                onClick={handleStopRun}
                disabled={stopping || runData?.status === 'stopped'}
                className="font-cyber-mono border-2 border-[#f87171] bg-red-950/80 px-5 py-2 text-sm font-bold text-[#f87171] hover:bg-red-900/80 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {stopping ? 'STOPPING…' : 'STOP RUN'}
              </button>
            )}
          </div>
        </header>

        {/* Persistent Approval Banner */}
        <div
          role="status"
          className="pixel-card font-cyber-mono flex items-center gap-2.5 border-[#22d3ee]/50 px-4 py-3 text-sm font-medium text-[#22d3ee]"
        >
          <span className="status-dot-blink inline-block h-2.5 w-2.5 bg-[#39ff88]" />
          Nothing is posted to GitHub until you approve.
        </div>

        {(API_CONFIG_ERROR || errorMsg) && (
          <div
            role="alert"
            className="pixel-card border-[#f87171] bg-red-950/90 px-4 py-3 text-sm text-[#f87171]"
          >
            <strong className="font-cyber-mono font-bold">ERROR:</strong>{' '}
            {API_CONFIG_ERROR ?? errorMsg}
          </div>
        )}

        {/* 1. Start Run */}
        <section className="pixel-card p-5">
          <h2 className="font-cyber-mono mb-3 text-base font-bold uppercase tracking-wider text-[#22d3ee]">
            Start Review Run
          </h2>
          <form onSubmit={handleStartRun} className="flex flex-wrap gap-3">
            <input
              type="text"
              value={repoPath}
              onChange={(e) => setRepoPath(e.target.value)}
              placeholder="Local path inside TARGETS_DIR (e.g. demo-app)"
              className="font-cyber-mono min-w-[240px] flex-1 border border-slate-700 bg-[#0a0e1a] px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-[#22d3ee] focus:outline-none"
              required={!githubSlug.trim()}
            />
            <input
              type="text"
              value={githubSlug}
              onChange={(e) => setGithubSlug(e.target.value)}
              placeholder="or GitHub owner/repo"
              className="font-cyber-mono min-w-[200px] flex-1 border border-slate-700 bg-[#0a0e1a] px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-[#22d3ee] focus:outline-none"
            />
            <button
              type="submit"
              disabled={starting}
              className="font-cyber-mono border-2 border-[#22d3ee] bg-[#22d3ee]/15 px-5 py-2 text-sm font-bold text-[#22d3ee] hover:bg-[#22d3ee]/25 disabled:cursor-not-allowed disabled:opacity-60"
            >
              {starting ? 'STARTING…' : 'START RUN'}
            </button>
          </form>
        </section>

        {/* 2. Run View: Vertical Stepper & Live Trace */}
        {!runData ? (
          <section className="pixel-card p-6 text-center text-sm text-slate-400">
            No active run yet. Enter a target directory or GitHub{' '}
            <code className="font-cyber-mono text-[#22d3ee]">owner/repo</code> above to begin.
          </section>
        ) : (
          <section className="pixel-card p-5">
            <div className="mb-4 flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-3">
              <h2 className="font-cyber-mono text-base font-bold uppercase tracking-wider text-[#22d3ee]">
                Run Pipeline{' '}
                <span className="text-sm font-normal text-slate-400">({runData.runId})</span>
              </h2>
              <div className="flex items-center gap-3 text-sm">
                <span className="text-slate-400">
                  Elapsed:{' '}
                  <strong className="font-cyber-mono text-slate-100">{elapsedText}</strong>
                </span>
                <span className="font-cyber-mono inline-flex items-center gap-2 border border-slate-700 bg-[#0a0e1a] px-3 py-0.5 text-xs font-medium text-[#22d3ee]">
                  {runData.status === 'running' && (
                    <span className="status-dot-blink inline-block h-2 w-2 bg-[#39ff88]" />
                  )}
                  {runData.status}
                </span>
              </div>
            </div>

            {runData.error && (
              <div className="mb-4 border border-[#f87171]/70 bg-red-950/60 p-3 text-sm text-[#f87171]">
                <strong className="font-cyber-mono">Run failed:</strong> {runData.error}
              </div>
            )}

            <ol className="space-y-3">
              {runData.plan.map((p, idx) => (
                <li key={p.step} className="flex items-center gap-3">
                  <StepIcon status={p.status} />
                  <div className="flex flex-1 items-center justify-between border-b border-slate-800/80 pb-2">
                    <div>
                      <span className="text-sm font-medium text-slate-100">
                        {idx + 1}. {STEP_LABELS[p.step] ?? p.step}
                      </span>
                      <span className="font-cyber-mono ml-2 text-xs text-slate-400">
                        ({p.step})
                      </span>
                    </div>
                    <span className="font-cyber-mono text-xs capitalize text-slate-300">
                      {p.status.replace('_', ' ')}
                    </span>
                  </div>
                </li>
              ))}
            </ol>

            <div className="mt-4">
              <h3 className="font-cyber-mono mb-2 text-xs font-bold uppercase tracking-wider text-slate-400">
                Event Trace
              </h3>
              {runData.events.length === 0 ? (
                <p className="text-sm text-slate-400">Waiting for events…</p>
              ) : (
                <ul className="font-cyber-mono max-h-44 space-y-1 overflow-y-auto border border-slate-800 bg-[#0a0e1a] p-3 text-xs text-slate-200">
                  {runData.events.map((ev) => (
                    <li key={ev.id}>
                      <span className="text-[#22d3ee]">[{ev.type}]</span> {ev.message}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </section>
        )}

        {/* 3. Ownership Confirmation Card */}
        {runData?.status === 'awaiting_ownership_confirmation' && (
          <section className="pixel-card p-5">
            <h2 className="font-cyber-mono mb-1 text-base font-bold uppercase tracking-wider text-[#22d3ee]">
              Confirm Access Rules
            </h2>
            <p className="mb-4 text-sm text-slate-300">
              Review each inferred rule before running authorization analysis.
            </p>

            {runData.proposedRules.length === 0 ? (
              <p className="border border-slate-800 bg-[#0a0e1a] p-4 text-sm text-slate-400">
                No ownership rules were proposed for this repository.
              </p>
            ) : (
              <div className="space-y-4">
                {runData.proposedRules.map((rule, idx) => {
                  const choice = ruleChoices[idx] ?? 'yes';
                  return (
                    <div
                      key={idx}
                      className="border border-slate-800 bg-[#0a0e1a] p-4"
                    >
                      <div className="flex flex-wrap items-baseline justify-between gap-2">
                        <h3 className="font-cyber-mono text-base font-bold text-[#22d3ee]">
                          {rule.resource}
                        </h3>
                        <span className="font-cyber-mono border border-slate-700 bg-slate-900 px-2 py-0.5 text-xs text-slate-200">
                          {rule.policy}
                          {rule.ownerField ? ` (${rule.ownerField})` : ''}
                        </span>
                      </div>

                      <div className="font-cyber-mono mt-1 text-xs text-slate-300">
                        Routes: {rule.routes.join(', ')}
                      </div>

                      <p className="mt-2 text-sm text-slate-100">{rule.question}</p>

                      <div className="font-cyber-mono mt-2 text-xs text-slate-400">
                        Evidence:{' '}
                        {rule.evidence
                          .map((ev) => `${ev.sourceId} (lines ${ev.lines.join(', ')})`)
                          .join(' · ')}
                      </div>

                      <div className="mt-4 flex flex-wrap gap-2">
                        <button
                          type="button"
                          onClick={() =>
                            setRuleChoices((c) => ({ ...c, [idx]: 'yes' }))
                          }
                          className={`font-cyber-mono px-5 py-2 text-sm font-bold ${
                            choice === 'yes'
                              ? 'border-2 border-[#39ff88] bg-[#39ff88]/20 text-[#39ff88]'
                              : 'border border-slate-700 bg-slate-900 text-slate-300 hover:border-slate-500'
                          }`}
                        >
                          Yes
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            setRuleChoices((c) => ({ ...c, [idx]: 'no' }))
                          }
                          className={`font-cyber-mono px-5 py-2 text-sm font-bold ${
                            choice === 'no'
                              ? 'border-2 border-[#f87171] bg-[#f87171]/20 text-[#f87171]'
                              : 'border border-slate-700 bg-slate-900 text-slate-300 hover:border-slate-500'
                          }`}
                        >
                          No
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            setRuleChoices((c) => ({
                              ...c,
                              [idx]: 'depends_on_role',
                            }))
                          }
                          className={`font-cyber-mono px-5 py-2 text-sm font-bold ${
                            choice === 'depends_on_role'
                              ? 'border-2 border-[#22d3ee] bg-[#22d3ee]/20 text-[#22d3ee]'
                              : 'border border-slate-700 bg-slate-900 text-slate-300 hover:border-slate-500'
                          }`}
                        >
                          Depends on role
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            <button
              type="button"
              onClick={handleConfirmOwnership}
              disabled={confirming}
              className="font-cyber-mono mt-5 border-2 border-[#22d3ee] bg-[#22d3ee]/15 px-5 py-2.5 text-sm font-bold text-[#22d3ee] hover:bg-[#22d3ee]/25 disabled:cursor-not-allowed disabled:opacity-60"
            >
              {confirming ? 'CONFIRMING…' : 'CONFIRM RULES & ANALYZE'}
            </button>
          </section>
        )}

        {/* 4, 5, 6. Findings List, Evidence Panel, Test Preview & Approval Queue */}
        {runData && (
          <section className="pixel-card p-5">
            <div className="mb-4 flex items-center justify-between">
              <h2 className="font-cyber-mono text-base font-bold uppercase tracking-wider text-[#22d3ee]">
                Findings &amp; Approval Queue
              </h2>
              <span className="font-cyber-mono text-xs text-slate-400">
                {sortedFindings.length} finding(s)
              </span>
            </div>

            {sortedFindings.length === 0 ? (
              <div className="border border-slate-800 bg-[#0a0e1a] p-4 text-sm text-slate-400">
                {runData.status === 'running' ||
                runData.status === 'awaiting_ownership_confirmation'
                  ? 'Findings will appear here once authorization analysis completes.'
                  : 'No findings reported for this run.'}
              </div>
            ) : (
              <div className="space-y-5">
                {sortedFindings.map((item) => {
                  const sevKey = item.finding.severity.toLowerCase();
                  const sevClasses =
                    SEVERITY_BADGE[sevKey] ?? SEVERITY_BADGE.low;
                  const snippetLines = item.finding.evidence.snippet.split(/\r?\n/);
                  const isVerified = item.finding.verificationStatus === 'verified';

                  return (
                    <article
                      key={item.id}
                      className="border border-slate-800 bg-[#0f172a] p-4"
                    >
                      {/* Finding Header */}
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <span
                            className={`font-cyber-mono border px-2 py-0.5 text-xs font-bold uppercase ${sevClasses}`}
                          >
                            {item.finding.severity}
                          </span>
                          <span className="font-cyber-mono border border-[#22d3ee]/50 bg-[#22d3ee]/10 px-2 py-0.5 text-xs font-semibold text-[#22d3ee]">
                            {item.finding.cwe}
                          </span>
                          <span className="font-cyber-mono text-xs text-slate-300">
                            Confidence: <strong>{item.finding.confidence}</strong>
                          </span>
                        </div>
                        <span className="font-cyber-mono text-sm font-bold text-[#22d3ee]">
                          {item.finding.route}
                        </span>
                      </div>

                      <p className="mt-2 text-sm text-slate-200">
                        {item.finding.explanation}
                      </p>

                      {/* Evidence Panel */}
                      <div className="mt-4 border border-slate-800 bg-[#0a0e1a]">
                        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 bg-[#0f172a] px-3 py-2 text-xs">
                          <span className="font-cyber-mono font-medium text-[#22d3ee]">
                            {item.finding.evidence.file}:{item.finding.evidence.startLine}-
                            {item.finding.evidence.endLine}
                          </span>
                          <span
                            className={`font-cyber-mono border px-2.5 py-0.5 font-bold ${
                              isVerified
                                ? 'border-[#39ff88]/60 bg-[#39ff88]/15 text-[#39ff88]'
                                : 'border-[#fbbf24]/60 bg-[#fbbf24]/15 text-[#fbbf24]'
                            }`}
                          >
                            {isVerified ? 'Evidence verified' : 'Unverified'}
                          </span>
                        </div>
                        <div className="font-cyber-mono overflow-x-auto p-3 text-xs leading-relaxed">
                          {snippetLines.map((lineText, lineIdx) => {
                            const lineNum = item.finding.evidence.startLine + lineIdx;
                            return (
                              <div
                                key={lineNum}
                                className="flex border-l-2 border-[#22d3ee]/60 bg-[#22d3ee]/5 px-2 text-slate-100"
                              >
                                <span className="w-10 shrink-0 select-none pr-3 text-right text-slate-500">
                                  {lineNum}
                                </span>
                                <span className="whitespace-pre">{lineText}</span>
                              </div>
                            );
                          })}
                        </div>
                      </div>

                      {/* Draft Test Preview */}
                      {item.draft && (
                        <div className="mt-3 border border-slate-800 bg-[#0a0e1a] p-3">
                          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                            <span className="font-cyber-mono font-bold text-[#fbbf24]">
                              Draft test: unverified, not run
                            </span>
                            <span className="font-cyber-mono text-slate-400">
                              {item.draft.testFile} ({item.draft.parseStatus})
                            </span>
                          </div>
                          <pre className="font-cyber-mono mt-2 overflow-x-auto text-xs text-slate-300">
                            {item.draft.assumptions.length > 0
                              ? item.draft.assumptions
                                  .map((a) => `// Assumption: ${a}`)
                                  .join('\n')
                              : '// No assumptions listed'}
                          </pre>
                        </div>
                      )}

                      {/* Approval Queue Controls */}
                      {item.comment && (
                        <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-slate-800 pt-3">
                          <div className="font-cyber-mono text-xs text-slate-300">
                            Comment status:{' '}
                            <strong
                              className={`uppercase ${
                                item.comment.status === 'approved'
                                  ? 'text-[#39ff88]'
                                  : item.comment.status === 'rejected'
                                    ? 'text-[#f87171]'
                                    : 'text-[#fbbf24]'
                              }`}
                            >
                              {item.comment.status}
                            </strong>
                          </div>
                          {item.comment.status === 'pending' && (
                            <div className="flex gap-2">
                              <button
                                type="button"
                                disabled={decidingId === item.id}
                                onClick={() =>
                                  handleFindingDecision(item.id, 'approve')
                                }
                                className="font-cyber-mono border-2 border-[#39ff88] bg-[#39ff88]/15 px-4 py-1.5 text-sm font-bold text-[#39ff88] hover:bg-[#39ff88]/25 disabled:opacity-50"
                              >
                                APPROVE
                              </button>
                              <button
                                type="button"
                                disabled={decidingId === item.id}
                                onClick={() =>
                                  handleFindingDecision(item.id, 'reject')
                                }
                                className="font-cyber-mono border-2 border-[#f87171] bg-[#f87171]/15 px-4 py-1.5 text-sm font-bold text-[#f87171] hover:bg-[#f87171]/25 disabled:opacity-50"
                              >
                                REJECT
                              </button>
                            </div>
                          )}
                        </div>
                      )}
                    </article>
                  );
                })}
              </div>
            )}

            {runData.notChecked.length > 0 && (
              <div className="mt-4 border border-slate-800 bg-[#0a0e1a] p-3 text-xs text-slate-300">
                <strong className="font-cyber-mono text-[#fbbf24]">
                  Not checked ({runData.notChecked.length}):
                </strong>{' '}
                {runData.notChecked
                  .map((n) => `${n.route} (${n.reason})`)
                  .join(', ')}
              </div>
            )}
          </section>
        )}

        {/* 7. Audit Log */}
        <section className="pixel-card p-5">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="font-cyber-mono text-base font-bold uppercase tracking-wider text-[#22d3ee]">
              Audit Log
            </h2>
            <button
              type="button"
              onClick={() => fetchAudit()}
              disabled={auditLoading}
              className="font-cyber-mono border border-slate-700 bg-[#0a0e1a] px-3 py-1.5 text-xs font-medium text-[#22d3ee] hover:border-[#22d3ee] disabled:opacity-50"
            >
              {auditLoading ? 'REFRESHING…' : 'REFRESH'}
            </button>
          </div>
          <div className="overflow-x-auto border border-slate-800 bg-[#0f172a]">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="font-cyber-mono border-b border-slate-800 bg-[#0a0e1a] text-slate-300">
                  <th className="p-2.5 font-semibold">Time</th>
                  <th className="p-2.5 font-semibold">Actor</th>
                  <th className="p-2.5 font-semibold">Action</th>
                  <th className="p-2.5 font-semibold">Outcome</th>
                </tr>
              </thead>
              <tbody>
                {auditEntries.map((entry) => (
                  <tr key={entry.id} className="border-b border-slate-800/70">
                    <td className="font-cyber-mono p-2.5 text-slate-400">
                      {entry.timestamp}
                    </td>
                    <td className="p-2.5 font-medium text-slate-100">
                      {deriveAuditActor(entry)}
                    </td>
                    <td className="p-2.5 text-slate-200">
                      <span className="font-cyber-mono mr-1.5 text-[#22d3ee]">
                        [{entry.type}]
                      </span>
                      {entry.message}
                    </td>
                    <td className="font-cyber-mono p-2.5 text-slate-300">
                      {deriveAuditOutcome(entry)}
                    </td>
                  </tr>
                ))}
                {auditEntries.length === 0 && (
                  <tr>
                    <td colSpan={4} className="p-4 text-center text-sm text-slate-400">
                      {auditLoading ? 'Loading audit log…' : 'No audit entries yet.'}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </section>
      </div>
    </div>
  );
}
