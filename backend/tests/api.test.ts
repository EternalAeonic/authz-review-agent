import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import type { LlmConfig } from '../src/ownership/index.js';
import { createApp } from '../src/routes/app.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const FAKE_CONFIG: LlmConfig = {
  baseUrl: 'https://fake-llm.local/v1',
  model: 'fake-model',
  apiKey: 'sk-fake-key',
};

function okResponse(content: unknown): Response {
  return new Response(
    JSON.stringify({
      choices: [{ message: { content: JSON.stringify(content) } }],
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

function makeTarGz(
  entries: Array<{ name: string; content?: string; typeflag?: string }>,
): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const header = Buffer.alloc(512, 0);
    const data = Buffer.from(entry.content ?? '', 'utf8');
    header.write(entry.name, 0, Math.min(100, entry.name.length), 'utf8');
    header.write('0000644\0', 100, 8, 'utf8');
    header.write('0000000\0', 108, 8, 'utf8');
    header.write('0000000\0', 116, 8, 'utf8');
    header.write(data.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'utf8');
    header.write('00000000000\0', 136, 12, 'utf8');
    header.fill(0x20, 148, 156);
    header.write(entry.typeflag ?? '0', 156, 1, 'utf8');
    header.write('ustar\0', 257, 6, 'utf8');
    header.write('00', 263, 2, 'utf8');

    let checksum = 0;
    for (let i = 0; i < 512; i++) checksum += header[i];
    header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'utf8');
    blocks.push(header);

    if (data.length > 0) {
      const padded = Buffer.alloc(Math.ceil(data.length / 512) * 512, 0);
      data.copy(padded);
      blocks.push(padded);
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(blocks));
}

function makeSampleRepo(parentDir?: string): string {
  const repoDir = parentDir
    ? path.join(parentDir, 'sample-repo')
    : makeTempDir('authz-api-repo-');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, 'server.js'),
    [
      "const express = require('express');",
      'const app = express();',
      'function auth(req, res, next) { next(); }',
      "app.get('/invoices/:id', auth, (req, res) => {",
      '  res.json({ id: req.params.id });',
      '});',
      "app.get('/admin/stats', auth, (req, res) => {",
      '  res.json({ count: 1 });',
      '});',
      'module.exports = app;',
    ].join('\n'),
    'utf8',
  );
  return repoDir;
}

