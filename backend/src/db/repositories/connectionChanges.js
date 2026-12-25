/**
 * Tells other processes (API, worker) that stored credentials changed, over PostgreSQL NOTIFY.
 * The payload names what changed and never carries a secret.
 */
import crypto from 'crypto';
import { Client } from 'pg';
import { getDatabaseConfig } from '../../config.js';
import { recordHandledError } from '../../core/safe.js';

const CHANNEL = 'credential_changes';
const RECONNECT_MS = 5000;
const PROCESS_ID = crypto.randomUUID();

/** Key used for the app_settings rows; integration_credentials rows use their provider name. */
export const SETTINGS_KEY = 'app_settings';

/** On a transaction client the message is sent only when the transaction commits. */
export async function notifyCredentialChange(executor, key, from = PROCESS_ID) {
  await executor.query('SELECT pg_notify($1, $2)', [CHANNEL, JSON.stringify({ key, from })]);
}

/**
 * Listen on one dedicated connection and reconnect when it drops. `onConnect` runs after every
 * (re)connect, because changes made while not listening were missed.
 * @param {{ onChange: (key: string) => any, onConnect: () => any }} handlers
 * @returns {() => Promise<void>} stop
 */
export function listenForCredentialChanges({ onChange, onConnect }) {
  let stopped = false;
  let client = null;
  let timer = null;
  const run = (fn, ...args) => Promise.resolve().then(() => fn(...args))
    .catch((err) => recordHandledError('db.connectionChanges.handler', err));

  const connect = async () => {
    const current = new Client({ connectionString: getDatabaseConfig().url, keepAlive: true });
    client = current;
    let lost = false;
    const reconnect = (err) => {
      if (lost || stopped) return;
      lost = true;
      if (err) recordHandledError('db.connectionChanges.listen', err);
      current.end().catch((e) => recordHandledError('db.connectionChanges.close', e));
      timer = setTimeout(connect, RECONNECT_MS);
      timer.unref();
    };
    current.on('error', reconnect);
    current.on('end', () => reconnect());
    current.on('notification', ({ payload }) => {
      const { key, from } = JSON.parse(payload);
      if (from !== PROCESS_ID) run(onChange, key);
    });
    try {
      await current.connect();
      await current.query(`LISTEN ${CHANNEL}`);
      current.unref();
      await run(onConnect);
    } catch (err) {
      reconnect(err);
    }
  };
  connect();

  return async () => {
    stopped = true;
    clearTimeout(timer);
    await client.end();
  };
}
