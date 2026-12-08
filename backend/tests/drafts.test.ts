import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { VerifiedFinding } from '../src/analysis/index.js';
import type { LlmConfig, OwnershipRule } from '../src/ownership/index.js';
import { generateDrafts } from '../src/drafts/index.js';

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

const VERIFIED_FINDING: VerifiedFinding = {
  verdict: 'violation',
  route: 'GET /invoices/:id',
  reason: 'Missing owner check',
  cwe: 'CWE-639',
  severity: 'high',
  confidence: 'high',
  explanation: 'Fetches invoice by id without checking ownerId.',
  evidence: {
    file: 'src/routes/invoices.js',
    startLine: 11,
    endLine: 15,
    snippet: 'router.get("/:id", ...)',
  },
  routeLocation: { file: 'src/routes/invoices.js', line: 11 },
  verificationStatus: 'verified',
};

const UNVERIFIED_FINDING: VerifiedFinding = {
  verdict: 'violation',
  route: 'GET /admin/invoices',
  reason: 'Missing admin check',
  cwe: 'CWE-862',
  severity: 'high',
  confidence: 'high',
  explanation: 'Missing requireAdmin.',
  evidence: {
    file: 'src/routes/admin.js',
    startLine: 11,
    endLine: 13,
    snippet: 'fabricated snippet',
  },
  routeLocation: { file: 'src/routes/admin.js', line: 11 },
  verificationStatus: 'unverified',
  verificationReason: 'Snippet does not match',
};

const SAMPLE_RULES: OwnershipRule[] = [
  {
    resource: 'invoices',
    routes: ['GET /invoices/:id'],
    ownerField: 'ownerId',
    policy: 'owner_only',
    evidence: [{ sourceId: 'src_1', lines: [11] }],
    question: 'Owner only?',
  },
];

