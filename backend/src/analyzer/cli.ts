import path from 'node:path';
import { listRoutes } from './index.js';

const targetArg = process.argv[2];
if (!targetArg) {
  console.error('Usage: npm run analyze -- <directory>');
  process.exit(1);
}

const targetDir = path.resolve(process.cwd(), targetArg);
const result = listRoutes(targetDir);

console.log(JSON.stringify(result, null, 2));
console.error(
  `Summary: ${result.routes.length} routes found, ${result.unsupported.length} unsupported, ${result.stats.parsedFiles} parsed / ${result.stats.unparsedFiles} unparsed files`,
);
