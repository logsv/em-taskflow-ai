/**
 * Checks that the tools an answer used are the ones its plan asked for. Every tool belongs to one
 * domain: a capability tool to the domain it answers, `<integration>_read` to that integration.
 */
import { INTEGRATIONS, integrationToolName } from '../agent/integrationAgents.js';
import { CAPABILITIES } from '../capabilities/registry.js';

const DOMAIN_BY_TOOL = new Map([
  ...CAPABILITIES.flatMap(({ tools }) => tools.map(({ domain, tool }) => [tool.name, domain])),
  ...INTEGRATIONS.map((integration) => [integrationToolName(integration), integration]),
]);

/**
 * @param {string[]} plannedDomains
 * @param {string[]} toolsUsed
 * @returns {{ violations: string[], missingDomains: string[], unexpectedDomains: string[], invokedDomains: string[] }}
 */
export function checkToolPolicy(plannedDomains, toolsUsed) {
  const invokedDomains = [...new Set(toolsUsed.map((name) => DOMAIN_BY_TOOL.get(name)).filter(Boolean))];
  // Documents may answer an SOP question without its tool.
  const missingDomains = plannedDomains.filter((d) => !['rag', 'sop'].includes(d) && !invokedDomains.includes(d));
  const unexpectedDomains = invokedDomains.filter((d) => !plannedDomains.includes(d));
  const violations = [
    ...(invokedDomains.length === 0 ? ['required_tool_call_missing'] : []),
    ...(missingDomains.length ? [`missing_selected_domains:${missingDomains.join(',')}`] : []),
    ...(unexpectedDomains.length ? [`unexpected_domains:${unexpectedDomains.join(',')}`] : []),
  ];
  return { violations, missingDomains, unexpectedDomains, invokedDomains };
}
