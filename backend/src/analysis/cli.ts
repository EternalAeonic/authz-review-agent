import fs from 'node:fs';
import path from 'node:path';
import { listRoutes } from '../analyzer/index.js';
import { buildContext } from '../context/index.js';
import { loadLlmConfig } from '../ownership/index.js';
import {
  analyzeAuthorization,
  ConfirmedRulesInputSchema,
} from './index.js';

async function main(): Promise<void> {
  const repoArg = process.argv[2];
  const rulesArg = process.argv[3];

  if (!repoArg || !rulesArg) {
    console.error('Usage: npm run analysis -- <repoDirectory> <confirmedRules.json>');
    process.exit(1);
  }

  const repoDir = path.resolve(process.cwd(), repoArg);
  const rulesPath = path.resolve(process.cwd(), rulesArg);

  const rawRules = JSON.parse(fs.readFileSync(rulesPath, 'utf8')) as unknown;
  const { rules } = ConfirmedRulesInputSchema.parse(rawRules);

  const config = loadLlmConfig();
  const analyzed = listRoutes(repoDir);
  const context = buildContext(analyzed, repoDir);
  const result = await analyzeAuthorization(context, rules, repoDir, config);

  console.log(JSON.stringify(result, null, 2));
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
