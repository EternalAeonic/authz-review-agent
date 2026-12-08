import { z } from 'zod';
import { OwnershipRuleSchema } from '../ownership/schemas.js';

export const CweSchema = z.enum(['CWE-639', 'CWE-862']);
export const SeveritySchema = z.enum(['critical', 'high', 'medium', 'low']);
export const ConfidenceSchema = z.enum(['high', 'medium', 'low']);

export const FindingEvidenceSchema = z
  .object({
    file: z.string().min(1),
    startLine: z.number().int().positive(),
    endLine: z.number().int().positive(),
    snippet: z.string().min(1),
  })
  .refine((e) => e.endLine >= e.startLine, {
    message: 'endLine must be >= startLine',
  });

export const RawFindingSchema = z.object({
  route: z.string().min(1),
  cwe: CweSchema,
  severity: SeveritySchema,
  confidence: ConfidenceSchema,
  explanation: z.string().min(1),
  evidence: FindingEvidenceSchema,
});

export const AnalysisLlmOutputSchema = z.object({
  findings: z.array(RawFindingSchema),
});

export const ConfirmedRulesInputSchema = z.union([
  z.object({ rules: z.array(OwnershipRuleSchema) }),
  z.array(OwnershipRuleSchema).transform((rules) => ({ rules })),
]);

export type CweId = z.infer<typeof CweSchema>;
export type Severity = z.infer<typeof SeveritySchema>;
export type Confidence = z.infer<typeof ConfidenceSchema>;
export type FindingEvidence = z.infer<typeof FindingEvidenceSchema>;
export type RawFinding = z.infer<typeof RawFindingSchema>;

export interface VerifiedFinding extends RawFinding {
  verificationStatus: 'verified' | 'unverified';
  verificationReason?: string;
}

export interface NotCheckedRoute {
  route: string;
  reason: string;
}

export interface AnalysisResult {
  findings: VerifiedFinding[];
  notChecked: NotCheckedRoute[];
}
