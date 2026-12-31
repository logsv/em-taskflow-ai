import { investigateRisk, pickPoints, MAX_LOOKUPS } from '../../src/agent/riskInvestigator.js';

const risk = { rule: 'blocked_ticket', recordId: 'ENG-1', recordUrl: 'https://j/ENG-1', title: 'Checkout', figures: { reasons: ['Blocked: it waits on ENG-2.'] } };
const conclude = (over = {}) => ({ read_next: 'none', cause: 'ENG-2 has nobody assigned.', reason_stated: true, based_on: ['ENG-2'], next_step: 'Assign ENG-2.', ...over });
const lookUp = (id) => conclude({ read_next: id, cause: '', based_on: [], next_step: '' });

describe('Risk investigator', () => {
  let prompts;
  let schemas;
  const facts = { 'ENG-1': { links: ['ENG-2'] }, 'ENG-2': { links: ['ENG-3'], facts: { assignee: 'nobody' } }, 'ENG-3': { links: ['ENG-4'] }, 'ENG-4': { links: ['ENG-5'] }, 'ENG-5': { links: ['ENG-6'] } };
  const readRecord = async (id) => ({ record: { url: `https://j/${id}`, facts: { status: 'To Do' }, ...facts[id] } });
  const run = (steps, read = readRecord, theRisk = risk) => {
    prompts = [];
    schemas = [];
    return investigateRisk(theRisk, {
      readRecord: read,
      transport: async (_route, { messages, jsonSchema }) => {
        prompts.push(messages.map((m) => m.content).join('\n'));
        schemas.push(jsonSchema);
        return { content: JSON.stringify(steps[Math.min(prompts.length, steps.length) - 1]) };
      },
    });
  };

  it('reads the linked record it asked for and names it as evidence', async () => {
    const finding = await run([lookUp('ENG-2'), conclude()]);
    expect(finding).toEqual(jasmine.objectContaining({ causeFound: true, cause: 'ENG-2 has nobody assigned.', records: [{ id: 'ENG-2', url: 'https://j/ENG-2' }], nextStep: 'Assign ENG-2.', unread: [], modelCalls: 2 }));
    expect(prompts[1]).toContain('ENG-2: {"assignee":"nobody"}');
  });

  it('gives the model only the playbook that fits, and only linked records to choose from', async () => {
    await run([conclude({ based_on: ['ENG-1'] })]);
    expect(prompts[0]).toContain('Playbook: blocked ticket');
    expect(prompts[0]).not.toContain('Playbook: stalled pull request');
    expect(prompts[0]).not.toContain('Playbook: sprint at risk');
    expect(schemas[0].properties.read_next.enum).toEqual(['none', 'ENG-2']);
  });

  it('asks no model when the record holds nothing that could explain the risk', async () => {
    const bare = async () => ({ record: { url: null, facts: { status: 'Blocked', problems: ['Blocked: it is flagged.'], description: null }, links: [] } });
    expect(await run([conclude()], bare)).toEqual(jasmine.objectContaining({ causeFound: false, modelCalls: 0 }));
    expect(prompts).toEqual([]);
  });

  it('stops looking after the step limit', async () => {
    const finding = await run([lookUp('ENG-2'), lookUp('ENG-3'), lookUp('ENG-4'), conclude()]);
    expect(finding.modelCalls).toBe(MAX_LOOKUPS + 1);
    expect(schemas.at(-1).properties.read_next.enum).toEqual(['none']);
  });

  it('says that no cause was found when the conclusion has no record or a figure nobody read', async () => {
    const none = jasmine.objectContaining({ causeFound: false, cause: null, records: [], nextStep: null });
    expect(await run([conclude({ based_on: [] })])).toEqual(none);
    expect(await run([conclude({ reason_stated: false, based_on: ['ENG-1'] })])).toEqual(none);
    expect(await run([conclude({ based_on: ['ENG-1'], cause: 'It has waited 45 days.' })])).toEqual(none);
  });

  it('goes on without a linked record that cannot be read, but not without the risk itself', async () => {
    const failOn = (bad) => async (id) => { if (id === bad) throw new Error('502'); return readRecord(id); };
    const finding = await run([lookUp('ENG-2'), conclude({ cause: '', based_on: [] })], failOn('ENG-2'));
    expect(finding.unread).toEqual(['ENG-2']);
    expect(schemas[1].properties.read_next.enum).toEqual(['none']);
    await expectAsync(run([conclude()], failOn('ENG-1'))).toBeRejectedWithError('502');
  });
});

