import {
  TOOL_RESULT_TTL_SECONDS,
  toolResultKey,
  saveToolResult,
  readToolResult,
  clearToolResults,
  setToolResultCacheClientForTests,
} from '../../src/cache/toolResultCache.js';
import { createDeterministicToolHarness } from '../../src/mcp/baseToolHarness.js';

/** In-memory ioredis stand-in that records the TTL of each SET. */
function fakeRedis() {
  const entries = new Map();
  const ttls = new Map();
  return {
    entries,
    ttls,
    get: async (key) => entries.get(key) ?? null,
    set: async (key, value, mode, ttl) => {
      entries.set(key, value);
      if (mode === 'EX') ttls.set(key, ttl);
      return 'OK';
    },
  };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('toolResultCache (Redis copy of live tool results, ADR-010)', () => {
  let redis;

  beforeEach(() => {
    redis = fakeRedis();
    setToolResultCacheClientForTests(redis);
  });

  afterEach(() => {
    setToolResultCacheClientForTests(undefined);
  });

  it('builds the same key for the same arguments in any order', () => {
    expect(toolResultKey('t', 'jira', { a: 1, b: { c: 2, d: 3 } })).toBe(toolResultKey('t', 'jira', { b: { d: 3, c: 2 }, a: 1 }));
    expect(toolResultKey('t', 'jira', { a: 1 })).not.toBe(toolResultKey('t', 'jira', { a: 2 }));
    expect(toolResultKey('t', 'jira', { a: 1 })).not.toBe(toolResultKey('t', 'github', { a: 1 }));
  });

  it('stores for 5 minutes', async () => {
    await saveToolResult('t', 'jira', { a: 1 }, { value: 1 });
    expect(redis.ttls.get(toolResultKey('t', 'jira', { a: 1 }))).toBe(TOOL_RESULT_TTL_SECONDS);
    expect(TOOL_RESULT_TTL_SECONDS).toBe(300);
  });

  it('reads back the stored data with the time it was cached', async () => {
    await saveToolResult('t', 'jira', { a: 1 }, { value: 1 });
    const entry = await readToolResult('t', 'jira', { a: 1 });
    expect(entry.data).toEqual({ value: 1 });
    expect(Date.parse(entry.cachedAt)).not.toBeNaN();
    expect(await readToolResult('t', 'jira', { a: 9 })).toBeNull();
  });

  it('clears the kept results and nothing else', async () => {
    await saveToolResult('t', 'jira', { a: 1 }, 1);
    await saveToolResult('record_store', 'notion', {}, 2);
    redis.entries.set('semcache:1', 'answer');
    redis.scan = async (cursor, match, pattern) => (cursor === '0' ? ['7', []] : ['0', [...redis.entries.keys()].filter((k) => k.startsWith(pattern.replace('*', '')))]);
    redis.del = async (...keys) => keys.forEach((k) => redis.entries.delete(k));
    expect(await clearToolResults()).toBeTrue();
    expect([...redis.entries.keys()]).toEqual(['semcache:1']);
  });

  it('says when the results could not be cleared', async () => {
    redis.scan = async () => { throw new Error('down'); };
    expect(await clearToolResults()).toBeFalse();
    setToolResultCacheClientForTests(null);
    expect(await clearToolResults()).toBeFalse();
  });

  it('treats Redis failures as a miss instead of throwing', async () => {
    setToolResultCacheClientForTests({ get: async () => { throw new Error('down'); }, set: async () => { throw new Error('down'); } });
    expect(await saveToolResult('t', 'jira', {}, { v: 1 })).toBeFalse();
    expect(await readToolResult('t', 'jira', {})).toBeNull();
  });

  it('is off when Redis is unavailable', async () => {
    setToolResultCacheClientForTests(null);
    expect(await saveToolResult('t', 'jira', {}, { v: 1 })).toBeFalse();
    expect(await readToolResult('t', 'jira', {})).toBeNull();
  });

  describe('in the tool harness', () => {
    const harness = ({ live, local = async () => ({ data_source: 'none', data_availability: 'live_data_unavailable' }) }) => createDeterministicToolHarness({
      name: 'cache_tier_test',
      description: 'cache tier test',
      mcpExecutors: { jira: live },
      dbCacheFallback: local,
      computeMath: async (results) => ({ value: results.jira.data?.value ?? null, tier: results.jira.tierUsed, summary: 'Result.' }),
    });

    it('saves a usable live result and serves it when the next live call fails', async () => {
      let up = true;
      const tool = harness({ live: async () => (up ? { value: 7, data_source: 'jira_live_mcp' } : null) });
      const first = await tool.invoke({ sources: ['jira'] });
      expect(first.data.tier).toBe('TIER_1_MCP');
      await flush();
      expect(redis.entries.size).toBe(1);

      up = false;
      const second = await tool.invoke({ sources: ['jira'] });
      expect(second.data.value).toBe(7);
      expect(second.data.tier).toBe('TIER_3_REDIS_CACHE');
      expect(second.provenance[0]).toEqual(jasmine.objectContaining({ mode: 'snapshot', dataSource: 'redis_cache' }));
      expect(second.data.summary).toContain('From the cached live result of');
      expect(second.staleDataWarning).toBeTrue();
      expect(second.outcome).toBe('degraded');
    });

    it('does not cache an empty or unavailable live answer', async () => {
      const tool = harness({ live: async () => ({ data_source: 'none', data_availability: 'not_configured' }) });
      await tool.invoke({ sources: ['jira'] });
      await flush();
      expect(redis.entries.size).toBe(0);
    });

    it('falls through to the local fallback when there is no cached result', async () => {
      const local = jasmine.createSpy('local').and.resolveTo({ data_source: 'none', data_availability: 'live_data_unavailable' });
      const tool = harness({ live: async () => null, local });
      const res = await tool.invoke({ sources: ['jira'] });
      expect(local).toHaveBeenCalled();
      expect(res.data.value).toBeNull();
      expect(res.provenance[0].mode).toBe('none');
    });
  });
});