describe('Express API', () => {
  it('runs full lifecycle: start -> confirm ownership -> drafts -> approve/reject -> audit log', async () => {
    const targetsDir = makeTempDir('authz-api-targets-');
    const repoDir = makeSampleRepo(targetsDir);
    const storageDir = makeTempDir('authz-api-store-');
    const storageFile = path.join(storageDir, 'state.json');
    const draftsDir = makeTempDir('authz-api-drafts-');

    const fakeFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as {
        messages: Array<{ role: string; content: string }>;
      };
      const sys = body.messages[0].content;

      if (sys.includes('inferring intended authorization')) {
        return okResponse({
          rules: [
            {
              resource: 'invoices',
              routes: ['GET /invoices/:id'],
              ownerField: 'ownerId',
              policy: 'owner_only',
              evidence: [{ sourceId: 'src_2', lines: [4, 5] }],
              question: 'Owner only?',
            },
            {
              resource: 'admin',
              routes: ['GET /admin/stats'],
              ownerField: null,
              policy: 'admin_only',
              evidence: [{ sourceId: 'src_3', lines: [7, 8] }],
              question: 'Admin only?',
            },
          ],
        });
      }

      if (sys.includes('analyzing a single Express route')) {
        const user = JSON.parse(body.messages[1].content) as {
          route: { method: string; path: string };
        };
        const routeKey = `${user.route.method} ${user.route.path}`;
        if (routeKey === 'GET /invoices/:id') {
          return okResponse({
            verdict: 'violation',
            route: routeKey,
            reason: 'Missing owner check',
            cwe: 'CWE-639',
            severity: 'high',
            confidence: 'high',
            explanation: 'No owner check on invoice.',
            evidence: {
              file: 'server.js',
              startLine: 4,
              endLine: 6,
              snippet: [
                "app.get('/invoices/:id', auth, (req, res) => {",
                '  res.json({ id: req.params.id });',
                '});',
              ].join('\n'),
            },
          });
        }
        return okResponse({
          verdict: 'violation',
          route: routeKey,
          reason: 'Missing admin check',
          cwe: 'CWE-862',
          severity: 'high',
          confidence: 'high',
          explanation: 'No admin role check.',
          evidence: {
            file: 'server.js',
            startLine: 7,
            endLine: 9,
            snippet: [
              "app.get('/admin/stats', auth, (req, res) => {",
              '  res.json({ count: 1 });',
              '});',
            ].join('\n'),
          },
        });
      }

      // Drafts step
      return okResponse({
        testCode: 'test("secure", () => {});',
        assumptions: ['App exported from server.js'],
        explanation: 'Missing authorization check.',
        suggestedFix: 'Enforce confirmed rule.',
      });
    };

    const { app, orchestrator } = createApp({
      llmConfig: FAKE_CONFIG,
      llmOptions: { fetchFn: fakeFetch },
      storageFile,
      draftsBaseDir: draftsDir,
      targetsDir,
    });

    const startRes = await request(app).post('/api/runs').send({ repoPath: repoDir });
    expect(startRes.status).toBe(201);
    const runId = startRes.body.runId as string;

    await orchestrator.waitForRun(runId);

    const events1 = await request(app).get(`/api/runs/${runId}/events`);
    expect(events1.status).toBe(200);
    expect(events1.body.status).toBe('awaiting_ownership_confirmation');
    expect(events1.body.proposedRules).toHaveLength(2);

    const confirmRes = await request(app)
      .post(`/api/runs/${runId}/ownership/confirm`)
      .send({ rules: events1.body.proposedRules });
    expect(confirmRes.status).toBe(200);

    await orchestrator.waitForRun(runId);

    const events2 = await request(app).get(`/api/runs/${runId}/events`);
    expect(events2.status).toBe(200);
    expect(events2.body.status).toBe('awaiting_review');
    expect(events2.body.findings).toHaveLength(2);

    // Pending comments must NEVER be approved automatically
    const [f1, f2] = events2.body.findings as Array<{
      id: string;
      comment: { status: string };
    }>;
    expect(f1.comment.status).toBe('pending');
    expect(f2.comment.status).toBe('pending');

    const approveRes = await request(app)
      .post(`/api/findings/${f1.id}/approve`)
      .send({ reviewerNote: 'Confirmed IDOR' });
    expect(approveRes.status).toBe(200);
    expect(approveRes.body.finding.comment.status).toBe('approved');

    const rejectRes = await request(app)
      .post(`/api/findings/${f2.id}/reject`)
      .send({ reviewerNote: 'False alarm' });
    expect(rejectRes.status).toBe(200);
    expect(rejectRes.body.finding.comment.status).toBe('rejected');

    // Audit log records plan steps, tool calls, approval, and rejection, and is persisted to JSON
    const auditRes = await request(app).get('/api/audit');
    expect(auditRes.status).toBe(200);
    const types = (auditRes.body.entries as Array<{ type: string }>).map((e) => e.type);
    expect(types).toContain('plan_step');
    expect(types).toContain('tool_call');
    expect(types).toContain('approval');
    expect(types).toContain('rejection');
    expect(fs.existsSync(storageFile)).toBe(true);
  });

  it('validates inputs with Zod and supports stopping a run', async () => {
    const targetsDir = makeTempDir('authz-api-stop-targets-');
    const repoDir = makeSampleRepo(targetsDir);
    const { app, orchestrator } = createApp({
      llmConfig: FAKE_CONFIG,
      llmOptions: {
        fetchFn: async () =>
          okResponse({
            rules: [
              {
                resource: 'invoices',
                routes: ['GET /invoices/:id'],
                ownerField: 'ownerId',
                policy: 'owner_only',
                evidence: [{ sourceId: 'src_2', lines: [4] }],
                question: 'Owner only?',
              },
            ],
          }),
      },
      draftsBaseDir: makeTempDir('authz-api-stop-drafts-'),
      targetsDir,
    });

    const badRun = await request(app).post('/api/runs').send({});
    expect(badRun.status).toBe(400);

    const badPath = await request(app)
      .post('/api/runs')
      .send({ repoPath: '/nonexistent/path/xyz' });
    expect(badPath.status).toBe(400);

    const startRes = await request(app).post('/api/runs').send({ repoPath: repoDir });
    const runId = startRes.body.runId as string;
    await orchestrator.waitForRun(runId);

    const stopRes = await request(app).post(`/api/runs/${runId}/stop`).send({});
    expect(stopRes.status).toBe(200);
    expect(stopRes.body.status).toBe('stopped');

    // Confirming ownership on a stopped run is rejected
    const confirmStopped = await request(app)
      .post(`/api/runs/${runId}/ownership/confirm`)
      .send({ rules: [] });
    expect(confirmStopped.status).toBe(409);

    const auditRes = await request(app).get('/api/audit');
    expect(
      (auditRes.body.entries as Array<{ type: string }>).some((e) => e.type === 'stop'),
    ).toBe(true);
  });

  it('rejects path traversal, outside paths, symlink escapes, and enforces rate limiting on POST /api/runs', async () => {
    const targetsDir = makeTempDir('authz-api-allowroot-');
    const outsideDir = makeTempDir('authz-api-outside-');
    fs.mkdirSync(path.join(outsideDir, 'secret-repo'), { recursive: true });
    fs.symlinkSync(
      path.join(outsideDir, 'secret-repo'),
      path.join(targetsDir, 'symlink-escape'),
    );
    const validRepo = makeSampleRepo(targetsDir);

    const { app } = createApp({
      llmConfig: FAKE_CONFIG,
      llmOptions: { fetchFn: async () => okResponse({ rules: [] }) },
      targetsDir,
      runsRateLimitMax: 4,
    });

    const traversalRes = await request(app)
      .post('/api/runs')
      .send({ repoPath: `../${path.basename(outsideDir)}/secret-repo` });
    expect(traversalRes.status).toBe(400);

    const outsideRes = await request(app)
      .post('/api/runs')
      .send({ repoPath: path.join(outsideDir, 'secret-repo') });
    expect(outsideRes.status).toBe(400);

    const symlinkRes = await request(app)
      .post('/api/runs')
      .send({ repoPath: path.join(targetsDir, 'symlink-escape') });
    expect(symlinkRes.status).toBe(400);

    // 4th valid request succeeds, 5th hits rate limit (429)
    const okRes = await request(app)
      .post('/api/runs')
      .send({ repoPath: validRepo });
    expect(okRes.status).toBe(201);

    const limitedRes = await request(app)
      .post('/api/runs')
      .send({ repoPath: validRepo });
    expect(limitedRes.status).toBe(429);
  });

  it('restricts CORS to FRONTEND_ORIGIN', async () => {
    const { app } = createApp({
      llmConfig: FAKE_CONFIG,
      frontendOrigin: 'https://app.example.com',
    });

    const allowedRes = await request(app)
      .get('/api/audit')
      .set('Origin', 'https://app.example.com');
    expect(allowedRes.headers['access-control-allow-origin']).toBe(
      'https://app.example.com',
    );

    const blockedRes = await request(app)
      .get('/api/audit')
      .set('Origin', 'https://evil.example.com');
    expect(blockedRes.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('fetches GitHub tarball safely, logs tool_call without token, and starts run via projectId', async () => {
    const targetsDir = makeTempDir('authz-gh-targets-');
    const ghToken = 'github_pat_super_secret_token';
    let capturedAuth = '';

    const archive = makeTarGz([
      {
        name: 'acme-demo-abc123/src/server.js',
        content:
          "const express = require('express');\nconst app = express();\napp.get('/ok', (req, res) => res.end());\n",
      },
      { name: 'acme-demo-abc123/README.md', content: '# Demo' },
      { name: 'acme-demo-abc123/logo.png', content: 'binary-ignored' },
      { name: 'acme-demo-abc123/link.js', typeflag: '2', content: '' },
    ]);

    const { app, orchestrator } = createApp({
      llmConfig: FAKE_CONFIG,
      llmOptions: { fetchFn: async () => okResponse({ rules: [] }) },
      targetsDir,
      githubToken: ghToken,
      githubFetchFn: async (_url, init) => {
        capturedAuth = (init?.headers as Record<string, string>)?.Authorization ?? '';
        return new Response(new Uint8Array(archive), { status: 200 });
      },
    });

    const projRes = await request(app)
      .post('/api/projects')
      .send({ owner: 'acme', repo: 'demo', ref: 'main' });
    expect(projRes.status).toBe(201);
    expect(capturedAuth).toBe(`Bearer ${ghToken}`);
    expect(projRes.body.fileCount).toBe(2); // only server.js and README.md
    expect(JSON.stringify(projRes.body)).not.toContain(ghToken);

    const projectId = projRes.body.projectId as string;
    const extractedDir = path.join(targetsDir, projectId);
    expect(fs.existsSync(path.join(extractedDir, 'src/server.js'))).toBe(true);
    expect(fs.existsSync(path.join(extractedDir, 'logo.png'))).toBe(false);
    expect(fs.existsSync(path.join(extractedDir, 'link.js'))).toBe(false);

    const runRes = await request(app).post('/api/runs').send({ projectId });
    expect(runRes.status).toBe(201);
    await orchestrator.waitForRun(runRes.body.runId);

    const auditRes = await request(app).get('/api/audit');
    expect(JSON.stringify(auditRes.body)).not.toContain(ghToken);
    expect(
      (auditRes.body.entries as Array<{ type: string; message: string }>).some(
        (e) => e.type === 'tool_call' && e.message === 'fetchGithubRepo',
      ),
    ).toBe(true);
  });

  it('rejects malicious GitHub archives with ../ path traversal, invalid owner/repo, and oversized downloads', async () => {
    const targetsDir = makeTempDir('authz-gh-mal-');
    const maliciousArchive = makeTarGz([
      { name: 'acme-demo-abc123/../../escape.js', content: 'evil()' },
    ]);

    const { app } = createApp({
      llmConfig: FAKE_CONFIG,
      targetsDir,
      maxDownloadBytes: 2000,
      githubFetchFn: async () =>
        new Response(new Uint8Array(maliciousArchive), { status: 200 }),
    });

    const badOwner = await request(app)
      .post('/api/projects')
      .send({ owner: '../bad', repo: 'demo' });
    expect(badOwner.status).toBe(400);

    const malRes = await request(app)
      .post('/api/projects')
      .send({ owner: 'acme', repo: 'demo' });
    expect(malRes.status).toBe(400);
    expect(malRes.body.error).toMatch(/Path traversal/);
    expect(fs.readdirSync(targetsDir)).toEqual([]);

    const bigArchive = makeTarGz([
      { name: 'acme-demo-abc123/big.js', content: 'a'.repeat(5000) },
    ]);
    const { app: appSmallLimit } = createApp({
      llmConfig: FAKE_CONFIG,
      targetsDir,
      maxDownloadBytes: 50,
      githubFetchFn: async () =>
        new Response(new Uint8Array(bigArchive), { status: 200 }),
    });

    const bigRes = await request(appSmallLimit)
      .post('/api/projects')
      .send({ owner: 'acme', repo: 'demo' });
    expect(bigRes.status).toBe(400);
    expect(bigRes.body.error).toMatch(/max download size/);
  });

  it('marks run failed with clear error in trace and audit log when LLM never resolves, and logs promptChars', async () => {
    const targetsDir = makeTempDir('authz-api-timeout-targets-');
    const repoDir = makeSampleRepo(targetsDir);

    const neverResolvingFetch: typeof fetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('The operation was aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });

    const { app, orchestrator } = createApp({
      llmConfig: FAKE_CONFIG,
      llmOptions: {
        fetchFn: neverResolvingFetch,
        timeoutMs: 10,
        maxRetries: 2,
        baseDelayMs: 1,
      },
      targetsDir,
    });

    const startRes = await request(app).post('/api/runs').send({ repoPath: repoDir });
    expect(startRes.status).toBe(201);
    const runId = startRes.body.runId as string;

    await orchestrator.waitForRun(runId);

    const eventsRes = await request(app).get(`/api/runs/${runId}/events`);
    expect(eventsRes.status).toBe(200);
    expect(eventsRes.body.status).toBe('failed');
    expect(eventsRes.body.error).toMatch(/timed out after 10ms/);

    const events = eventsRes.body.events as Array<{
      type: string;
      message: string;
      data?: Record<string, unknown>;
    }>;
    expect(events.some((e) => e.type === 'error' && e.message.includes('timed out'))).toBe(true);
    expect(
      events.some(
        (e) =>
          e.type === 'tool_call' &&
          e.message === 'llmPrompt' &&
          typeof e.data?.promptChars === 'number' &&
          e.data.promptChars > 0,
      ),
    ).toBe(true);

    const auditRes = await request(app).get('/api/audit');
    const auditEntries = auditRes.body.entries as Array<{ type: string; message: string }>;
    expect(auditEntries.some((e) => e.type === 'error' && e.message.includes('timed out'))).toBe(
      true,
    );
  });

  it('rejects duplicate approval with 409, keeps finding approved, and records one approval audit event', async () => {
    const storageDir = makeTempDir('authz-dup-approve-store-');
    const storageFile = path.join(storageDir, 'state.json');

    const { app, store } = createApp({
      llmConfig: FAKE_CONFIG,
      storageFile,
    });

    const created = store.createFinding(
      'run_dup_test',
      {
        verdict: 'violation',
        route: 'GET /invoices/:id',
        reason: 'Missing owner check',
        cwe: 'CWE-639',
        severity: 'high',
        confidence: 'high',
        explanation: 'No owner check on invoice.',
        evidence: {
          file: 'server.js',
          startLine: 4,
          endLine: 6,
          snippet: 'res.json({ id: req.params.id });',
        },
        routeLocation: { file: 'server.js', line: 4 },
        verificationStatus: 'verified',
      },
      {
        route: 'GET /invoices/:id',
        cwe: 'CWE-639',
        testFile: '01-get-invoices-id.test.js',
        assumptions: ['App exported from server.js'],
        parseStatus: 'ok',
        comment: {
          status: 'pending',
          route: 'GET /invoices/:id',
          cwe: 'CWE-639',
          file: 'server.js',
          startLine: 4,
          endLine: 6,
          explanation: 'No owner check on invoice.',
          suggestedFix: 'Check ownerId === req.user.id.',
          body: 'CWE-639 on GET /invoices/:id',
        },
      },
    );

    const firstApprove = await request(app)
      .post(`/api/findings/${created.id}/approve`)
      .send({ reviewerNote: 'Confirmed' });
    expect(firstApprove.status).toBe(200);
    expect(firstApprove.body.finding.comment.status).toBe('approved');

    const secondApprove = await request(app)
      .post(`/api/findings/${created.id}/approve`)
      .send({ reviewerNote: 'Duplicate' });
    expect(secondApprove.status).toBe(409);

    expect(store.getFinding(created.id)?.comment?.status).toBe('approved');

    const auditRes = await request(app).get('/api/audit');
    expect(auditRes.status).toBe(200);
    const approvalEvents = (
      auditRes.body.entries as Array<{
        type: string;
        data?: { findingId?: string };
      }>
    ).filter((e) => e.type === 'approval' && e.data?.findingId === created.id);
    expect(approvalEvents).toHaveLength(1);
  });

  it('persists analysis findings and ends awaiting_review with partial drafts when one draft fails with 503', async () => {
    const targetsDir = makeTempDir('authz-partial-draft-targets-');
    const repoDir = makeSampleRepo(targetsDir);
    const draftsDir = makeTempDir('authz-partial-draft-out-');

    let draftCall = 0;
    const fakeFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as {
        messages: Array<{ role: string; content: string }>;
      };
      const sys = body.messages[0].content;

      if (sys.includes('inferring intended authorization')) {
        return okResponse({
          rules: [
            {
              resource: 'invoices',
              routes: ['GET /invoices/:id'],
              ownerField: 'ownerId',
              policy: 'owner_only',
              evidence: [{ sourceId: 'src_2', lines: [4, 5] }],
              question: 'Owner only?',
            },
            {
              resource: 'admin',
              routes: ['GET /admin/stats'],
              ownerField: null,
              policy: 'admin_only',
              evidence: [{ sourceId: 'src_3', lines: [7, 8] }],
              question: 'Admin only?',
            },
          ],
        });
      }

      if (sys.includes('analyzing a single Express route')) {
        const user = JSON.parse(body.messages[1].content) as {
          route: { method: string; path: string };
        };
        const routeKey = `${user.route.method} ${user.route.path}`;
        const isInvoice = routeKey === 'GET /invoices/:id';
        return okResponse({
          verdict: 'violation',
          route: routeKey,
          reason: isInvoice ? 'Missing owner check' : 'Missing admin check',
          cwe: isInvoice ? 'CWE-639' : 'CWE-862',
          severity: 'high',
          confidence: 'high',
          explanation: 'Missing check.',
          evidence: {
            file: 'server.js',
            startLine: isInvoice ? 4 : 7,
            endLine: isInvoice ? 6 : 9,
            snippet: isInvoice
              ? "app.get('/invoices/:id', auth, (req, res) => {\n  res.json({ id: req.params.id });\n});"
              : "app.get('/admin/stats', auth, (req, res) => {\n  res.json({ count: 1 });\n});",
          },
        });
      }

      draftCall++;
      if (draftCall === 1) {
        return okResponse({
          testCode: 'test("invoice", () => {});',
          assumptions: ['App exported'],
          explanation: 'No owner check.',
          suggestedFix: 'Check ownerId.',
        });
      }
      return new Response('Service Unavailable', { status: 503 });
    };

    const { app, orchestrator } = createApp({
      llmConfig: FAKE_CONFIG,
      llmOptions: { fetchFn: fakeFetch, maxRetries: 0, baseDelayMs: 1 },
      targetsDir,
      draftsBaseDir: draftsDir,
    });

    const startRes = await request(app).post('/api/runs').send({ repoPath: repoDir });
    const runId = startRes.body.runId as string;
    await orchestrator.waitForRun(runId);

    const ev1 = await request(app).get(`/api/runs/${runId}/events`);
    await request(app)
      .post(`/api/runs/${runId}/ownership/confirm`)
      .send({ rules: ev1.body.proposedRules });
    await orchestrator.waitForRun(runId);

    const ev2 = await request(app).get(`/api/runs/${runId}/events`);
    expect(ev2.status).toBe(200);
    expect(ev2.body.status).toBe('awaiting_review');
    expect(ev2.body.analysisFindings).toHaveLength(2);
    expect(ev2.body.findings).toHaveLength(2);
    expect(ev2.body.findings[0].comment.status).toBe('pending');
    expect(ev2.body.findings[1].comment).toBeNull();
    expect(ev2.body.skippedDrafts).toHaveLength(1);
    expect(ev2.body.skippedDrafts[0].route).toBe('GET /admin/stats');
  });
});
