import { z } from 'zod';
import type { ContextResult } from '../context/index.js';

export const PolicySchema = z.enum([
  'owner_only',
  'owner_or_admin',
  'admin_only',
  'any_logged_in',
  'public',
]);

export type Policy = z.infer<typeof PolicySchema>;

export const EvidenceSchema = z.object({
  sourceId: z.string().min(1),
  lines: z.array(z.number().int().positive()).min(1),
});

export const OwnershipRuleSchema = z.object({
  resource: z.string().min(1),
  routes: z.array(z.string().min(1)).min(1),
  ownerField: z.string().min(1).nullable(),
  policy: PolicySchema,
  evidence: z.array(EvidenceSchema).min(1),
  question: z.string().min(1),
});

export type OwnershipRule = z.infer<typeof OwnershipRuleSchema>;

export const OwnershipInferenceOutputSchema = z.object({
  rules: z.array(OwnershipRuleSchema),
});

export type OwnershipInferenceOutput = z.infer<typeof OwnershipInferenceOutputSchema>;

export function validateInferenceAgainstContext(
  rawData: unknown,
  context: ContextResult,
): OwnershipInferenceOutput {
  const schemaWithGrounding = OwnershipInferenceOutputSchema.superRefine((data, ctx) => {
    data.rules.forEach((rule, ruleIdx) => {
      rule.evidence.forEach((ev, evIdx) => {
        const block = context.sources[ev.sourceId];
        if (!block) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['rules', ruleIdx, 'evidence', evIdx, 'sourceId'],
            message: `Unknown sourceId '${ev.sourceId}'`,
          });
          return;
        }
        for (const line of ev.lines) {
          if (line < block.startLine || line > block.endLine) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ['rules', ruleIdx, 'evidence', evIdx, 'lines'],
              message: `Line ${line} is out of range for ${ev.sourceId} (${block.startLine}-${block.endLine})`,
            });
          }
        }
      });
    });
  });

  return schemaWithGrounding.parse(rawData);
}
