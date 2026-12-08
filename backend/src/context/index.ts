import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parse, type ParserPlugin } from '@babel/parser';
import type { AnalyzeResult, CallableLocation } from '../analyzer/index.js';
import type {
  ContextCallableRef,
  ContextResult,
  ContextRoute,
  SourceBlock,
} from './types.js';

function resolveSafeRepoFile(realRepoRoot: string, relFile: string): string | null {
  if (path.isAbsolute(relFile)) return null;

  const candidate = path.resolve(realRepoRoot, relFile);
  let realTarget: string;
  try {
    realTarget = fs.realpathSync(candidate);
  } catch {
    return null;
  }

  if (
    realTarget !== realRepoRoot &&
    !realTarget.startsWith(realRepoRoot + path.sep)
  ) {
    return null;
  }

  return realTarget;
}

export function blankCommentsPreservingLines(code: string, filePath: string): string {
  const isTs = filePath.endsWith('.ts') || filePath.endsWith('.mts') || filePath.endsWith('.cts');
  const plugins: ParserPlugin[] = isTs ? ['typescript'] : [];

  const ast = parse(code, {
    sourceType: 'unambiguous',
    plugins,
    errorRecovery: true,
  });

  const comments = ast.comments ?? [];
  if (comments.length === 0) return code;

  const chars = code.split('');
  for (const comment of comments) {
    const start = comment.start ?? 0;
    const end = comment.end ?? start;
    for (let i = start; i < end && i < chars.length; i++) {
      if (chars[i] !== '\n' && chars[i] !== '\r') {
        chars[i] = ' ';
      }
    }
  }
  return chars.join('');
}

function formatNumberedLines(
  lines: string[],
  startLine: number,
  endLine: number,
  delimiter: string,
): string {
  const clampedStart = Math.max(1, startLine);
  const clampedEnd = Math.min(lines.length, endLine);
  const numbered: string[] = [];
  for (let lineNum = clampedStart; lineNum <= clampedEnd; lineNum++) {
    numbered.push(`${lineNum}: ${lines[lineNum - 1]}`);
  }
  return `<<<BEGIN_${delimiter}>>>\n${numbered.join('\n')}\n<<<END_${delimiter}>>>`;
}

export function buildContext(analyzeResult: AnalyzeResult, repoDir: string): ContextResult {
  const realRepoRoot = fs.realpathSync(path.resolve(repoDir));
  const delimiter = `UNTRUSTED_CODE_${crypto.randomBytes(16).toString('hex')}`;

  const fileLinesCache = new Map<string, string[] | null>();
  const sourceIdByKey = new Map<string, string>();
  const sources: Record<string, SourceBlock> = {};
  let sourceCounter = 1;

  function getFileLines(relFile: string): string[] | null {
    if (fileLinesCache.has(relFile)) {
      return fileLinesCache.get(relFile)!;
    }
    const safePath = resolveSafeRepoFile(realRepoRoot, relFile);
    if (!safePath) {
      fileLinesCache.set(relFile, null);
      return null;
    }
    try {
      const raw = fs.readFileSync(safePath, 'utf8');
      const blanked = blankCommentsPreservingLines(raw, safePath);
      const lines = blanked.split(/\r?\n/);
      fileLinesCache.set(relFile, lines);
      return lines;
    } catch {
      fileLinesCache.set(relFile, null);
      return null;
    }
  }

  function toContextCallable(loc: CallableLocation): ContextCallableRef {
    if (loc.status === 'external') {
      return {
        status: 'external',
        name: loc.name,
        package: loc.package,
      };
    }

    if (loc.status === 'unresolved') {
      return {
        status: 'unresolved',
        name: loc.name,
        reason: loc.reason,
      };
    }

    const lines = getFileLines(loc.file);
    if (!lines) {
      return {
        status: 'unresolved',
        name: loc.name,
        reason: `File '${loc.file}' is outside the repository or unreadable`,
      };
    }

    const key = `${loc.file}:${loc.startLine}:${loc.endLine}`;
    let sourceId = sourceIdByKey.get(key);
    if (!sourceId) {
      sourceId = `src_${sourceCounter++}`;
      sourceIdByKey.set(key, sourceId);
      sources[sourceId] = {
        id: sourceId,
        file: loc.file,
        startLine: loc.startLine,
        endLine: loc.endLine,
        wrappedSource: formatNumberedLines(lines, loc.startLine, loc.endLine, delimiter),
      };
    }

    return {
      status: 'resolved',
      name: loc.name,
      sourceId,
    };
  }

  const routes: ContextRoute[] = analyzeResult.routes.map((route) => ({
    method: route.method,
    path: route.path,
    file: route.file,
    line: route.line,
    middleware: route.middlewareLocations.map(toContextCallable),
    handler: toContextCallable(route.handlerLocation),
  }));

  return {
    delimiter,
    routes,
    sources,
  };
}

export type {
  ContextCallableRef,
  ContextResult,
  ContextRoute,
  SourceBlock,
} from './types.js';
