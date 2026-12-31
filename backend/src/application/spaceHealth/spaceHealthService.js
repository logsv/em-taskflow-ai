/**
 * Health of a Jira space: read live, counted in code, with a few records named by the
 * investigator. Read-only, and nothing is stored.
 */
import settingsService from '../../services/settingsService.js';
import { jiraClient } from '../../integrations/clients/JiraClient.js';
import { pickPoints } from '../../agent/riskInvestigator.js';
import { jiraHealth } from '../../domain/spaceHealth.js';
import { AppError } from '../../core/errors.js';
import { recordHandledError, swallow } from '../../core/safe.js';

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
    jiraClient.searchOpenIssues(),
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
