# backend/src/agent/AGENTS.md

10 domain tools (`dora`, `delivery`, `sbi`, `people`, `sprint`, `retro`, `roadmap`, `okr`, `sop`, `critic`), each in its own `<domain>Agent.js`. The planner in `llmRouter.js` picks domains; the tools run through `src/capabilities/registry.js` and `src/pipeline/`.

For integration-only plans (jira/github/notion/calendar/slack), `integrationReader.js` asks each planned system's own agent directly. These are 5 read-only agents in `integrationAgents.js` (ADR-012): one tool each, `<integration>_read`, which dispatches to an explicit allowlist of that integration's read tools. Never add a write tool to that allowlist; writes go through Temporal approval. Background: `docs/architecture/agents-and-tools.md`, ADR-002.

`followUp.js` keeps a follow-up on the records of the last answer (ADR-016); `steps.js` runs questions that need one system's result to ask the next (ADR-018). Both use the same 5 agents, and code carries the records, never the model. Changes need `npm run eval:follow-ups` or `npm run eval:steps`.

`riskInvestigator.js` is the one agent that decides its next read itself (ADR-017). The audit's risk review calls it, chat does not. Its tool is read-only and its playbooks are in `prompts.js`. Changes need `npm run eval:risks`.

## Pattern every domain tool follows (copy an existing one, e.g. `criticAgent.js`)

1. **One tool per domain and per agent.** Local 8B models lose tool-call accuracy with more tools. Never give an agent a second tool.
2. The tool is built with `createDeterministicToolHarness()` from `../mcp/baseToolHarness.js`:
   - `mcpExecutors` / `directApiExecutors`: live calls only, through `safeExecuteMCPTool()` or an integration client. No SQL here.
   - `dbCacheFallback`: runs only after the live call failed and the harness found no Redis copy (ADR-010). Return local app state (team roster, saved SBI records) or `{ data_source: 'none', data_availability: 'live_data_unavailable' }`. Never read snapshot tables (`github_issues`, `dora_snapshots`, `sprint_analytics`, `okr_tracker`).
   - `computeMath`: pure logic, no network or DB. Missing data stays `null` and shows as "not measured"; never a default figure (`|| 14.5`, `|| 2` days), canned text or made-up score. Only recommend what the data shows a need for.
3. Only an integration agent needs a model. It is built with `createMicroAgent()` from `baseAgent.js`. Never call `createAgent()` directly or write your own mock-LLM fallback.
4. Prompts live in `prompts.js`, not inline.
5. Resolve people and repos with `resolveMemberTarget()` / `resolveGithubTarget()`. Never hard-code a user, repo or ticket key.

## Summary agent (`summaryAgent.js`)

Not a domain agent: no tool, no router domain, not built with `createMicroAgent()`. It writes the final answer for tool-backed paths (`capability-pipeline`, `integration-agents`) from the domain drafts and tool data through `llmCall` (task `compose`). Every figure must appear in that evidence, or the draft is returned (ADR-011). Domain summaries are its input; keep them factual and complete rather than polished. Its prompt is `SUMMARY_AGENT_SYSTEM_PROMPT` in `prompts.js`.

## Adding, removing or renaming a domain

A domain key appears in several places that must stay in sync. Follow the `add-domain-agent` skill.

## Tests

After changing an agent's summary text, run `node scripts/generate-judge-fixtures.mjs` (from `backend/`) and commit the updated `services/python-ai-service/tests/fixtures/agent_outputs.json`; the DeepEval judge tests grade those real answers.

Agent specs live in `backend/test/agent/`. Routing changes must be covered in `llmRouter.spec.js` or `scalableRouting.spec.js`. Decide in code what code can decide. Do not shorten planner rules without the full eval: the examples and "do NOT add" notes hold the accuracy, and the reply's length, not the prompt's, sets the time.
Routing or prompt changes also need `npm run eval:multi-agent` (see the `run-evaluations` skill).
