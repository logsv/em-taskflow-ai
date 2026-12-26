import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import _ from 'lodash';
import { LangfuseClient } from '@langfuse/client';
import { resolveLangfuseBaseUrl } from '../src/utils/tracer.js';

dotenv.config();

const here = path.dirname(fileURLToPath(import.meta.url));

/** The files in Git are the master copy; Langfuse only shows them. */
const DATASETS = [
  {
    name: 'golden-dataset',
    description: 'Golden evaluation cases: routing, RAG, multi-turn context and no-tool questions.',
    toItem: (c) => ({
      key: c.eval_id,
      input: { query: c.user_query, conversation_history: c.conversation_history || [] },
      expectedOutput: {
        expected_domains: c.expected_domains || [],
        expected_tool_calls: c.expected_tool_calls || [],
        ground_truth_context: c.ground_truth_context || [],
        ...(c.ground_truth_answer ? { ground_truth_answer: c.ground_truth_answer } : {}),
      },
      metadata: {
        eval_id: c.eval_id,
        domain_category: c.domain_category,
        is_rag_appropriate: Boolean(c.is_rag_appropriate),
        success_criteria_gates: c.success_criteria_gates || {},
      },
    }),
  },
  {
    name: 'prompt-matrix-cases',
    description: 'Prompt matrix cases for the Temporal batch evaluations.',
    toItem: (c) => ({
      key: c.id,
      input: { prompt: c.prompt },
      expectedOutput: { domain: c.domain || '', expected_tool: c.expected_tool || '', must_contain: c.must_contain || [] },
      metadata: { case_id: c.id, domain: c.domain || '' },
    }),
  },
];

const FIELDS = ['input', 'expectedOutput', 'metadata'];

/** Makes one Langfuse dataset match `cases`: adds, updates in place, and archives what is gone. */
async function syncDataset(langfuse, { name, description, toItem }, cases) {
  await langfuse.api.datasets.create({ name, description });
  const existing = (await langfuse.dataset.get(name)).items;
  const byKey = new Map();
  for (const item of existing) {
    const key = item.metadata?.eval_id || item.metadata?.case_id;
    const known = byKey.get(key);
    if (key && (!known || (known.status === 'ARCHIVED' && item.status !== 'ARCHIVED'))) byKey.set(key, item);
  }

  const counts = { added: 0, updated: 0, unchanged: 0, archived: 0 };
  const kept = new Set();
  for (const testCase of cases) {
    const { key, ...content } = toItem(testCase);
    const current = byKey.get(key);
    if (current) kept.add(current.id);
    if (current && current.status !== 'ARCHIVED' && _.isEqual(_.pick(current, FIELDS), content)) {
      counts.unchanged += 1;
      continue;
    }
    await langfuse.dataset.createItem({ datasetName: name, id: current?.id || `${name}:${key}`, status: 'ACTIVE', ...content });
    counts[current ? 'updated' : 'added'] += 1;
  }
  for (const item of existing.filter((i) => i.status !== 'ARCHIVED' && !kept.has(i.id))) {
    await langfuse.dataset.createItem({ datasetName: name, id: item.id, status: 'ARCHIVED', ..._.pick(item, FIELDS) });
    counts.archived += 1;
  }
  return counts;
}

/**
 * Publishes the dataset files to Langfuse. Used by `npm run eval:sync-datasets` and the Admin button.
 * @returns {Promise<{success: boolean, message?: string, datasets?: object, error?: string}>}
 */
export async function syncDatasetsToLangfuse({ langfuse, datasets } = {}) {
  let client = langfuse;
  if (!client) {
    const { LANGFUSE_PUBLIC_KEY: publicKey, LANGFUSE_SECRET_KEY: secretKey } = process.env;
    if (!publicKey || !secretKey) return { success: false, error: 'Langfuse credentials missing in environment' };
    client = new LangfuseClient({ publicKey, secretKey, baseUrl: resolveLangfuseBaseUrl() });
  }

  const results = {};
  const failures = [];
  for (const dataset of DATASETS) {
    try {
      const cases = datasets?.[dataset.name] || JSON.parse(fs.readFileSync(path.join(here, `${dataset.name}.json`), 'utf8'));
      results[dataset.name] = await syncDataset(client, dataset, cases);
    } catch (err) {
      failures.push(`${dataset.name} failed: ${err.message}`);
    }
  }
  const done = Object.entries(results).map(([name, c]) => `${name}: ${c.added} added, ${c.updated} updated, ${c.archived} archived, ${c.unchanged} unchanged`);
  return { success: failures.length === 0, message: [...done, ...failures].join('; '), datasets: results };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const result = await syncDatasetsToLangfuse();
  console.log(result.error || result.message);
  process.exit(result.success ? 0 : 1);
}
