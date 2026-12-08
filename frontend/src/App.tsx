import { useEffect, useState } from 'react';

const API_BASE = (import.meta.env.VITE_API_URL ?? '').replace(/\/+$/, '');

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

export default function App() {
  const [repoPath, setRepoPath] = useState('');
  const [githubSlug, setGithubSlug] = useState('');
  const [runId, setRunId] = useState<string | null>(null);
  const [runData, setRunData] = useState<RunEventsResponse | null>(null);
  const [ruleChoices, setRuleChoices] = useState<Record<number, boolean>>({});
  const [auditEntries, setAuditEntries] = useState<AuditEntry[]>([]);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  async function fetchAudit() {
    const res = await fetch(`${API_BASE}/api/audit`);
    if (res.ok) {
      const data = (await res.json()) as { entries: AuditEntry[] };
      setAuditEntries(data.entries);
    }
  }

  async function fetchRunEvents(id: string) {
    const res = await fetch(`${API_BASE}/api/runs/${id}/events`);
    if (!res.ok) return;
    const data = (await res.json()) as RunEventsResponse;
    setRunData(data);
    if (data.status === 'awaiting_ownership_confirmation') {
      setRuleChoices((prev) => {
        if (Object.keys(prev).length > 0) return prev;
        const init: Record<number, boolean> = {};
        data.proposedRules.forEach((_, idx) => {
          init[idx] = true;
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
      if (runData?.status && !['running'].includes(runData.status)) {
        return;
      }
      fetchRunEvents(runId).catch(() => {});
      fetchAudit().catch(() => {});
    }, 1000);

    return () => clearInterval(interval);
  }, [runId, runData?.status]);

  async function handleStartRun(e: React.FormEvent) {
    e.preventDefault();
    setErrorMsg(null);
    setRuleChoices({});
    setRunData(null);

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
      const projBody = (await projRes.json()) as { projectId?: string; error?: string };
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
    const body = (await res.json()) as { runId?: string; error?: string };
    if (!res.ok || !body.runId) {
      setErrorMsg(body.error ?? 'Failed to start run');
      return;
    }
    setRunId(body.runId);
    await fetchRunEvents(body.runId);
    await fetchAudit();
  }

  async function handleStopRun() {
    if (!runId) return;
    setErrorMsg(null);
    const res = await fetch(`${API_BASE}/api/runs/${runId}/stop`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    if (!res.ok) {
      const body = (await res.json()) as { error?: string };
      setErrorMsg(body.error ?? 'Failed to stop run');
    }
    await fetchRunEvents(runId);
    await fetchAudit();
  }

  async function handleConfirmOwnership() {
    if (!runId || !runData) return;
    setErrorMsg(null);
    const confirmed = runData.proposedRules.filter((_, idx) => ruleChoices[idx]);
    const res = await fetch(`${API_BASE}/api/runs/${runId}/ownership/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rules: confirmed }),
    });
    if (!res.ok) {
      const body = (await res.json()) as { error?: string };
      setErrorMsg(body.error ?? 'Failed to confirm ownership');
      return;
    }
    await fetchRunEvents(runId);
    await fetchAudit();
  }

  async function handleFindingDecision(
    findingId: string,
    action: 'approve' | 'reject',
  ) {
    setErrorMsg(null);
    const res = await fetch(`${API_BASE}/api/findings/${findingId}/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    if (!res.ok) {
      const body = (await res.json()) as { error?: string };
      setErrorMsg(body.error ?? `Failed to ${action} finding`);
      return;
    }
    if (runId) {
      await fetchRunEvents(runId);
    }
    await fetchAudit();
  }

  return (
    <div className="mx-auto max-w-5xl space-y-6 p-6">
      <header className="border-b pb-3">
        <h1 className="text-2xl font-bold">Authorization Review Agent</h1>
      </header>

      {errorMsg && (
        <div className="rounded border border-red-300 bg-red-50 p-3 text-sm text-red-800">
          {errorMsg}
        </div>
      )}

      {/* 1. Start Run + Stop Button */}
      <section className="rounded border bg-white p-4">
        <h2 className="mb-3 text-lg font-semibold">Start Run</h2>
        <form onSubmit={handleStartRun} className="flex flex-wrap gap-2">
          <input
            type="text"
            value={repoPath}
            onChange={(e) => setRepoPath(e.target.value)}
            placeholder="Local path inside TARGETS_DIR (e.g. demo-app)"
            className="min-w-[220px] flex-1 rounded border px-3 py-1.5 text-sm"
            required={!githubSlug.trim()}
          />
          <input
            type="text"
            value={githubSlug}
            onChange={(e) => setGithubSlug(e.target.value)}
            placeholder="or GitHub owner/repo"
            className="min-w-[180px] flex-1 rounded border px-3 py-1.5 text-sm"
          />
          <button
            type="submit"
            className="rounded bg-blue-600 px-4 py-1.5 text-sm font-medium text-white hover:bg-blue-700"
          >
            Start Run
          </button>
          {runId && (
            <button
              type="button"
              onClick={handleStopRun}
              className="rounded bg-red-600 px-4 py-1.5 text-sm font-medium text-white hover:bg-red-700"
            >
              Stop
            </button>
          )}
        </form>
      </section>

      {/* 2. Live Trace */}
      {runData && (
        <section className="rounded border bg-white p-4">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="text-lg font-semibold">Live Trace ({runData.runId})</h2>
            <span className="rounded bg-gray-100 px-2 py-0.5 text-xs font-mono">
              {runData.status}
            </span>
          </div>

          {runData.error && (
            <p className="mb-3 text-sm text-red-700">Error: {runData.error}</p>
          )}

          <div className="mb-3 flex flex-wrap gap-2">
            {runData.plan.map((p) => (
              <span
                key={p.step}
                className="rounded border px-2 py-1 text-xs font-mono"
              >
                {p.step}: <strong>{p.status}</strong>
              </span>
            ))}
          </div>

          <ul className="max-h-48 space-y-1 overflow-y-auto border-t pt-2 text-xs font-mono">
            {runData.events.map((ev) => (
              <li key={ev.id}>
                [{ev.type}] {ev.message}
              </li>
            ))}
          </ul>
        </section>
      )}

      {/* 3. Ownership Confirmation Card */}
      {runData?.status === 'awaiting_ownership_confirmation' && (
        <section className="rounded border bg-white p-4">
          <h2 className="mb-3 text-lg font-semibold">Confirm Ownership Rules</h2>
          <div className="space-y-3">
            {runData.proposedRules.map((rule, idx) => (
              <div key={idx} className="rounded border p-3 text-sm">
                <div className="flex items-start justify-between gap-4">
                  <div>
                    <div className="font-semibold">
                      {rule.resource} — <span className="font-mono">{rule.policy}</span>
                    </div>
                    <div className="text-xs text-gray-600">
                      Routes: {rule.routes.join(', ')} | Owner field:{' '}
                      {rule.ownerField ?? 'null'}
                    </div>
                    <p className="mt-1">{rule.question}</p>
                  </div>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      onClick={() => setRuleChoices((c) => ({ ...c, [idx]: true }))}
                      className={`rounded px-3 py-1 text-xs font-medium ${
                        ruleChoices[idx]
                          ? 'bg-green-600 text-white'
                          : 'border bg-white text-gray-700'
                      }`}
                    >
                      Yes
                    </button>
                    <button
                      type="button"
                      onClick={() => setRuleChoices((c) => ({ ...c, [idx]: false }))}
                      className={`rounded px-3 py-1 text-xs font-medium ${
                        ruleChoices[idx] === false
                          ? 'bg-gray-700 text-white'
                          : 'border bg-white text-gray-700'
                      }`}
                    >
                      No
                    </button>
                  </div>
                </div>
              </div>
            ))}
          </div>
          <button
            type="button"
            onClick={handleConfirmOwnership}
            className="mt-4 rounded bg-blue-600 px-4 py-1.5 text-sm font-medium text-white hover:bg-blue-700"
          >
            Confirm Selected Rules
          </button>
        </section>
      )}

      {/* 4. Findings List */}
      {runData && (runData.findings.length > 0 || runData.notChecked.length > 0) && (
        <section className="rounded border bg-white p-4">
          <h2 className="mb-3 text-lg font-semibold">Findings</h2>
          <div className="space-y-4">
            {runData.findings.map((item) => (
              <div key={item.id} className="rounded border p-3 text-sm">
                <div className="flex items-center justify-between">
                  <div className="font-semibold">
                    {item.finding.cwe} on <span className="font-mono">{item.finding.route}</span>
                  </div>
                  <span className="text-xs font-mono">
                    {item.finding.severity} | {item.finding.verificationStatus} | comment:{' '}
                    {item.comment?.status ?? 'none'}
                  </span>
                </div>
                <p className="mt-1 text-gray-800">{item.finding.explanation}</p>
                <div className="mt-2 text-xs text-gray-600">
                  Evidence: {item.finding.evidence.file}:
                  {item.finding.evidence.startLine}-{item.finding.evidence.endLine}
                </div>
                <pre className="mt-1 overflow-x-auto rounded bg-gray-100 p-2 text-xs">
                  {item.finding.evidence.snippet}
                </pre>
                {item.draft && (
                  <div className="mt-2 rounded bg-gray-50 p-2 text-xs">
                    <div>
                      Draft test: <code>{item.draft.testFile}</code> ({item.draft.parseStatus})
                    </div>
                    <div>Assumptions: {item.draft.assumptions.join('; ')}</div>
                  </div>
                )}
                {item.comment && item.comment.status === 'pending' && (
                  <div className="mt-3 flex gap-2">
                    <button
                      type="button"
                      onClick={() => handleFindingDecision(item.id, 'approve')}
                      className="rounded bg-green-600 px-3 py-1 text-xs font-medium text-white hover:bg-green-700"
                    >
                      Approve
                    </button>
                    <button
                      type="button"
                      onClick={() => handleFindingDecision(item.id, 'reject')}
                      className="rounded bg-red-600 px-3 py-1 text-xs font-medium text-white hover:bg-red-700"
                    >
                      Reject
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>

          {runData.notChecked.length > 0 && (
            <div className="mt-4 border-t pt-3 text-xs text-gray-600">
              <strong>Not checked:</strong>{' '}
              {runData.notChecked.map((n) => `${n.route} (${n.reason})`).join(', ')}
            </div>
          )}
        </section>
      )}

      {/* 5. Audit Log Table */}
      <section className="rounded border bg-white p-4">
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-lg font-semibold">Audit Log</h2>
          <button
            type="button"
            onClick={() => fetchAudit()}
            className="rounded border px-3 py-1 text-xs hover:bg-gray-50"
          >
            Refresh
          </button>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="border-b bg-gray-50">
                <th className="p-2">Time</th>
                <th className="p-2">Run</th>
                <th className="p-2">Type</th>
                <th className="p-2">Message</th>
              </tr>
            </thead>
            <tbody>
              {auditEntries.map((entry) => (
                <tr key={entry.id} className="border-b">
                  <td className="p-2 font-mono">{entry.timestamp}</td>
                  <td className="p-2 font-mono">{entry.runId}</td>
                  <td className="p-2 font-mono">{entry.type}</td>
                  <td className="p-2">{entry.message}</td>
                </tr>
              ))}
              {auditEntries.length === 0 && (
                <tr>
                  <td colSpan={4} className="p-2 text-gray-500">
                    No audit entries yet.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
