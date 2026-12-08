import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  ConfirmedRulesInputSchema,
  ViolationVerdictSchema,
  type VerifiedFinding,
} from '../analysis/schemas.js';
import { loadLlmConfig } from '../ownership/index.js';
import { generateDrafts } from './index.js';

const StoredVerifiedFindingSchema = ViolationVerdictSchema.extend({
  routeLocation: z.object({
    file: z.string().min(1),
    line: z.number().int().positive(),
  }),
  verificationStatus: z.enum(['verified', 'unverified']),
  verificationReason: z.string().optional(),
});

const AnalysisInputSchema = z.union([
  z.object({ findings: z.array(StoredVerifiedFindingSchema) }),
  z
    .array(StoredVerifiedFindingSchema)
    .transform((findings) => ({ findings })),
]);

async function main(): Promise<void> {
  const repoArg = process.argv[2];
  const analysisArg = process.argv[3];
  const rulesArg = process.argv[4];
  const outArg = process.argv[5];

  if (!repoArg || !analysisArg || !rulesArg || !outArg) {
    console.error(
      'Usage: npm run drafts -- <repoDirectory> <analysis.json> <confirmedRules.json> <outputDirectory>',
    );
    process.exit(1);
  }

  const repoDir = path.resolve(process.cwd(), repoArg);
  const analysisPath = path.resolve(process.cwd(), analysisArg);
  const rulesPath = path.resolve(process.cwd(), rulesArg);
  const outputDir = path.resolve(process.cwd(), outArg);

  const rawAnalysis = JSON.parse(fs.readFileSync(analysisPath, 'utf8')) as unknown;
  const { findings } = AnalysisInputSchema.parse(rawAnalysis);

  const rawRules = JSON.parse(fs.readFileSync(rulesPath, 'utf8')) as unknown;
  const { rules } = ConfirmedRulesInputSchema.parse(rawRules);

  const config = loadLlmConfig();
  const result = await generateDrafts(
    findings as VerifiedFinding[],
    rules,
    repoDir,
    outputDir,
    config,
  );

  console.log(JSON.stringify(result, null, 2));
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
