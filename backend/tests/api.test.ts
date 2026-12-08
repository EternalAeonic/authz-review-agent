import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
});
