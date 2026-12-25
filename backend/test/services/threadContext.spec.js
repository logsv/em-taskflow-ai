import { FLOW_CONTEXT, estimateTokens, standaloneSearchQuery, threadContextFor } from '../../src/services/threadContext.js';

const LONG = 'padding '.repeat(2000);
const THREAD = [
  { role: 'system', content: '[System Memory: Thread State] Engineer in focus: Alex Chen' },
  { role: 'user', content: 'What is our parental leave policy?' },
  { role: 'assistant', content: `Parental leave is 26 weeks. ${LONG}` },
  { role: 'user', content: 'Show DORA metrics for payments' },
  { role: 'assistant', content: `Lead time is 19.4 hours. ${LONG}` },
];

describe('threadContextFor', () => {
  it('keeps every flow within its own limit, with the person in focus and the last question', () => {
    for (const [flow, { tokens }] of Object.entries(FLOW_CONTEXT)) {
      const context = threadContextFor(flow, THREAD, 'and last month?');
      expect(estimateTokens(context)).withContext(flow).toBeLessThanOrEqual(tokens);
      expect(context).withContext(flow).toContain('Alex Chen');
      expect(context).withContext(flow).toContain('Show DORA metrics for payments');
    }
  });

  it('adds an older message only when it relates to the question', () => {
    expect(threadContextFor('direct', [...THREAD.slice(0, 4), { role: 'assistant', content: 'Done.' }], 'how long is parental leave?')).toContain('parental leave policy');
    expect(threadContextFor('direct', [...THREAD.slice(0, 4), { role: 'assistant', content: 'Done.' }], 'who is on call?')).not.toContain('parental leave policy');
  });

  it('never gives the summary agent earlier answers, whose figures may be old', () => {
    expect(threadContextFor('compose', THREAD, 'and now?')).not.toContain('19.4');
  });

  it('is empty for a new thread', () => {
    expect(threadContextFor('planner', [], 'hello')).toBe('');
    expect(threadContextFor('planner', undefined, 'hello')).toBe('');
  });
});

describe('standaloneSearchQuery', () => {
  it('searches a follow-up together with the question it continues', () => {
    expect(standaloneSearchQuery('what about contractors?', THREAD.slice(0, 3))).toBe('What is our parental leave policy? what about contractors?');
  });

  it('leaves any other question as written', () => {
    expect(standaloneSearchQuery('What is the travel policy?', THREAD)).toBe('What is the travel policy?');
    expect(standaloneSearchQuery('what about contractors?', [])).toBe('what about contractors?');
  });
});
