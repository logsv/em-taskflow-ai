import { purgeInactiveSessionsActivity } from '../../src/temporal/activities.js';

describe('Session cleanup activity (session-cleanup-schedule)', () => {
  it('purges inactive sessions using the configured TTL and batch size', async () => {
    const db = { purgeInactiveSessions: jasmine.createSpy('purgeInactiveSessions').and.resolveTo({ purgedSessions: 3 }) };
    const result = await purgeInactiveSessionsActivity({ db, cfg: { inactivityTtlDays: 7, cleanupBatchSize: 500, cleanupEnabled: true } });
    expect(db.purgeInactiveSessions).toHaveBeenCalledWith(7, 500);
    expect(result).toEqual({ purgedSessions: 3 });
  });

  it('skips cleanup when it is disabled', async () => {
    const db = { purgeInactiveSessions: jasmine.createSpy('purgeInactiveSessions') };
    const result = await purgeInactiveSessionsActivity({ db, cfg: { inactivityTtlDays: 7, cleanupBatchSize: 500, cleanupEnabled: false } });
    expect(db.purgeInactiveSessions).not.toHaveBeenCalled();
    expect(result).toEqual({ purgedSessions: 0, disabled: true });
  });

  it('reports a database error instead of throwing', async () => {
    const db = { purgeInactiveSessions: jasmine.createSpy('purgeInactiveSessions').and.rejectWith(new Error('DB failure')) };
    const result = await purgeInactiveSessionsActivity({ db, cfg: { inactivityTtlDays: 7, cleanupBatchSize: 500, cleanupEnabled: true } });
    expect(result).toEqual({ purgedSessions: 0, error: 'DB failure' });
  });

  it('uses the sessions config when none is passed', async () => {
    const db = { purgeInactiveSessions: jasmine.createSpy('purgeInactiveSessions').and.resolveTo({ purgedSessions: 0 }) };
    await purgeInactiveSessionsActivity({ db });
    expect(db.purgeInactiveSessions).toHaveBeenCalledWith(jasmine.any(Number), jasmine.any(Number));
  });
});
