import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import { LangfuseClient } from '@langfuse/client';
import { PROMPTS } from '../src/agent/prompts.js';
import { resolveLangfuseBaseUrl } from '../src/utils/tracer.js';

dotenv.config();

/**
 * Publishes the prompts the app runs to Langfuse, as its `production` version. A new version is
 * created only when the text changed. Used by `npm run eval:sync-prompts` and the Admin button.
 * @returns {Promise<{success: boolean, message?: string, published?: string[], error?: string}>}
 */
export async function syncPromptsToLangfuse({ langfuse } = {}) {
  let client = langfuse;
  if (!client) {
    const { LANGFUSE_PUBLIC_KEY: publicKey, LANGFUSE_SECRET_KEY: secretKey } = process.env;
    if (!publicKey || !secretKey) return { success: false, error: 'Langfuse credentials missing in environment' };
    client = new LangfuseClient({ publicKey, secretKey, baseUrl: resolveLangfuseBaseUrl() });
  }

  const published = [];
  const failures = [];
  for (const { name, text, fingerprint } of PROMPTS) {
    try {
      const current = await client.api.prompts.get(name, { label: 'production' }).catch((err) => {
        if (err.statusCode === 404) return null;
        throw err;
      });
      if (current?.prompt === text && current.config?.fingerprint === fingerprint) continue;
      await client.prompt.create({ name, type: 'text', prompt: text, labels: ['production'], config: { fingerprint } });
      published.push(name);
    } catch (err) {
      failures.push(`${name} failed: ${err.message}`);
    }
  }
  const unchanged = PROMPTS.length - published.length - failures.length;
  return {
    success: failures.length === 0,
    message: [`${published.length} prompts published, ${unchanged} unchanged`, ...failures].join('; '),
    published,
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const result = await syncPromptsToLangfuse();
  console.log(result.error || result.message);
  process.exit(result.success ? 0 : 1);
}
