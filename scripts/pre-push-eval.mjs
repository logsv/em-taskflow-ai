// Pre-push check, started by .githooks/pre-push. Git writes one line per pushed ref to stdin:
// <local ref> <local sha> <remote ref> <remote sha>. A non-zero exit stops the push.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BACKEND = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'backend');

/** Files that decide which agent a question goes to. */
const ROUTING_FILES = [
  /^backend\/src\/agent\/(llmRouter|prompts)\.js$/,
  /^backend\/src\/llm\//,
  /^backend\/src\/services\/(preRouterRewriter|threadContext)\.js$/,
  /^backend\/src\/utils\/keywords\.js$/,
  /^backend\/evaluation\/(run-evaluation\.js|golden-dataset\.json|evaluators\/)/,
];

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

/** Files changed by the pushed commits that no remote has yet. */
function pushedFiles(stdin) {
  const shas = stdin.split('\n').map((line) => line.split(' ')[1]).filter((sha) => sha && !/^0+$/.test(sha));
  if (shas.length === 0) return [];
  return [...new Set(git('log', '--format=', '--name-only', '-c', ...shas, '--not', '--remotes').split('\n').filter(Boolean))];
}

async function ollamaIsUp() {
  try {
    return (await fetch(`${process.env.OLLAMA_BASE_URL || 'http://localhost:11434'}/api/tags`, { signal: AbortSignal.timeout(3000) })).ok;
  } catch {
    return false;
  }
}

const say = (text) => process.stderr.write(`[pre-push] ${text}\n`);

async function main() {
  const mode = process.env.EVAL || 'auto';
  if (!['auto', 'full', 'skip'].includes(mode)) {
    say(`Unknown EVAL=${mode}. Use EVAL=full or EVAL=skip.`);
    return 1;
  }
  if (mode === 'skip') {
    say('Routing evaluation skipped (EVAL=skip).');
    return 0;
  }
  const affected = pushedFiles(fs.readFileSync(0, 'utf8')).filter((file) => ROUTING_FILES.some((re) => re.test(file)));
  if (mode === 'auto' && affected.length === 0) return 0;

  if (!(await ollamaIsUp())) {
    say('Push stopped: the routing evaluation needs Ollama, which is not running. Start it, or push with EVAL=skip.');
    return 1;
  }
  say(mode === 'full' ? 'Running the full golden evaluation.' : `Routing files changed (${affected.join(', ')}). Running the quick evaluation.`);
  const args = ['evaluation/run-evaluation.js', ...(mode === 'full' ? [] : ['--quick'])];
  const { status } = spawnSync(process.execPath, args, {
    cwd: BACKEND,
    stdio: ['ignore', 'inherit', 'inherit'],
    env: { ...process.env, LOG_LEVEL: process.env.LOG_LEVEL || 'error' },
  });
  if (status !== 0) say('Push stopped: the routing evaluation did not pass. Fix it, or push with EVAL=skip.');
  return status === 0 ? 0 : 1;
}

process.exitCode = await main();
