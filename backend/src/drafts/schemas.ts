import { z } from 'zod';
import { VerifiedFinding } from '../analysis/schemas.js';

export const DraftLlmOutputSchema = z.object({
  testCode: z.string().min(1),
  assumptions: z.array(z.string().min(1)).min(1),
  explanation: z.string().min(1),
  suggestedFix: z.string().min(1),
});

export type DraftLlmOutput = z.infer<typeof DraftLlmOutputSchema>;

export interface ReviewComment {
  status: 'pending';
  route: string;
  cwe: VerifiedFinding['cwe'];
  file: string;
  startLine: number;
  endLine: number;
  explanation: string;
  suggestedFix: string;
  body: string;
}

export interface DraftEntry {
  route: string;
  cwe: VerifiedFinding['cwe'];
  testFile: string;
  assumptions: string[];
  parseStatus: 'ok' | 'parse_error';
  parseError?: string;
  comment: ReviewComment;
}

export interface SkippedDraft {
  route: string;
  cwe: VerifiedFinding['cwe'];
  reason: string;
}

export interface DraftsResult {
  drafts: DraftEntry[];
  skipped: SkippedDraft[];
}