describe('Points for a review', () => {
  const records = [
    { id: 'ENG-1', url: 'https://j/ENG-1', facts: { problems: ['Blocked: it waits on ENG-2.'] }, links: ['ENG-2'] },
    { id: '#7', label: 'The cache', url: 'https://g/7', facts: { hours_open: 90 }, links: [] },
  ];
  const blocker = { record: { url: 'https://j/ENG-2', facts: { due: '2026-12-20' }, links: [] } };
  const run = (steps, readRecord = async () => blocker, given = records) => {
    const prompts = [];
    const schemas = [];
    return pickPoints({ playbook: 'one_on_one', subject: 'The last 1-on-1 was 6 days ago.', records: given }, {
      readRecord,
      transport: async (_route, { messages, jsonSchema }) => {
        prompts.push(messages.map((m) => m.content).join('\n'));
        schemas.push(jsonSchema);
        return { content: JSON.stringify(steps[prompts.length - 1]) };
      },
    }).then((result) => ({ ...result, prompts, schemas }));
  };
  const point = (record, text) => ({ record, text });

  it('links each point to its record, in the order of the records', async () => {
    const { points, prompts } = await run([{ read_next: 'none', points: [point('#7', 'Open for 90 hours.'), point('ENG-1', 'It waits on ENG-2.')] }]);
    expect(points).toEqual([{ id: 'ENG-1', label: 'ENG-1', url: 'https://j/ENG-1', text: 'It waits on ENG-2.' }, { id: '#7', label: 'The cache', url: 'https://g/7', text: 'Open for 90 hours.' }]);
    expect(prompts[0]).toContain('Playbook: work to talk about in a 1-on-1');
    expect(prompts[0]).not.toContain('Playbook: blocked ticket');
  });

  it('drops a point whose figure is in neither its record nor one it links to, and a second point on one record', async () => {
    const { points, dropped, schemas } = await run([
      { read_next: 'ENG-2', points: [] },
      { read_next: 'none', points: [point('ENG-1', 'ENG-2 was due 2026-12-20.'), point('ENG-1', 'It is blocked.'), point('#7', 'Due 2026-12-20.')] },
    ]);
    expect(points.map((p) => p.text)).toEqual(['ENG-2 was due 2026-12-20.']);
    expect(dropped).toBe(2);
    expect(schemas[1].properties.points.items.properties.record.enum).toEqual(['ENG-1', '#7']);
  });

  it('names a linked record that could not be read', async () => {
    const { points, unread } = await run([{ read_next: 'ENG-2', points: [] }, { read_next: 'none', points: [point('ENG-1', 'It waits on ENG-2.'), point('#7', 'Open for 90 hours.')] }], async () => { throw new Error('502'); });
    expect(unread).toEqual(['ENG-2']);
    expect(points.map((p) => p.id)).toEqual(['ENG-1', '#7']);
  });

  it('refuses a conclusion that leaves a record of a short list out, and asks for at most 5', async () => {
    await expectAsync(run([{ read_next: 'none', points: [point('#7', 'Open for 90 hours.')] }], async () => { throw new Error('502'); }, records.map((r) => ({ ...r, links: [] })))).toBeRejected();
    const many = Array.from({ length: 8 }, (_, i) => ({ id: `ENG-${i + 1}`, url: null, facts: {}, links: [] }));
    const { schemas } = await run([{ read_next: 'none', points: many.slice(0, 5).map((r) => point(r.id, 'It is open.')) }], undefined, many);
    expect(schemas[0].properties.points.minItems).toBe(5);
  });

  it('asks no model when there is nothing to pick from', async () => {
    expect(await run([], undefined, [])).toEqual(jasmine.objectContaining({ points: [], modelCalls: 0, prompts: [] }));
  });
});
