import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { listRoutes } from '../src/analyzer/index.js';
import { buildContext } from '../src/context/index.js';
import type { LlmConfig, OwnershipRule } from '../src/ownership/index.js';
import { analyzeAuthorization, verifyEvidence } from '../src/analysis/index.js';

const tempDirs: string[] = [];

function makeTempRepo(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'authz-analysis-test-'));
  tempDirs.push(dir);
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(dir, relPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, content, 'utf8');
  }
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

describe('analysis step', () => {
  it('verifies matching evidence, marks mismatched evidence unverified, and reports not checked routes', async () => {
    const repoDir = makeTempRepo({
      'app.js': [
        "const express = require('express');",
        'const app = express();',
        'function auth(req, res, next) { next(); }',
        "app.get('/items/:id', auth, (req, res) => {",
        '  const item = db.get(req.params.id);',
        '  res.json(item);',
        '});',
        "app.get('/admin/stats', auth, (req, res) => {",
        '  res.json({ users: 10 });',
        '});',
        "app.get('/unruled', (req, res) => res.end());",
        "app.get('/unresolved', missingMw, (req, res) => res.end());",
      ].join('\n'),
    });

    const rules: OwnershipRule[] = [
      {
        resource: 'items',
        routes: ['GET /items/:id'],
        ownerField: 'ownerId',
        policy: 'owner_only',
        evidence: [{ sourceId: 'src_1', lines: [4, 5] }],
        question: 'Owner only?',
      },
      {
        resource: 'admin',
        routes: ['GET /admin/stats'],
        ownerField: null,
        policy: 'admin_only',
        evidence: [{ sourceId: 'src_1', lines: [8] }],
        question: 'Admin only?',
      },
      {
        resource: 'unresolved',
        routes: ['GET /unresolved'],
        ownerField: null,
        policy: 'any_logged_in',
        evidence: [{ sourceId: 'src_1', lines: [12] }],
        question: 'Logged in?',
      },
    ];

    const analyzed = listRoutes(repoDir);
    const context = buildContext(analyzed, repoDir);

    const fakeFetch: typeof fetch = async () =>
      okResponse({
        findings: [
          {
            route: 'GET /items/:id',
            cwe: 'CWE-639',
            severity: 'high',
            confidence: 'high',
            explanation: 'Fetches item by id without checking ownerId.',
            evidence: {
              file: 'app.js',
              startLine: 5,
              endLine: 6,
              snippet: '  const item = db.get(req.params.id);\n  res.json(item);',
            },
          },
          {
            route: 'GET /admin/stats',
            cwe: 'CWE-862',
            severity: 'high',
            confidence: 'high',
            explanation: 'Missing admin role check.',
            evidence: {
              file: 'app.js',
              startLine: 8,
              endLine: 9,
              snippet: '  // fabricated code that does not match',
            },
          },
        ],
      });

    const result = await analyzeAuthorization(context, rules, repoDir, FAKE_CONFIG, {
      fetchFn: fakeFetch,
    });

    expect(result.notChecked).toEqual([
      { route: 'GET /unruled', reason: 'No confirmed rule for route' },
      { route: 'GET /unresolved', reason: 'Route has unresolved handler or middleware' },
    ]);

    expect(result.findings).toHaveLength(2);
    expect(result.findings[0]).toMatchObject({
      route: 'GET /items/:id',
      cwe: 'CWE-639',
      verificationStatus: 'verified',
    });
    expect(result.findings[1]).toMatchObject({
      route: 'GET /admin/stats',
      cwe: 'CWE-862',
      verificationStatus: 'unverified',
    });
    expect(result.findings[1].verificationReason).toMatch(/does not match/);
  });

  it('rejects CWEs outside CWE-639 and CWE-862 via Zod', async () => {
    const repoDir = makeTempRepo({
      'app.js': [
        "const express = require('express');",
        'const app = express();',
        "app.put('/users/:id', (req, res) => res.end());",
      ].join('\n'),
    });

    const rules: OwnershipRule[] = [
      {
        resource: 'users',
        routes: ['PUT /users/:id'],
        ownerField: 'id',
        policy: 'owner_only',
        evidence: [{ sourceId: 'src_1', lines: [3] }],
        question: 'Owner only?',
      },
    ];

    const context = buildContext(listRoutes(repoDir), repoDir);
    const fakeFetch: typeof fetch = async () =>
      okResponse({
        findings: [
          {
            route: 'PUT /users/:id',
            cwe: 'CWE-915',
            severity: 'medium',
            confidence: 'high',
            explanation: 'Mass assignment.',
            evidence: {
              file: 'app.js',
              startLine: 3,
              endLine: 3,
              snippet: "app.put('/users/:id', (req, res) => res.end());",
            },
          },
        ],
      });

    await expect(
      analyzeAuthorization(context, rules, repoDir, FAKE_CONFIG, { fetchFn: fakeFetch }),
    ).rejects.toThrow(/CWE-639|CWE-862/);
  });

  it('skips LLM call when no routes are checkable', async () => {
    const repoDir = makeTempRepo({
      'app.js': [
        "const express = require('express');",
        'const app = express();',
        "app.get('/health', (req, res) => res.end());",
      ].join('\n'),
    });

    const context = buildContext(listRoutes(repoDir), repoDir);
    let called = false;
    const fakeFetch: typeof fetch = async () => {
      called = true;
      return okResponse({ findings: [] });
    };

    const result = await analyzeAuthorization(context, [], repoDir, FAKE_CONFIG, {
      fetchFn: fakeFetch,
    });

    expect(called).toBe(false);
    expect(result.findings).toEqual([]);
    expect(result.notChecked).toEqual([
      { route: 'GET /health', reason: 'No confirmed rule for route' },
    ]);
  });

  it('verifyEvidence rejects symlinks pointing outside the repository', () => {
    const outsideDir = makeTempRepo({ 'secret.js': 'const secret = 1;' });
    const repoDir = makeTempRepo({ 'app.js': 'const a = 1;' });
    fs.symlinkSync(path.join(outsideDir, 'secret.js'), path.join(repoDir, 'leak.js'));

    const outcome = verifyEvidence(
      { file: 'leak.js', startLine: 1, endLine: 1, snippet: 'const secret = 1;' },
      repoDir,
    );

    expect(outcome.status).toBe('unverified');
  });

  it('verifyEvidence verifies comment-blanked snippets with block comments in range', () => {
    const repoDir = makeTempRepo({
      'handler.js': [
        'function getInvoice(req, res) {',
        '  /* multi-line',
        '     block comment */',
        '  const id = req.params.id;',
        '  return res.json({ id });',
        '}',
      ].join('\n'),
    });

    const outcome = verifyEvidence(
      {
        file: 'handler.js',
        startLine: 1,
        endLine: 5,
        snippet: [
          'function getInvoice(req, res) {',
          '',
          '',
          '  const id = req.params.id;',
          '  return res.json({ id });',
        ].join('\n'),
      },
      repoDir,
    );

    expect(outcome).toEqual({ status: 'verified' });
  });

  it('verifyEvidence rejects altered code even after comment blanking', () => {
    const repoDir = makeTempRepo({
      'handler.js': [
        'function getInvoice(req, res) {',
        '  /* comment */',
        '  const id = req.params.id;',
        '  return res.json({ id });',
        '}',
      ].join('\n'),
    });

    const outcome = verifyEvidence(
      {
        file: 'handler.js',
        startLine: 1,
        endLine: 4,
        snippet: [
          'function getInvoice(req, res) {',
          '',
          '  const id = req.user.id;',
          '  return res.json({ id });',
        ].join('\n'),
      },
      repoDir,
    );

    expect(outcome.status).toBe('unverified');
  });
});
