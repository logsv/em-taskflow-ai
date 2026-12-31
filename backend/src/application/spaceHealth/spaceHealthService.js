/**
 * Health of a Jira space or a Notion section: read live, counted in code, with a few records named by the
 * investigator. Read-only, and nothing is stored.
 */
import settingsService from '../../services/settingsService.js';
import { jiraClient } from '../../integrations/clients/JiraClient.js';
import { notionClient } from '../../integrations/clients/NotionClient.js';
import { pickPoints } from '../../agent/riskInvestigator.js';
import { notionTitle } from '../../domain/myDay.js';
import { jiraHealth, notionHealth } from '../../domain/spaceHealth.js';
import { AppError } from '../../core/errors.js';
import { recordHandledError, swallow } from '../../core/safe.js';

/** A failed read stops the check: no counts are better than wrong ones. */
const unavailable = (message) => (cause) => { throw new AppError('INTEGRATION_UNAVAILABLE', message, { cause }); };

/** The records that matter most, or null when the model gave no answer. The counts stand without them. */
async function mainPoints(playbook, { checked, problems, records }, transport) {
  const counts = problems.map((p) => `${p.label}: ${p.count ?? 'not checked'}`).join('. ');
  try {
    // The records hold no links, so there is nothing more to read.
    return (await pickPoints({ playbook, subject: `${checked} open records were checked. ${counts}.`, records }, { transport })).points;
  } catch (err) {
    recordHandledError(`application.spaceHealth.${playbook}`, err);
    return null;
  }
}

/** @param {{ transport?: Function }} [deps] transport: test seam for the model */
export async function checkJiraSpace({ transport } = {}) {
  await settingsService.initialize();
  if (!(await jiraClient.isReadable())) throw new AppError('INTEGRATION_UNAVAILABLE', 'Jira is not connected.');
  const [read, estimated] = await Promise.all([
    jiraClient.searchOpenIssues().catch(unavailable('Jira did not return its open tickets.')),
    jiraClient.getEstimatedOpenKeys().catch(swallow('application.spaceHealth.estimates', null)),
  ]);
  const { records, ...health } = jiraHealth({ ...read, estimated });
  const { projectKey } = jiraClient.getCredentials();
  return {
    readAt: new Date().toISOString(),
    scope: projectKey ? `Jira project ${projectKey}` : 'All Jira projects this app can see. Set a project key in Admin to check one',
    ...health,
    points: await mainPoints('jira_space', { ...health, records }, transport),
    gaps: [
      ...(read.more ? [`Jira holds more open tickets than the ${read.issues.length} that were read, so the counts are too low.`] : []),
      ...(!read.more && !read.complete ? ['Jira did not confirm that these are all open tickets.'] : []),
      ...(estimated ? [] : ['Estimates were not checked: Jira did not show a field that holds them.']),
    ],
  };
}

const NOTION_ID = /^[0-9a-f]{8}-?(?:[0-9a-f]{4}-?){3}[0-9a-f]{12}$/i;
const notionMustBeConnected = async () => {
  await settingsService.initialize();
  if (!(await notionClient.isReadable())) throw new AppError('INTEGRATION_UNAVAILABLE', 'Notion is not connected.');
};

/** Pages to choose a section from. */
export async function findNotionPages(query) {
  await notionMustBeConnected();
  const { results } = await notionClient.search(String(query || '').trim(), { pageSize: 20, filter: { property: 'object', value: 'page' } }).catch(unavailable('Notion did not answer the search.'));
  return { pages: results.filter((r) => r.object === 'page').map((p) => ({ id: p.id, title: notionTitle(p) || 'Untitled' })) };
}

const list = (names) => names.map((n) => `"${n}"`).join(', ');

/**
 * @param {string} pageId the page at the top of the section
 * @param {{ transport?: Function }} [deps]
 */
export async function checkNotionSection(pageId, { transport } = {}) {
  if (!NOTION_ID.test(String(pageId || ''))) throw new AppError('VALIDATION', 'Choose a Notion page.');
  await notionMustBeConnected();
  const section = await notionClient.readSection(pageId).catch(unavailable('Notion did not return this page.'));
  const { records, ...health } = notionHealth(section);
  const withoutColumn = (field) => section.tasks.filter((t) => t[field] === undefined).length;
  return {
    readAt: new Date().toISOString(),
    scope: `"${section.title}" with what is under it: ${section.pages.length} pages and ${section.tasks.length} open tasks`,
    ...health,
    points: await mainPoints('notion_section', { ...health, records }, transport),
    gaps: [
      ...(section.unread.length ? [`Could not be read: ${list(section.unread)}.`] : []),
      ...(section.notReached ? [`The section is larger than one check reads: ${section.notReached} more pages or databases were found and not opened.`] : []),
      ...(section.partialDatabases.length ? [`Not all rows were read: ${list(section.partialDatabases)}.`] : []),
      ...(section.otherDatabases.length ? [`Not counted as tasks, because there is no status column: ${list(section.otherDatabases)}.`] : []),
      ...(withoutColumn('hasOwner') ? [`${withoutColumn('hasOwner')} tasks are in databases without a person column, so their owner was not checked.`] : []),
      ...(withoutColumn('due') ? [`${withoutColumn('due')} tasks are in databases without a due date column, so they were not checked for being overdue.`] : []),
      ...(section.firstViewOnly ? ['Rows that a database\'s first view hides were not read.'] : []),
      ...(section.nested ? ['Pages inside toggles and columns were not opened.'] : []),
      'Pages that are not shared with this app cannot be seen. For rows of a database, the last edit is not checked.',
    ],
  };
}
