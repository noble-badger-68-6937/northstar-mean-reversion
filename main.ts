// Sandbox entrypoint (Node 22, standard library only, no network, no secrets).
// The live bot runs outside the sandbox (node/bot.mjs). Here we only copy the
// signed bind receipt PREDICTED.json to the output directory, deterministically.
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const candidates = [
  process.env.MAKEFUN_BOT_DIR,
  '/bot',
  process.cwd(),
].filter((v): v is string => Boolean(v));
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

mkdirSync(outputDir, { recursive: true });
const source = candidates
  .map((dir) => join(dir, 'PREDICTED.json'))
  .find((path) => existsSync(path));
if (!source) {
  console.error(`PREDICTED.json not found in any of: ${candidates.join(', ')}`);
  process.exit(1);
}
copyFileSync(source, join(outputDir, 'PREDICTED.json'));
console.log(`copied ${source} -> ${join(outputDir, 'PREDICTED.json')}`);
