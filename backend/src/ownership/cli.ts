import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { listRoutes } from '../analyzer/index.js';
import { buildContext } from '../context/index.js';
import {
  inferOwnership,
  loadLlmConfig,
  PolicySchema,
  type OwnershipRule,
} from './index.js';

export async function confirmRulesInteractively(
  rules: OwnershipRule[],
  ask: (prompt: string) => Promise<string>,
  log: (msg: string) => void = console.log,
): Promise<OwnershipRule[]> {
  const confirmed: OwnershipRule[] = [];

  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i];
    log(`\n--- Rule ${i + 1}/${rules.length}: ${rule.resource} ---`);
    log(`Routes:      ${rule.routes.join(', ')}`);
    log(`Owner field: ${rule.ownerField ?? 'null'}`);
    log(`Policy:      ${rule.policy}`);
    log(
      `Evidence:    ${rule.evidence.map((e) => `${e.sourceId}:${e.lines.join(',')}`).join('; ')}`,
    );
    log(`Question:    ${rule.question}`);

    while (true) {
      const answer = (await ask('Confirm? [y(es) / n(o) / c(hange policy)]: '))
        .trim()
        .toLowerCase();

      if (answer === 'y' || answer === 'yes') {
        confirmed.push(rule);
        break;
      }

      if (answer === 'n' || answer === 'no') {
        break;
      }

      if (answer === 'c' || answer === 'change') {
        const nextPolicyRaw = (
          await ask(
            'New policy (owner_only | owner_or_admin | admin_only | any_logged_in | public): ',
          )
        )
          .trim()
          .toLowerCase();
        const parsed = PolicySchema.safeParse(nextPolicyRaw);
        if (!parsed.success) {
          log(`Invalid policy '${nextPolicyRaw}'. Please try again.`);
          continue;
        }
        confirmed.push({ ...rule, policy: parsed.data });
        break;
      }

      log("Please enter 'y', 'n', or 'c'.");
    }
  }

  return confirmed;
}

async function main(): Promise<void> {
  const repoArg = process.argv[2];
  if (!repoArg) {
    console.error('Usage: npm run ownership -- <directory> [output.json]');
    process.exit(1);
  }

  const repoDir = path.resolve(process.cwd(), repoArg);
  const outPath = path.resolve(
    process.cwd(),
    process.argv[3] ?? 'ownership-rules.json',
  );

  const config = loadLlmConfig();
  const analyzed = listRoutes(repoDir);
  const context = buildContext(analyzed, repoDir);
  const inferred = await inferOwnership(context, config);

  const rl = readline.createInterface({ input, output });
  try {
    const confirmed = await confirmRulesInteractively(inferred.rules, (q) =>
      rl.question(q),
    );
    fs.writeFileSync(
      outPath,
      JSON.stringify({ confirmedAt: new Date().toISOString(), rules: confirmed }, null, 2),
      'utf8',
    );
    console.log(`\nSaved ${confirmed.length} confirmed rule(s) to ${outPath}`);
  } finally {
    rl.close();
  }
}

const isEntrypoint =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);

if (isEntrypoint) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
