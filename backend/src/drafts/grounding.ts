import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import _traverse from '@babel/traverse';
import * as t from '@babel/types';
import { listRoutes } from '../analyzer/index.js';
import { collectSourceFiles, parseSourceFile } from '../analyzer/scanner.js';
import { blankCommentsPreservingLines, buildContext } from '../context/index.js';

const traverse =
  ((_traverse as unknown as { default?: typeof _traverse.default }).default ??
    _traverse) as typeof _traverse.default;

export interface AppExportFact {
  file: string;
  appVar: string;
  exportType: 'default' | 'named' | 'not exported';
  exportName?: string;
}

export interface GroundedSourceSnippet {
  name: string;
  file: string;
  startLine: number;
  endLine: number;
  wrappedSource: string;
}

export interface SeedDataFileFact {
  file: string;
  wrappedSource: string;
}

export interface RepoGroundingFacts {
  delimiter: string;
  appExports: AppExportFact[];
  allRoutes: string[];
  routeMiddlewareByRoute: Map<string, GroundedSourceSnippet[]>;
  otherAuthMiddleware: GroundedSourceSnippet[];
  seedDataFiles: SeedDataFileFact[];
}

const AUTH_NAME_PATTERN =
  /auth|admin|role|perm|session|jwt|token|login|protect|guard|acl|owner/i;
const SEED_FILE_PATTERN = /(^|\/)(data|seed|seeds|fixtures?|mock|users)\.(js|ts|mjs|cjs)$/i;
const IGNORED_GROUNDING_PATH_PATTERN =
  /(^|\/)(vendor|assets|public|static|dist|build|test|tests|__tests__)\/|\.min\.(js|ts)$/i;
const MAX_SEED_FILE_CHARS = 10_000;

function wrapUntrusted(text: string, delimiter: string): string {
  return `<<<BEGIN_${delimiter}>>>\n${text}\n<<<END_${delimiter}>>>`;
}

function formatNumberedSlice(
  blankedCode: string,
  startLine: number,
  endLine: number,
  delimiter: string,
): string {
  const lines = blankedCode.split(/\r?\n/);
  const clampedStart = Math.max(1, startLine);
  const clampedEnd = Math.min(lines.length, endLine);
  const numbered: string[] = [];
  for (let lineNum = clampedStart; lineNum <= clampedEnd; lineNum++) {
    numbered.push(`${lineNum}: ${lines[lineNum - 1]}`);
  }
  return wrapUntrusted(numbered.join('\n'), delimiter);
}

function formatFullFile(blankedCode: string, delimiter: string): string {
  const lines = blankedCode.split(/\r?\n/);
  const numbered = lines.map((line, idx) => `${idx + 1}: ${line}`);
  return wrapUntrusted(numbered.join('\n'), delimiter);
}

function resolveSafeRepoFile(realRepoRoot: string, relFile: string): string | null {
  if (path.isAbsolute(relFile)) return null;
  const candidate = path.resolve(realRepoRoot, relFile);
  let realTarget: string;
  try {
    realTarget = fs.realpathSync(candidate);
  } catch {
    return null;
  }
  if (realTarget !== realRepoRoot && !realTarget.startsWith(realRepoRoot + path.sep)) {
    return null;
  }
  return realTarget;
}