describe('drafts step', () => {
  it('drafts only verified findings, skips unverified ones, and builds comment metadata in code', async () => {
    const repoDir = makeTempDir('authz-draft-repo-');
    const outDir = makeTempDir('authz-draft-out-');

    let llmCalls = 0;
    const fakeFetch: typeof fetch = async () => {
      llmCalls++;
      return okResponse({
        testCode: [
          "const request = require('supertest');",
          "const app = require('../src/server');",
          "test('denies access to another user invoice', async () => {",
          "  const res = await request(app).get('/invoices/102').set('x-user-id', '1');",
          '  expect([403, 404]).toContain(res.status);',
          '});',
        ].join('\n'),
        assumptions: [
          'App is exported from src/server.js',
          'Authentication uses x-user-id header',
          'Seed data has user 1 and invoice 102 owned by user 2',
        ],
        explanation: 'User 1 can read invoice 102 without an ownership check.',
        suggestedFix: 'Verify invoice.ownerId === req.user.id before returning 200.',
      });
    };

    const result = await generateDrafts(
      [VERIFIED_FINDING, UNVERIFIED_FINDING],
      SAMPLE_RULES,
      repoDir,
      outDir,
      FAKE_CONFIG,
      { fetchFn: fakeFetch },
    );

    expect(llmCalls).toBe(1);
    expect(result.skipped).toEqual([
      {
        route: 'GET /admin/invoices',
        cwe: 'CWE-862',
        reason: 'Snippet does not match',
      },
    ]);

    expect(result.drafts).toHaveLength(1);
    const draft = result.drafts[0];
    expect(draft.parseStatus).toBe('ok');
    expect(draft.comment).toMatchObject({
      status: 'pending',
      route: 'GET /invoices/:id',
      cwe: 'CWE-639',
      file: 'src/routes/invoices.js',
      startLine: 11,
      endLine: 15,
      explanation: 'User 1 can read invoice 102 without an ownership check.',
      suggestedFix: 'Verify invoice.ownerId === req.user.id before returning 200.',
    });

    const writtenTest = fs.readFileSync(path.join(outDir, draft.testFile), 'utf8');
    expect(writtenTest.startsWith('// UNVERIFIED: not run')).toBe(true);
    expect(writtenTest).toContain('// Assumptions:');
    expect(writtenTest).toContain('App is exported from src/server.js');
    expect(fs.existsSync(path.join(outDir, 'drafts.json'))).toBe(true);
  });

  it('marks Babel parse failures without executing generated code', async () => {
    const repoDir = makeTempDir('authz-draft-repo-');
    const outDir = makeTempDir('authz-draft-out-');

    const fakeFetch: typeof fetch = async () =>
      okResponse({
        testCode: 'const broken = ;',
        assumptions: ['App exported from app.js'],
        explanation: 'Missing owner check.',
        suggestedFix: 'Add owner check.',
      });

    const result = await generateDrafts(
      [VERIFIED_FINDING],
      SAMPLE_RULES,
      repoDir,
      outDir,
      FAKE_CONFIG,
      { fetchFn: fakeFetch },
    );

    expect(result.drafts[0].parseStatus).toBe('parse_error');
    expect(result.drafts[0].parseError).toBeTruthy();
  });

  it('refuses to write inside the target repository', async () => {
    const repoDir = makeTempDir('authz-draft-repo-');
    const nestedOutDir = path.join(repoDir, 'generated-drafts');

    const fakeFetch: typeof fetch = async () =>
      okResponse({
        testCode: 'test("x", () => {});',
        assumptions: ['none'],
        explanation: 'exp',
        suggestedFix: 'fix',
      });

    await expect(
      generateDrafts(
        [VERIFIED_FINDING],
        SAMPLE_RULES,
        repoDir,
        nestedOutDir,
        FAKE_CONFIG,
        { fetchFn: fakeFetch },
      ),
    ).rejects.toThrow(/Refusing to write drafts inside target repository/);
    expect(fs.existsSync(nestedOutDir)).toBe(false);
  });

  it('gathers app exports, route middleware, other auth middleware, full route list, and comment-blanked seed data', async () => {
    const repoDir = makeTempDir('authz-draft-grounding-');
    const outDir = makeTempDir('authz-draft-grounding-out-');

    fs.mkdirSync(path.join(repoDir, 'src/middleware'), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, 'src/data.js'),
      [
        '// secret seed comment',
        'const users = [{ id: 1, role: "user" }, { id: 2, role: "admin" }];',
        'module.exports = { users };',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(repoDir, 'src/middleware/auth.js'),
      [
        'function authenticate(req, res, next) {',
        '  // reads x-user-id header',
        '  req.user = { id: Number(req.header("x-user-id")) };',
        '  next();',
        '}',
        'function requireAdmin(req, res, next) {',
        '  if (req.user.role !== "admin") return res.status(403).end();',
        '  next();',
        '}',
        'module.exports = { authenticate, requireAdmin };',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(repoDir, 'src/server.js'),
      [
        "const express = require('express');",
        "const { authenticate, requireAdmin } = require('./middleware/auth');",
        'const app = express();',
        "app.get('/invoices/:id', authenticate, (req, res) => res.json({ id: req.params.id }));",
        "app.get('/admin/users', authenticate, requireAdmin, (req, res) => res.json([]));",
      ].join('\n'),
      'utf8',
    );

    const finding: VerifiedFinding = {
      verdict: 'violation',
      route: 'GET /invoices/:id',
      reason: 'Missing owner check',
      cwe: 'CWE-639',
      severity: 'high',
      confidence: 'high',
      explanation: 'No owner check.',
      evidence: {
        file: 'src/server.js',
        startLine: 4,
        endLine: 4,
        snippet: "app.get('/invoices/:id', authenticate, (req, res) => res.json({ id: req.params.id }));",
      },
      routeLocation: { file: 'src/server.js', line: 4 },
      verificationStatus: 'verified',
    };

    let capturedSystem = '';
    let capturedUser = null as {
      delimiter: string;
      grounding: {
        appExports: Array<{ file: string; appVar: string; exportType: string }>;
        routeMiddleware: Array<{ name: string; file: string; wrappedSource: string }>;
        otherAuthMiddleware: Array<{ name: string; file: string; wrappedSource: string }>;
        allRoutes: string[];
        seedDataFiles: Array<{ file: string; wrappedSource: string }>;
      };
    } | null;

    const fakeFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as {
        messages: Array<{ role: string; content: string }>;
      };
      capturedSystem = body.messages[0].content;
      capturedUser = JSON.parse(body.messages[1].content);
      return okResponse({
        testCode: '// TODO: app is not exported in src/server.js\ntest("placeholder", () => {});',
        assumptions: ['app in src/server.js is not exported'],
        explanation: 'Missing owner check.',
        suggestedFix: 'Check ownerId.',
      });
    };

    await generateDrafts([finding], SAMPLE_RULES, repoDir, outDir, FAKE_CONFIG, {
      fetchFn: fakeFetch,
    });

    expect(capturedSystem).toContain('UNTRUSTED DATA');
    expect(capturedSystem).toContain('NEVER invent');
    expect(capturedSystem).toContain('TODO');

    expect(capturedUser?.grounding.appExports).toEqual([
      { file: 'src/server.js', appVar: 'app', exportType: 'not exported' },
    ]);
    expect(capturedUser?.grounding.allRoutes).toEqual([
      'GET /invoices/:id',
      'GET /admin/users',
    ]);
    expect(capturedUser?.grounding.routeMiddleware).toHaveLength(1);
    expect(capturedUser?.grounding.routeMiddleware[0].name).toBe('authenticate');
    expect(capturedUser?.grounding.routeMiddleware[0].wrappedSource).not.toContain(
      'reads x-user-id header',
    );
    expect(capturedUser?.grounding.otherAuthMiddleware.map((m) => m.name)).toEqual([
      'requireAdmin',
    ]);
    expect(capturedUser?.grounding.seedDataFiles).toHaveLength(1);
    expect(capturedUser?.grounding.seedDataFiles[0].file).toBe('src/data.js');
    expect(capturedUser?.grounding.seedDataFiles[0].wrappedSource).not.toContain(
      'secret seed comment',
    );
  });

  it('sends the matching confirmed rule to the model and skips findings with no matching rule', async () => {
    const repoDir = makeTempDir('authz-draft-rule-repo-');
    const outDir = makeTempDir('authz-draft-rule-out-');

    const findingWithNoRule: VerifiedFinding = {
      ...VERIFIED_FINDING,
      route: 'DELETE /invoices/:id',
    };

    let capturedSystem = '';
    let capturedRule = null as OwnershipRule | null;
    let calls = 0;

    const fakeFetch: typeof fetch = async (_url, init) => {
      calls++;
      const body = JSON.parse(String(init?.body)) as {
        messages: Array<{ role: string; content: string }>;
      };
      capturedSystem = body.messages[0].content;
      const user = JSON.parse(body.messages[1].content) as {
        confirmedRule: OwnershipRule;
      };
      capturedRule = user.confirmedRule;
      return okResponse({
        testCode: 'test("enforces owner_only", () => {});',
        assumptions: ['Uses ownerId check'],
        explanation: 'Missing ownerId check.',
        suggestedFix: 'Enforce owner_only using ownerId.',
      });
    };

    const result = await generateDrafts(
      [VERIFIED_FINDING, findingWithNoRule],
      SAMPLE_RULES,
      repoDir,
      outDir,
      FAKE_CONFIG,
      { fetchFn: fakeFetch },
    );

    expect(calls).toBe(1);
    expect(capturedSystem).toContain('confirmedRule');
    expect(capturedRule).toEqual(SAMPLE_RULES[0]);
    expect(result.drafts).toHaveLength(1);
    expect(result.skipped).toEqual([
      {
        route: 'DELETE /invoices/:id',
        cwe: 'CWE-639',
        reason: 'No confirmed rule for route',
      },
    ]);
  });

  it('retries once on JSON parse error and skips finding on repeated parse error or 503 while continuing', async () => {
    const repoDir = makeTempDir('authz-draft-resilience-repo-');
    const outDir = makeTempDir('authz-draft-resilience-out-');

    const finding2: VerifiedFinding = {
      ...VERIFIED_FINDING,
      route: 'POST /invoices',
      cwe: 'CWE-862',
    };
    const finding3: VerifiedFinding = {
      ...VERIFIED_FINDING,
      route: 'DELETE /invoices/:id',
    };

    const rules: OwnershipRule[] = [
      {
        ...SAMPLE_RULES[0],
        routes: ['GET /invoices/:id', 'POST /invoices', 'DELETE /invoices/:id'],
      },
    ];

    let callNum = 0;
    const fakeFetch: typeof fetch = async () => {
      callNum++;
      // Finding 1: malformed JSON once, then valid JSON on retry
      if (callNum === 1) {
        return new Response(
          JSON.stringify({ choices: [{ message: { content: '{bad json' } }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (callNum === 2) {
        return okResponse({
          testCode: 'test("finding 1 ok", () => {});',
          assumptions: ['App exported'],
          explanation: 'Missing owner check.',
          suggestedFix: 'Check ownerId.',
        });
      }
      // Finding 2: HTTP 503
      if (callNum === 3) {
        return new Response('Service Unavailable', { status: 503 });
      }
      // Finding 3: succeeds
      return okResponse({
        testCode: 'test("finding 3 ok", () => {});',
        assumptions: ['App exported'],
        explanation: 'Missing owner check.',
        suggestedFix: 'Check ownerId.',
      });
    };

    const result = await generateDrafts(
      [VERIFIED_FINDING, finding2, finding3],
      rules,
      repoDir,
      outDir,
      FAKE_CONFIG,
      { fetchFn: fakeFetch, maxRetries: 0, baseDelayMs: 1 },
    );

    expect(result.drafts).toHaveLength(2);
    expect(result.drafts.map((d) => d.route)).toEqual([
      'GET /invoices/:id',
      'DELETE /invoices/:id',
    ]);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0].route).toBe('POST /invoices');
    expect(result.skipped[0].reason).toMatch(/503/);
  });
});
