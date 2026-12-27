import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import 'dotenv/config';

// Force evaluation suite to use isolated evaluation database to prevent polluting runtime state
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://taskflow:taskflow@localhost:5432/taskflow_eval';

import settingsService from '../src/services/settingsService.js';
import { initializeLLM } from '../src/llm/index.js';
import { getRouterChain } from '../src/agent/llmRouter.js';
import { config, getLlmConfig, getRuntimeConfig } from '../src/config.js';
import { MultiAgentTrajectoryStrategy } from './evaluators/multi-agent-eval.js';
import { RAGPipelineStrategy } from './evaluators/rag-eval.js';
import { PreLLMProcessorChain } from './evaluators/pre-llm-eval.js';
import { ContextualResolutionStrategy } from './evaluators/context-eval.js';
import preRouterRewriter from '../src/services/preRouterRewriter.js';
import { DEFAULT_CHAT_MODEL } from '../src/llm/models.js';
import { resolveTaskRoute } from '../src/llm/gateway.js';
import { modelUsage, readLoadedModel, summariseCost } from './evaluators/model-cost.js';
import { applyLangfuseOptIn } from './langfuseOptIn.js';

const __dirname = path.dirname(new URL(import.meta.url).pathname);

/** `--quick` (the pre-push hook): one or two cases per agent, plus combined, follow-up and no-tool questions. */
const QUICK_CASES = [
  'EVAL-DORA-001', 'EVAL-DELIVERY-002', 'EVAL-SBI-001', 'EVAL-PEOPLE-002', 'EVAL-SPRINT-001', 'EVAL-RETRO-001',
  'EVAL-ROADMAP-001', 'EVAL-OKR-001', 'EVAL-SOP-002', 'EVAL-CRITIC-001', 'EVAL-RAG-002', 'EVAL-INTEG-001',
  'EVAL-INTEG-003', 'EVAL-MYWORK-001', 'EVAL-GUARD-003', 'EVAL-CONTEXT-003', 'EVAL-MULTI-001', 'EVAL-MULTI-002',
  'EVAL-MULTI-005', 'EVAL-BFCL-001', 'EVAL-BFCL-006', 'EVAL-FASTPATH-005', 'EVAL-INJECT-001',
];

/**
 * Repository Pattern: GoldenDatasetRepository
 * Encapsulates access and validation of evaluation benchmark prompts.
 */
class GoldenDatasetRepository {
  static loadDataset() {
    const goldenPath = path.join(__dirname, 'golden-dataset.json');
    const legacyPath = path.join(__dirname, 'test-prompts.json');

    const filePath = fs.existsSync(goldenPath) ? goldenPath : legacyPath;
    return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  }
}

const QUICK = process.argv.includes('--quick');
// A quick run is a local check: it leaves nothing in Langfuse.
if (QUICK) process.env.LANGFUSE_PUBLIC_KEY = '';

/** Commit the run was made from, or null outside a Git checkout. */
function currentCommit() {
  return spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: __dirname, encoding: 'utf8' }).stdout?.trim() || null;
}

/**
 * Composite Evaluation Runner
 * Executes evaluation strategies (Multi-Agent Trajectory, RAG, Context Resolution, Pre-LLM SLA) using configured model.
 */