export function gatherRepoGrounding(repoDir: string): RepoGroundingFacts {
  const realRepoRoot = fs.realpathSync(path.resolve(repoDir));
  const delimiter = `UNTRUSTED_CODE_${crypto.randomBytes(16).toString('hex')}`;

  const analyzed = listRoutes(realRepoRoot);
  const context = buildContext(analyzed, realRepoRoot);
  const allRoutes = analyzed.routes.map((r) => `${r.method} ${r.path}`);

  // Map each route to its resolved middleware sources
  const routeMiddlewareByRoute = new Map<string, GroundedSourceSnippet[]>();
  for (const route of context.routes) {
    const key = `${route.method} ${route.path}`;
    const snippets: GroundedSourceSnippet[] = [];
    for (const mw of route.middleware) {
      if (mw.status === 'resolved') {
        const block = context.sources[mw.sourceId];
        if (block) {
          snippets.push({
            name: mw.name,
            file: block.file,
            startLine: block.startLine,
            endLine: block.endLine,
            wrappedSource: block.wrappedSource.replaceAll(context.delimiter, delimiter),
          });
        }
      }
    }
    routeMiddlewareByRoute.set(key, snippets);
  }

  const appExports: AppExportFact[] = [];
  const otherAuthMiddleware: GroundedSourceSnippet[] = [];
  const seenAuthKeys = new Set<string>();
  const seedDataFiles: SeedDataFileFact[] = [];

  const sourceFiles = collectSourceFiles(realRepoRoot);

  for (const absPath of sourceFiles) {
    const relPath = path.relative(realRepoRoot, absPath).split(path.sep).join('/');
    const safePath = resolveSafeRepoFile(realRepoRoot, relPath);
    if (!safePath) continue;

    const outcome = parseSourceFile(safePath);
    if (!outcome.ok) continue;

    const rawCode = fs.readFileSync(safePath, 'utf8');
    let blankedCode: string;
    try {
      blankedCode = blankCommentsPreservingLines(rawCode, safePath);
    } catch {
      continue;
    }

    const appVars = new Set<string>();
    let defaultExportVar: string | null = null;
    const namedExports = new Map<string, string>();
    let hasStaticArrayExport = false;

    traverse(outcome.ast, {
      VariableDeclarator(p) {
        const { id, init } = p.node;
        if (
          t.isIdentifier(id) &&
          init &&
          t.isCallExpression(init) &&
          t.isIdentifier(init.callee, { name: 'express' })
        ) {
          appVars.add(id.name);
        }
        if (
          t.isIdentifier(id) &&
          init &&
          t.isArrayExpression(init) &&
          init.elements.length > 0 &&
          init.elements.every((el) => t.isObjectExpression(el))
        ) {
          hasStaticArrayExport = true;
        }
        if (
          t.isIdentifier(id) &&
          init &&
          (t.isFunctionExpression(init) || t.isArrowFunctionExpression(init)) &&
          init.loc &&
          (AUTH_NAME_PATTERN.test(id.name) || AUTH_NAME_PATTERN.test(relPath))
        ) {
          const key = `${relPath}:${init.loc.start.line}:${init.loc.end.line}`;
          if (!seenAuthKeys.has(key)) {
            seenAuthKeys.add(key);
            otherAuthMiddleware.push({
              name: id.name,
              file: relPath,
              startLine: init.loc.start.line,
              endLine: init.loc.end.line,
              wrappedSource: formatNumberedSlice(
                blankedCode,
                init.loc.start.line,
                init.loc.end.line,
                delimiter,
              ),
            });
          }
        }
      },

      FunctionDeclaration(p) {
        if (
          p.node.id &&
          p.node.loc &&
          (AUTH_NAME_PATTERN.test(p.node.id.name) || AUTH_NAME_PATTERN.test(relPath))
        ) {
          const key = `${relPath}:${p.node.loc.start.line}:${p.node.loc.end.line}`;
          if (!seenAuthKeys.has(key)) {
            seenAuthKeys.add(key);
            otherAuthMiddleware.push({
              name: p.node.id.name,
              file: relPath,
              startLine: p.node.loc.start.line,
              endLine: p.node.loc.end.line,
              wrappedSource: formatNumberedSlice(
                blankedCode,
                p.node.loc.start.line,
                p.node.loc.end.line,
                delimiter,
              ),
            });
          }
        }
      },

      ExportDefaultDeclaration(p) {
        if (t.isIdentifier(p.node.declaration)) {
          defaultExportVar = p.node.declaration.name;
        }
      },

      ExportNamedDeclaration(p) {
        if (t.isVariableDeclaration(p.node.declaration)) {
          for (const decl of p.node.declaration.declarations) {
            if (t.isIdentifier(decl.id)) {
              namedExports.set(decl.id.name, decl.id.name);
            }
          }
        }
        for (const spec of p.node.specifiers) {
          if (t.isExportSpecifier(spec) && t.isIdentifier(spec.exported)) {
            namedExports.set(spec.exported.name, spec.local.name);
          }
        }
      },

      AssignmentExpression(p) {
        const { left, right } = p.node;
        if (
          t.isMemberExpression(left) &&
          t.isIdentifier(left.object, { name: 'module' }) &&
          t.isIdentifier(left.property, { name: 'exports' })
        ) {
          if (t.isIdentifier(right)) {
            defaultExportVar = right.name;
          } else if (t.isObjectExpression(right)) {
            for (const prop of right.properties) {
              if (
                t.isObjectProperty(prop) &&
                t.isIdentifier(prop.key) &&
                t.isIdentifier(prop.value)
              ) {
                namedExports.set(prop.key.name, prop.value.name);
              }
            }
          }
        }
      },
    });

    for (const appVar of appVars) {
      if (defaultExportVar === appVar) {
        appExports.push({ file: relPath, appVar, exportType: 'default' });
      } else {
        let matchedNamed: string | undefined;
        for (const [expName, localName] of namedExports.entries()) {
          if (localName === appVar) {
            matchedNamed = expName;
            break;
          }
        }
        if (matchedNamed) {
          appExports.push({
            file: relPath,
            appVar,
            exportType: 'named',
            exportName: matchedNamed,
          });
        } else {
          appExports.push({ file: relPath, appVar, exportType: 'not exported' });
        }
      }
    }

    if (
      !IGNORED_GROUNDING_PATH_PATTERN.test(relPath) &&
      (SEED_FILE_PATTERN.test(relPath) || (hasStaticArrayExport && !appVars.size)) &&
      blankedCode.length <= MAX_SEED_FILE_CHARS
    ) {
      seedDataFiles.push({
        file: relPath,
        wrappedSource: formatFullFile(blankedCode, delimiter),
      });
    }
  }

  return {
    delimiter,
    appExports,
    allRoutes,
    routeMiddlewareByRoute,
    otherAuthMiddleware,
    seedDataFiles,
  };
}
