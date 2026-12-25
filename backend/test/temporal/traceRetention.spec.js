import { purgeExpiredTracesActivity } from '../../src/temporal/activities.js';

describe('Trace retention activity (trace-retention-schedule)', () => {
  const env = { LANGFUSE_DATABASE_URL: 'postgresql://test' };
  const fakeClient = (failOn) => {
    const queries = [];
    return {
      queries,
      connect: async () => {},
      end: jasmine.createSpy('end').and.resolveTo(),
      query: async (sql, params) => {
        if (failOn && sql.includes(failOn)) throw new Error('DB failure');
        queries.push({ sql, params });
        return { rowCount: 4 };
      },
    };
  };

  it('deletes traces older than 5 days by default, after the rows that belong to them', async () => {
    const client = fakeClient();
    const result = await purgeExpiredTracesActivity({ env, createClient: () => client });

    const deletes = client.queries.filter((q) => q.sql.startsWith('DELETE'));
    expect(deletes.map((q) => q.sql.split(' ')[2])).toEqual(['observation_media', 'trace_media', 'scores', 'observations', 'traces']);
    expect(deletes.every((q) => q.params[0] === 5)).toBeTrue();
    expect(client.queries.at(-1).sql).toBe('COMMIT');
    expect(result).toEqual({ purgedTraces: 4 });
  });

  it('is off without a Langfuse database', async () => {
    const createClient = jasmine.createSpy('createClient');
    expect(await purgeExpiredTracesActivity({ env: {}, createClient })).toEqual({ purgedTraces: 0, disabled: true });
    expect(createClient).not.toHaveBeenCalled();
  });

  it('deletes nothing when the retention period is not valid', async () => {
    const createClient = jasmine.createSpy('createClient');
    for (const days of ['0', '-1', 'abc']) {
      const result = await purgeExpiredTracesActivity({ env: { ...env, LANGFUSE_RETENTION_DAYS: days }, createClient });
      expect(result.error).toContain('LANGFUSE_RETENTION_DAYS');
    }
    expect(createClient).not.toHaveBeenCalled();
  });

  it('does not commit after an error, closes the connection and reports it', async () => {
    const client = fakeClient('DELETE FROM observations');
    const result = await purgeExpiredTracesActivity({ env, createClient: () => client });
    expect(client.queries.some((q) => q.sql === 'COMMIT')).toBeFalse();
    expect(client.end).toHaveBeenCalled();
    expect(result).toEqual({ purgedTraces: 0, error: 'DB failure' });
  });
});
