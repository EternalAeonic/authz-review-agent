import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { VerifiedFinding } from '../src/analysis/index.js';
import type { LlmConfig } from '../src/ownership/index.js';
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
      generateDrafts([VERIFIED_FINDING], repoDir, nestedOutDir, FAKE_CONFIG, {
        fetchFn: fakeFetch,
      }),
    ).rejects.toThrow(/Refusing to write drafts inside target repository/);
    expect(fs.existsSync(nestedOutDir)).toBe(false);
  });
});