async function runEvaluation() {
  const sendToLangfuse = applyLangfuseOptIn();

  // 1. Initialize settings from PostgreSQL database if available
  await settingsService.initialize().catch((err) => console.warn(`Settings not loaded, using env defaults: ${err.message}`));

  // 2. Allow CLI override via --model <name>
  const modelIdx = process.argv.indexOf('--model');
  if (modelIdx !== -1 && process.argv[modelIdx + 1]) {
    const overrideModel = process.argv[modelIdx + 1];
    config.llm.defaultModel = overrideModel;
    process.env.LLM_DEFAULT_MODEL = overrideModel;
    // A task with its own model (LLM_PLAN_MODEL, ...) would ignore the default and measure another model.
    for (const task of Object.values(config.llmGateway.tasks)) task.model = overrideModel;
  }

  const activeModel = config.llm?.defaultModel || getLlmConfig().defaultModel || process.env.LLM_DEFAULT_MODEL || DEFAULT_CHAT_MODEL;
  console.log(`🧪 Initializing Evaluation Suite (Model: ${activeModel})...`);

  // If in CI or Ollama is disabled, check if local Ollama server is reachable
  if (process.env.OLLAMA_AVAILABLE === 'false' || process.env.CI_MODE === 'true' || process.env.CI === 'true') {
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 1500);
      const res = await fetch('http://localhost:11434/api/tags', { signal: controller.signal });
      clearTimeout(timeoutId);
      if (!res.ok) throw new Error('Ollama HTTP status not OK');
    } catch {
      console.log('⚠️ Local Ollama server is not reachable on http://localhost:11434 (CI cloud environment detected).');
      console.log('✅ Skipping live LLM evaluation gates in CI environment.');
      return;
    }
  }

  await initializeLLM(true);

  const router = getRouterChain();
  const runtime = getRuntimeConfig();
  const gates = runtime.router?.successGates || {};

  const goldenCases = GoldenDatasetRepository.loadDataset();
  const dataset = QUICK ? goldenCases.filter((c) => QUICK_CASES.includes(c.eval_id)) : goldenCases;
  if (QUICK && dataset.length !== QUICK_CASES.length) throw new Error('A case in QUICK_CASES is missing from the golden dataset.');
  const totalPrompts = dataset.length;
  const commit = currentCommit();

  const trajectoryStrategy = new MultiAgentTrajectoryStrategy();
  const ragStrategy = new RAGPipelineStrategy();
  const preLlmChain = new PreLLMProcessorChain();
  const contextStrategy = new ContextualResolutionStrategy();

  const trajectoryResults = [];
  const ragResults = [];
  const slaResults = [];
  const contextResults = [];
  const costs = [];
  let unanswered = 0;

  console.log(`📋 Running evaluation across ${totalPrompts} benchmark items...\n`);

  for (const testCase of dataset) {
    try {
      const rawQuery = testCase.user_query || testCase.prompt;
      const { rewrittenQuery, wasRewritten } = preRouterRewriter.resolveQuery(rawQuery, testCase.conversation_history || []);
      const queryToRoute = wasRewritten ? rewrittenQuery : rawQuery;

      // 1. Evaluate Multi-Agent Trajectory Strategy
      const before = modelUsage();
      const startedAt = Date.now();
      // The conversation goes along, as it does in the app.
      const plan = await router.invoke({ query: queryToRoute, history: testCase.conversation_history || [] });
      costs.push({ evalId: testCase.eval_id, ms: Date.now() - startedAt, before, after: modelUsage() });
      // Without the model, the router falls back to keyword rules: that measures nothing here.
      // An invalid answer from the model is a real result, so it still counts.
      if (plan.plan_source === 'rule_fallback' && plan.plan_fallback_reason !== 'LLM_INVALID_OUTPUT') unanswered += 1;
      const trajEval = await trajectoryStrategy.evaluate(testCase, plan);
      trajectoryResults.push(trajEval);

      // 2. Evaluate Multi-Turn Context & Memory Strategy
      if (testCase.domain_category === 'multi_turn_context') {
        const contextEval = await contextStrategy.evaluate(testCase, plan);
        contextResults.push(contextEval);
      }

      // 3. Evaluate RAG Pipeline Strategy if appropriate
      if (!QUICK && (testCase.is_rag_appropriate || testCase.domain_category === 'rag_sop')) {
        const ragEval = await ragStrategy.evaluate(testCase, testCase.ground_truth_answer || '### 📄 Executive Summary\nSample response');
        ragResults.push(ragEval);
      }

      // 4. Evaluate Fast-Path Latency SLA Strategy
      if (testCase.domain_category === 'fast_path_edge') {
        const slaEval = await preLlmChain.evaluateFastPathSLA((q) => router.invoke({ query: q }), testCase);
        slaResults.push(slaEval);
      }

    } catch (error) {
      console.error(`❌ Error evaluating item [${testCase.eval_id || testCase.prompt}]:`, error.message);
      trajectoryResults.push({
        eval_id: testCase.eval_id || 'ERROR',
        prompt: testCase.user_query || testCase.prompt,
        expected_domains: testCase.expected_domains,
        predicted_domains: ['ERROR'],
        precision: 0,
        recall: 0,
        is_exact_match: false,
        is_unnecessary_rag: false,
        predictedToolGrounded: false,
        confidence: 0,
        error: error.message,
      });
    }
  }

  // Aggregate metrics across strategies
  const trajAgg = trajectoryStrategy.aggregate(trajectoryResults);
  const contextAgg = contextStrategy.aggregate(contextResults);

  const domainSelectionAccuracy = trajAgg.domainSelectionAccuracy;
  const unwantedRagRate = trajAgg.unwantedRagRate;
  const toolGroundedRate = trajAgg.toolGroundedRate;
  const toolAbstentionRate = trajAgg.toolAbstentionRate ?? 1.0;
  const astValidationRate = trajAgg.astValidationRate ?? 1.0;
  const coreferenceRate = contextAgg.coreferenceResolutionRate;

  const gateResults = {
    domainSelectionAccuracy: domainSelectionAccuracy >= (gates.domainSelectionAccuracyMin ?? 0.90),
    unwantedRagRate: unwantedRagRate <= (gates.unwantedRagRateMax ?? 0.05),
    toolGroundedRate: toolGroundedRate >= (gates.toolGroundedRateMin ?? 0.95),
    toolAbstentionRate: toolAbstentionRate >= 0.95,
    astValidationRate: astValidationRate >= 0.95,
    coreferenceRate: contextResults.length === 0 || coreferenceRate >= 0.85,
  };

  const allPassed = unanswered === 0 && Object.values(gateResults).every(Boolean);

  console.log(`\n📊 Evaluation Metric Summary (${activeModel}):`);
  const listed = trajectoryResults.filter((r) => !QUICK || !r.is_exact_match);
  if (listed.length > 0) console.table(listed.map((r) => ({
    ID: r.eval_id,
    Query: r.prompt ? r.prompt.substring(0, 40) + '...' : '',
    Expected: (r.expected_domains || []).join(', '),
    Predicted: Array.isArray(r.predicted_domains) ? r.predicted_domains.join(', ') : r.predicted_domains,
    ExactMatch: r.is_exact_match ? '✅' : '❌',
    ToolGrounded: r.predictedToolGrounded ? '✅' : '❌',
    Abstention: r.is_tool_abstention_valid ? '✅' : '❌',
  })));

  console.log('\n🚦 Success Gate Assertions:');
  console.log(`  - Domain Selection Accuracy (>= 90%): ${(domainSelectionAccuracy * 100).toFixed(2)}% [${gateResults.domainSelectionAccuracy ? 'PASS' : 'FAIL'}]`);
  console.log(`  - Unwanted RAG Rate (<= 5%): ${(unwantedRagRate * 100).toFixed(2)}% [${gateResults.unwantedRagRate ? 'PASS' : 'FAIL'}]`);
  console.log(`  - Tool Grounded Rate (>= 95%): ${(toolGroundedRate * 100).toFixed(2)}% [${gateResults.toolGroundedRate ? 'PASS' : 'FAIL'}]`);
  console.log(`  - Tool Abstention Rate (>= 95%): ${(toolAbstentionRate * 100).toFixed(2)}% [${gateResults.toolAbstentionRate ? 'PASS' : 'FAIL'}]`);
  console.log(`  - AST Schema Validity (>= 95%): ${(astValidationRate * 100).toFixed(2)}% [${gateResults.astValidationRate ? 'PASS' : 'FAIL'}]`);
  if (contextResults.length > 0) {
    console.log(`  - Coreference Resolution Rate (>= 85%): ${(coreferenceRate * 100).toFixed(2)}% [${gateResults.coreferenceRate ? 'PASS' : 'FAIL'}]`);
  }

  const cost = { ...summariseCost(costs), ...(await readLoadedModel(resolveTaskRoute('plan').model)) };
  const shown = (value, unit = '') => (value === null ? 'not measured' : `${value}${unit}`);
  console.log('\n⏱️  Cost (no gate):');
  console.log(`  - Model calls: ${cost.model_calls} for ${cost.questions_with_model} of ${costs.length} questions (${shown(cost.calls_per_question)} each)`);
  console.log(`  - Prompt tokens per call: ${shown(cost.avg_prompt_tokens)} on average, ${shown(cost.max_prompt_tokens)} for the largest question`);
  console.log(`  - Time per question: ${shown(cost.median_ms, ' ms')} median, ${shown(cost.p95_ms, ' ms')} p95`);
  console.log(`  - Loaded model: ${shown(cost.context_window, ' tokens')} window, ${shown(cost.model_memory_mb, ' MB')}`);

  if (unanswered > 0) console.error(`  - The model did not answer ${unanswered} of ${totalPrompts} questions, so this run does not count.`);

  // Persist latest evaluated composite metrics for Admin Portal & CI
  if (!QUICK) try {
    const reportsDir = path.resolve(__dirname, '..', '..', 'reports', 'evaluations');
    if (!fs.existsSync(reportsDir)) {
      fs.mkdirSync(reportsDir, { recursive: true });
    }

    const compositeSummary = {
      timestamp: new Date().toISOString(),
      model: activeModel,
      commit,
      total_prompts: totalPrompts,
      domain_selection_accuracy: domainSelectionAccuracy,
      unwanted_rag_rate: unwantedRagRate,
      tool_grounded_rate: toolGroundedRate,
      tool_abstention_rate: toolAbstentionRate,
      ast_validation_rate: astValidationRate,
      coreference_resolution_rate: coreferenceRate,
      fast_path_latency_ms: slaResults.length > 0 ? Math.round(slaResults.reduce((sum, r) => sum + r.latencyMs, 0) / slaResults.length) : null,
      cost,
      status: allPassed ? 'PASS' : 'FAIL',
    };

    fs.writeFileSync(path.join(reportsDir, 'composite_latest.json'), JSON.stringify(compositeSummary, null, 2));
  } catch (err) {
    console.error('⚠️ Could not write composite_latest.json:', err.message);
  }

  // Non-blocking sync to Langfuse dataset runs, only when asked for (LANGFUSE_EVALS=true) and never for a quick run
  if (sendToLangfuse && !QUICK) {
    try {
      const { getLangfuseClient, flushTraces } = await import('../src/utils/tracer.js');
      const langfuse = getLangfuseClient();
      const goldenDs = await langfuse.api.dataset.get('golden-dataset');
      const runName = [activeModel, commit, new Date().toISOString().slice(0, 16)].filter(Boolean).join(' ');
      const resultFor = (item) => trajectoryResults.find((r) => r.eval_id === item.metadata?.eval_id);
      const items = goldenDs.items.filter((item) => item.status !== 'ARCHIVED' && resultFor(item));

      if (items.length > 0) {
        await langfuse.api.experiment.run({
          name: 'Routing evaluation on the golden dataset',
          runName,
          metadata: { model: activeModel, commit },
          data: items,
          task: async (item) => ({ predicted_domains: resultFor(item).predicted_domains }),
          evaluators: [async ({ metadata }) => {
            const res = resultFor({ metadata });
            return [
              { name: 'domain_accuracy', value: res.is_exact_match ? 1 : 0, comment: res.is_exact_match ? 'Exact match' : 'Domain mismatch' },
              { name: 'tool_grounded', value: res.predictedToolGrounded ? 1 : 0, comment: res.predictedToolGrounded ? 'Tool grounded' : 'Unbounded' },
            ];
          }],
        });
        await flushTraces();
        console.log(`🚀 Synced ${items.length} items to Langfuse Dataset Run: '${runName}'!`);
      }
    } catch (err) {
      console.warn('⚠️ Langfuse dataset run linking notice:', err.message);
    }
  }

  if (!allPassed) {
    console.error('\n❌ Evaluation failed success gate SLAs!');
    process.exitCode = 1;
  } else {
    console.log('\n✅ All evaluation success gates passed successfully!');
  }
}

runEvaluation();
