import { investigateRisk, MAX_LOOKUPS } from '../../src/agent/riskInvestigator.js';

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
