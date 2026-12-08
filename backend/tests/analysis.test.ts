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
  it('makes one sequential call per checkable route with only its rule and sources, returning all verdicts', async () => {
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
        "app.get('/health', (req, res) => {",
        "  res.json({ status: 'ok' });",
        '});',
        "app.get('/maybe', auth, (req, res) => {",
        '  res.json(helper(req));',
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
        resource: 'health',
        routes: ['GET /health'],
        ownerField: null,
        policy: 'public',
        evidence: [{ sourceId: 'src_1', lines: [11] }],
        question: 'Public?',
      },
      {
        resource: 'maybe',
        routes: ['GET /maybe'],
        ownerField: 'ownerId',
        policy: 'owner_only',
        evidence: [{ sourceId: 'src_1', lines: [14] }],
        question: 'Owner only?',
      },
      {
        resource: 'unresolved',
        routes: ['GET /unresolved'],
        ownerField: null,
        policy: 'any_logged_in',
        evidence: [{ sourceId: 'src_1', lines: [18] }],
        question: 'Logged in?',
      },
    ];

    const analyzed = listRoutes(repoDir);
    const context = buildContext(analyzed, repoDir);

    const seenPayloads: Array<{
      temperature: number;
      routePath: string;
      ruleCount: number;
      sourceIds: string[];
    }> = [];

    const fakeFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as {
        temperature: number;
        messages: Array<{ role: string; content: string }>;
      };
      const userPayload = JSON.parse(body.messages[1].content) as {
        route: { method: string; path: string };
        rules: OwnershipRule[];
        sources: Record<string, unknown>;
      };
      const routeKey = `${userPayload.route.method} ${userPayload.route.path}`;
      seenPayloads.push({
        temperature: body.temperature,
        routePath: routeKey,
        ruleCount: userPayload.rules.length,
        sourceIds: Object.keys(userPayload.sources),
      });

      if (routeKey === 'GET /items/:id') {
        return okResponse({
          verdict: 'violation',
          route: routeKey,
          reason: 'Missing owner check',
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
        });
      }

      if (routeKey === 'GET /admin/stats') {
        return okResponse({
          verdict: 'violation',
          route: routeKey,
          reason: 'Missing admin check',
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
        });
      }

      if (routeKey === 'GET /health') {
        return okResponse({
          verdict: 'satisfied',
          route: routeKey,
          reason: 'Route is intentionally public per rule.',
        });
      }

      return okResponse({
        verdict: 'uncertain',
        route: routeKey,
        reason: 'Ownership check may happen inside helper().',
      });
    };

    const result = await analyzeAuthorization(context, rules, repoDir, FAKE_CONFIG, {
      fetchFn: fakeFetch,
    });

    expect(seenPayloads).toHaveLength(4);
    for (const p of seenPayloads) {
      expect(p.temperature).toBe(0);
      expect(p.ruleCount).toBe(1);
    }
    // /health has no auth middleware, only its own inline handler source
    expect(seenPayloads.find((p) => p.routePath === 'GET /health')?.sourceIds).toHaveLength(1);

    expect(result.verdicts).toHaveLength(4);
    expect(result.verdicts.map((v) => v.verdict)).toEqual([
      'violation',
      'violation',
      'satisfied',
      'uncertain',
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

    expect(result.notChecked).toEqual([
      { route: 'GET /unruled', reason: 'No confirmed rule for route' },
      { route: 'GET /unresolved', reason: 'Route has unresolved handler or middleware' },
    ]);
  });

  it('puts a route with invalid or failed LLM output into notChecked and continues other routes', async () => {
    const repoDir = makeTempRepo({
      'app.js': [
        "const express = require('express');",
        'const app = express();',
        "app.put('/users/:id', (req, res) => res.end());",
        "app.get('/health', (req, res) => res.end());",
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
      {
        resource: 'health',
        routes: ['GET /health'],
        ownerField: null,
        policy: 'public',
        evidence: [{ sourceId: 'src_2', lines: [4] }],
        question: 'Public?',
      },
    ];

    const context = buildContext(listRoutes(repoDir), repoDir);
    const fakeFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as {
        messages: Array<{ role: string; content: string }>;
      };
      const payload = JSON.parse(body.messages[1].content) as {
        route: { method: string; path: string };
      };
      if (payload.route.path === '/users/:id') {
        // Invalid CWE outside CWE-639 / CWE-862
        return okResponse({
          verdict: 'violation',
          route: 'PUT /users/:id',
          reason: 'Mass assignment',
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
        });
      }
      return okResponse({
        verdict: 'satisfied',
        route: 'GET /health',
        reason: 'Public route.',
      });
    };

    const result = await analyzeAuthorization(context, rules, repoDir, FAKE_CONFIG, {
      fetchFn: fakeFetch,
      maxRetries: 0,
    });

    expect(result.notChecked).toHaveLength(1);
    expect(result.notChecked[0].route).toBe('PUT /users/:id');
    expect(result.notChecked[0].reason).toMatch(/CWE-639|CWE-862/);

    expect(result.verdicts).toEqual([
      {
        verdict: 'satisfied',
        route: 'GET /health',
        reason: 'Public route.',
      },
    ]);
    expect(result.findings).toEqual([]);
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
      return okResponse({ verdict: 'satisfied', route: 'GET /health', reason: 'ok' });
    };

    const result = await analyzeAuthorization(context, [], repoDir, FAKE_CONFIG, {
      fetchFn: fakeFetch,
    });

    expect(called).toBe(false);
    expect(result.verdicts).toEqual([]);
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

  it('overrides model route with loop route and attaches analyzer routeLocation', async () => {
    const repoDir = makeTempRepo({
      'app.js': [
        "const express = require('express');",
        'const app = express();',
        "app.get('/items/:id', (req, res) => {",
        '  res.json(db.get(req.params.id));',
        '});',
      ].join('\n'),
    });

    const rules: OwnershipRule[] = [
      {
        resource: 'items',
        routes: ['GET /items/:id'],
        ownerField: 'ownerId',
        policy: 'owner_only',
        evidence: [{ sourceId: 'src_1', lines: [3] }],
        question: 'Owner only?',
      },
    ];

    const context = buildContext(listRoutes(repoDir), repoDir);
    const fakeFetch: typeof fetch = async () =>
      okResponse({
        verdict: 'violation',
        route: 'POST /wrong/route-from-model',
        reason: 'Missing owner check',
        cwe: 'CWE-639',
        severity: 'high',
        confidence: 'high',
        explanation: 'No owner check.',
        evidence: {
          file: 'app.js',
          startLine: 4,
          endLine: 4,
          snippet: '  res.json(db.get(req.params.id));',
        },
      });

    const result = await analyzeAuthorization(context, rules, repoDir, FAKE_CONFIG, {
      fetchFn: fakeFetch,
    });

    expect(result.findings).toHaveLength(1);
    expect(result.findings[0].route).toBe('GET /items/:id');
    expect(result.findings[0].routeLocation).toEqual({ file: 'app.js', line: 3 });
    expect(result.verdicts[0].route).toBe('GET /items/:id');
  });

  it('never sends comments like "Fix for A4 Insecure DOR" in the analysis prompt', async () => {
    const repoDir = makeTempRepo({
      'app.js': [
        "const express = require('express');",
        'const app = express();',
        'function auth(req, res, next) {',
        '  // Fix for A4 Insecure DOR',
        '  next();',
        '}',
        "app.get('/items/:id', auth, (req, res) => {",
        '  /* Fix for A4 Insecure DOR */',
        '  res.json(db.get(req.params.id));',
        '});',
      ].join('\n'),
    });

    const rules: OwnershipRule[] = [
      {
        resource: 'items',
        routes: ['GET /items/:id'],
        ownerField: 'ownerId',
        policy: 'owner_only',
        evidence: [{ sourceId: 'src_1', lines: [7] }],
        question: 'Owner only?',
      },
    ];

    const context = buildContext(listRoutes(repoDir), repoDir);
    let capturedPrompt = '';
    const fakeFetch: typeof fetch = async (_url, init) => {
      capturedPrompt = String(init?.body);
      return okResponse({
        verdict: 'satisfied',
        route: 'GET /items/:id',
        reason: 'ok',
      });
    };

    await analyzeAuthorization(context, rules, repoDir, FAKE_CONFIG, {
      fetchFn: fakeFetch,
    });

    expect(capturedPrompt).not.toContain('Fix for A4 Insecure DOR');
    expect(capturedPrompt).toContain('9:   res.json(db.get(req.params.id));');
  });
});
