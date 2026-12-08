import fs from 'node:fs';
import path from 'node:path';
import { blankCommentsPreservingLines } from '../context/index.js';
import type { FindingEvidence } from './schemas.js';

export type VerificationOutcome =
  | { status: 'verified' }
  | { status: 'unverified'; reason: string };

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

function normalizeForCompare(text: string): string {
  return text
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .join('\n');
}

export function verifyEvidence(
  evidence: FindingEvidence,
  repoDir: string,
): VerificationOutcome {
  let realRepoRoot: string;
  try {
    realRepoRoot = fs.realpathSync(path.resolve(repoDir));
  } catch {
    return { status: 'unverified', reason: 'Repository directory not found' };
  }

  const safePath = resolveSafeRepoFile(realRepoRoot, evidence.file);
  if (!safePath) {
    return {
      status: 'unverified',
      reason: `File '${evidence.file}' does not exist inside the repository`,
    };
  }

  let content: string;
  try {
    content = fs.readFileSync(safePath, 'utf8');
  } catch {
    return {
      status: 'unverified',
      reason: `Could not read file '${evidence.file}'`,
    };
  }

  let blankedContent: string;
  try {
    blankedContent = blankCommentsPreservingLines(content, safePath);
  } catch {
    return {
      status: 'unverified',
      reason: `Could not parse '${evidence.file}' for comment blanking`,
    };
  }

  const lines = blankedContent.split(/\r?\n/);
  if (
    evidence.startLine < 1 ||
    evidence.endLine > lines.length ||
    evidence.startLine > evidence.endLine
  ) {
    return {
      status: 'unverified',
      reason: `Line range ${evidence.startLine}-${evidence.endLine} is out of bounds for '${evidence.file}' (1-${lines.length})`,
    };
  }

  const actualSlice = lines.slice(evidence.startLine - 1, evidence.endLine).join('\n');
  if (normalizeForCompare(actualSlice) !== normalizeForCompare(evidence.snippet)) {
    return {
      status: 'unverified',
      reason: `Snippet does not match '${evidence.file}' lines ${evidence.startLine}-${evidence.endLine}`,
    };
  }

  return { status: 'verified' };
}
