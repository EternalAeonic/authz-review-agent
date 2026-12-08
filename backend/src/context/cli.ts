import path from 'node:path';
import { listRoutes } from '../analyzer/index.js';
import { buildContext } from './index.js';

const targetArg = process.argv[2];
if (!targetArg) {
  console.error('Usage: npm run context -- <directory>');
  process.exit(1);
}

const targetDir = path.resolve(process.cwd(), targetArg);
const analyzeResult = listRoutes(targetDir);
const contextResult = buildContext(analyzeResult, targetDir);

console.log(JSON.stringify(contextResult, null, 2));
