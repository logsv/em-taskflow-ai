/**
 * A 1-on-1 brief: code reads the person's work live, the investigator picks what matters most.
 * Nothing is stored or sent. A source that was not read is named, so a short brief is not
 * mistaken for "all clear".
 */
import { findMember, readFinished, readPerson } from './personService.js';
import { readRecord } from '../../services/riskRecords.js';
import { pickPoints } from '../../agent/riskInvestigator.js';
import { briefRecords, finishedSince } from '../../domain/oneOnOnePrep.js';
import { AppError } from '../../core/errors.js';

const DAY_MS = 86400000;

/**
 * @param {string} id roster id
 * @param {{ transport?: Function }} [deps] transport: test seam for the model
 * @throws NOT_FOUND for someone who is not on the roster, and when the model cannot be reached
 */
export async function prepareBrief(id, { transport } = {}) {
  const person = await readPerson(id);
  if (person.person.isOwner) throw new AppError('VALIDATION', 'This is you, so there is no 1-on-1 to prepare.');
  const { oneOnOnes } = person;
  const since = finishedSince(oneOnOnes.lastAt);
  const finished = await readFinished(await findMember(id), since);
  const records = briefRecords({
    tickets: person.tickets.items, pullRequests: person.pullRequests.items, actions: person.actions.items,
    finished: { tickets: finished.tickets.items, pullRequests: finished.pullRequests.items },
  });
  const { points, unread } = await pickPoints({
    playbook: 'one_on_one',
    subject: oneOnOnes.lastAt ? `The last 1-on-1 was ${Math.floor((Date.now() - Date.parse(oneOnOnes.lastAt)) / DAY_MS)} days ago.` : 'The date of the last 1-on-1 is not known.',
    records,
  }, { readRecord, transport });
  return {
    readAt: new Date().toISOString(),
    // "action 1" is a name for the model only.
    points: points.map((p) => ({ ...p, label: p.id.startsWith('action ') ? records.find((r) => r.id === p.id).facts.title : p.id })),
    considered: records.length,
    unread,
    lastOneOnOne: { status: oneOnOnes.status, at: oneOnOnes.lastAt || null },
    since,
    finished,
    notChecked: [
      ['Open tickets', person.tickets], ['Open pull requests', person.pullRequests], ['Action items', person.actions],
      ['1-on-1 dates', oneOnOnes], ['Finished tickets', finished.tickets], ['Merged pull requests', finished.pullRequests],
    ].filter(([, source]) => source.status !== 'ok').map(([name]) => name),
  };
}
