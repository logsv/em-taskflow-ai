// Pre-push check, started by .githooks/pre-push. Git writes one line per pushed ref to stdin:
// <local ref> <local sha> <remote ref> <remote sha>. A non-zero exit stops the push.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BACKEND = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'backend');

/** Files every evaluation depends on: the prompts and the model calls. */
const SHARED_FILES = [/^backend\/src\/agent\/prompts\.js$/, /^backend\/src\/llm\//];

/** Each evaluation, with the files whose change can alter its result. */
const EVALUATIONS = [
  {
    name: 'routing',
    args: (mode) => ['evaluation/run-evaluation.js', ...(mode === 'full' ? [] : ['--quick'])],
    files: [
      ...SHARED_FILES,
      /^backend\/src\/agent\/llmRouter\.js$/,
      /^backend\/src\/services\/(preRouterRewriter|threadContext)\.js$/,
      /^backend\/src\/utils\/keywords\.js$/,
      /^backend\/evaluation\/(run-evaluation\.js|golden-dataset\.json)$/,
      /^backend\/evaluation\/evaluators\/(?!integration-options|risk-investigation|playbook|follow-up|multi-step|sample-workspace)/,
    ],
  },
  {
    name: 'integration agents',
    args: () => ['evaluation/evaluators/integration-options-eval.js'],
    files: [
      ...SHARED_FILES,
      /^backend\/src\/agent\/integration(Agents|Options)\.js$/,
      /^backend\/src\/mcp\/(jira|github|notion|google|slack)\.js$/,
      /^backend\/evaluation\/evaluators\/integration-options-eval\.js$/,
    ],
  },
  {
    name: 'follow-up questions',
    args: () => ['evaluation/evaluators/follow-up-eval.js'],
    files: [
      ...SHARED_FILES,
      /^backend\/src\/agent\/(followUp|integration(Agents|Options|Reader))\.js$/,
      /^backend\/src\/services\/threadContext\.js$/,
      /^backend\/evaluation\/evaluators\/(follow-up-eval|sample-workspace)\.js$/,
    ],
  },
  {
    name: 'multi-step questions',
    args: () => ['evaluation/evaluators/multi-step-eval.js', 'steps'],
    files: [
      ...SHARED_FILES,
      /^backend\/src\/agent\/(steps|integration(Agents|Options|Reader))\.js$/,
      /^backend\/evaluation\/evaluators\/(multi-step-eval|sample-workspace)\.js$/,
    ],
  },
  {
    name: 'risk investigator',
    args: () => ['evaluation/evaluators/risk-investigation-eval.js'],
    files: [
      ...SHARED_FILES,
      /^backend\/src\/agent\/riskInvestigator\.js$/,
      /^backend\/src\/domain\/risks\.js$/,
      /^backend\/evaluation\/evaluators\/risk-investigation-eval\.js$/,
    ],
  },
  {
    name: 'other playbooks',
    args: () => ['evaluation/evaluators/playbook-eval.js'],
    files: [
      ...SHARED_FILES,
      /^backend\/src\/agent\/riskInvestigator\.js$/,
      /^backend\/src\/domain\/(oneOnOnePrep|spaceHealth)\.js$/,
      /^backend\/evaluation\/evaluators\/playbook-eval\.js$/,
    ],
  },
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
    say('Evaluations skipped (EVAL=skip).');
    return 0;
  }
  const files = pushedFiles(fs.readFileSync(0, 'utf8'));
  const due = EVALUATIONS
    .map((evaluation) => ({ ...evaluation, changed: files.filter((file) => evaluation.files.some((re) => re.test(file))) }))
    .filter(({ changed }) => mode === 'full' || changed.length > 0);
  if (due.length === 0) return 0;

  if (!(await ollamaIsUp())) {
    say('Push stopped: the evaluations need Ollama, which is not running. Start it, or push with EVAL=skip.');
    return 1;
  }
  // One after the other: they share one local model. All run, so one push shows every problem.
  const failed = due.filter(({ name, args, changed }) => {
    say(`Running the ${name} evaluation (${mode === 'full' ? 'EVAL=full' : `changed: ${changed.join(', ')}`}).`);
    return spawnSync(process.execPath, args(mode), {
      cwd: BACKEND,
      stdio: ['ignore', 'inherit', 'inherit'],
      env: { ...process.env, LOG_LEVEL: process.env.LOG_LEVEL || 'error' },
    }).status !== 0;
  });
  if (failed.length === 0) return 0;
  say(`Push stopped: did not pass: ${failed.map(({ name }) => name).join(', ')}. Fix it, or push with EVAL=skip.`);
  return 1;
}

process.exitCode = await main();
