---
name: add-domain-agent
description: Use when adding, renaming or removing an EM domain tool (dora, delivery, sbi, people, sprint, retro, roadmap, okr, sop, critic) or changing which domain a query routes to.
---

# Add or change a domain tool

A domain key is listed in several files. Missing one causes `unexpected_domains` policy violations or silent mis-routing. Read `backend/src/agent/AGENTS.md` first.

## Steps

1. **Agent file**: copy `backend/src/agent/criticAgent.js` to `backend/src/agent/<name>Agent.js`.
   - One tool, built with `createDeterministicToolHarness()` (`featureFlagKey: '<name>'`).
   - Export the tool. It needs no agent or prompt: the capability pipeline calls it.
2. **Register the key** in every one of these (run `grep -rn "critic" backend/src` to find each spot):
   - `backend/src/capabilities/registry.js`: add the tool to a capability (`domain`, `tool`, `input`)
   - `backend/src/agent/llmRouter.js`: `DOMAIN_PATTERNS` (keyword rules; the domain list comes from it)
   - `backend/src/agent/prompts.js`: one line in `ROUTER_SYSTEM_PROMPT`
   - `backend/src/config.js`: `ENABLE_<NAME>_AGENT` feature flag
   - `backend/src/application/chat/ChatApplicationService.js`: display label
   - `backend/src/scripts/promptfooServer.js`
3. **Tests**: add `backend/test/agent/<name>Agent.spec.js` (tool output, failed live read, disabled flag) and routing cases in `backend/test/agent/llmRouter.spec.js`.
4. **Eval data**: add 8–10 items for the domain to `backend/evaluation/golden-dataset.json` (it must validate against `golden-dataset-schema.json`).
5. **Verify**:
   ```bash
   cd backend && npm test
   cd backend && npm run eval:multi-agent   # needs Ollama; see run-evaluations skill
   ```
6. Add the domain to `docs/architecture/agents-and-tools.md` and the table in `docs/architecture/high-level-design.md`.

To **remove** or **rename** a domain, do the same list in reverse. `grep -rn "'<old>'" backend/src backend/test backend/evaluation` must come back empty.
