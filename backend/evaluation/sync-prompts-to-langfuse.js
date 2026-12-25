import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import { Langfuse } from 'langfuse';
import { PROMPTS } from '../src/agent/prompts.js';

dotenv.config();

/**
 * Publishes the prompts the app runs to Langfuse, as its `production` version. A new version is
 * created only when the text changed. Used by `npm run eval:sync-prompts` and the Admin button.
 * @returns {Promise<{success: boolean, message?: string, published?: string[], error?: string}>}
 */
export async function syncPromptsToLangfuse({ langfuse } = {}) {
  let client = langfuse;
  if (!client) {
    const { LANGFUSE_PUBLIC_KEY: publicKey, LANGFUSE_SECRET_KEY: secretKey, LANGFUSE_HOST: baseUrl = 'http://localhost:3001' } = process.env;
    if (!publicKey || !secretKey) return { success: false, error: 'Langfuse credentials missing in environment' };
    client = new Langfuse({ publicKey, secretKey, baseUrl });
  }

  const published = [];
  const failures = [];
  for (const { name, text, fingerprint } of PROMPTS) {
    try {
      const { fetchResult, data } = await client.getPromptStateless(name, undefined, 'production', 0);
      if (fetchResult === 'success' && data.prompt === text && data.config?.fingerprint === fingerprint) continue;
      await client.createPrompt({ name, type: 'text', prompt: text, labels: ['production'], config: { fingerprint } });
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
