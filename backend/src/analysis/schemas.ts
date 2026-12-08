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

export const ViolationVerdictSchema = z.object({
  verdict: z.literal('violation'),
  route: z.string().min(1),
  reason: z.string().min(1),
  cwe: CweSchema,
  severity: SeveritySchema,
  confidence: ConfidenceSchema,
  explanation: z.string().min(1),
  evidence: FindingEvidenceSchema,
});

export const NonViolationVerdictSchema = z.object({
  verdict: z.enum(['satisfied', 'uncertain']),
  route: z.string().min(1),
  reason: z.string().min(1),
});

export const RouteVerdictLlmSchema = z.discriminatedUnion('verdict', [
  ViolationVerdictSchema,
  NonViolationVerdictSchema,
]);

export const ConfirmedRulesInputSchema = z.union([
  z.object({ rules: z.array(OwnershipRuleSchema) }),
  z.array(OwnershipRuleSchema).transform((rules) => ({ rules })),
]);

export type CweId = z.infer<typeof CweSchema>;
export type Severity = z.infer<typeof SeveritySchema>;
export type Confidence = z.infer<typeof ConfidenceSchema>;
export type FindingEvidence = z.infer<typeof FindingEvidenceSchema>;
export type ViolationVerdict = z.infer<typeof ViolationVerdictSchema>;
export type NonViolationVerdict = z.infer<typeof NonViolationVerdictSchema>;
export type RouteVerdictLlm = z.infer<typeof RouteVerdictLlmSchema>;

export interface RouteLocation {
  file: string;
  line: number;
}

export interface VerifiedFinding extends ViolationVerdict {
  routeLocation: RouteLocation;
  verificationStatus: 'verified' | 'unverified';
  verificationReason?: string;
}

export type RouteVerdict = VerifiedFinding | NonViolationVerdict;

export interface NotCheckedRoute {
  route: string;
  reason: string;
}

export interface AnalysisResult {
  verdicts: RouteVerdict[];
  findings: VerifiedFinding[];
  notChecked: NotCheckedRoute[];
}
