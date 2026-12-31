---
name: run-evaluations
description: Use when a change touches prompts, routing (llmRouter, agentService fast-path), agent tools, RAG retrieval or synthesis, or the golden dataset, and you need to check quality has not regressed.
---

# Run evaluations

Unit tests check code. Evaluations check model behaviour. Run the suite that matches what you changed.

## Prerequisites

- Ollama running at `http://localhost:11434` with the models in `backend/src/llm/models.js` pulled (`DEFAULT_CHAT_MODEL`, `DEFAULT_EMBEDDING_MODEL`).
- Postgres up (`docker compose up -d postgres redis`). Evals use `taskflow_eval` / `taskflow_ai_eval`, never runtime databases.

## Which suite

| You changed | Run (from `backend/`) |
|---|---|
| Routing, domain prompts, agent tools | `npm run eval:multi-agent` |
| RAG retrieval, HyDE, synthesis format | `npm run eval:rag` and `cd ../services/python-ai-service && uv run pytest tests/test_rag_eval.py` |
| Pre-LLM compression, fast-path | `npm run eval:pre-llm` |
| An agent's answer text (DORA, delivery, sprint, retro, people, SBI) | `node scripts/generate-judge-fixtures.mjs`, then `cd ../services/python-ai-service && uv run pytest tests/test_deepeval_agent_trajectories.py` |
| Integration agents, their search fields or read tools | `node evaluation/evaluators/integration-options-eval.js` (add `jira`, `github`, `notion`, `calendar` or `slack` for one) |
| Follow-up questions (`followUp.js`, `buildWithin`) | `npm run eval:follow-ups` (add `follow-up`, `new` or words of a question) |
| Questions in several steps (`steps.js`) | `npm run eval:steps steps` (without `steps` it also measures the router path) |
| Risk investigator, its playbooks or record facts | `npm run eval:risks` |
| Playbooks that are not about a risk (`pickPoints`) | `npm run eval:playbooks` (add a playbook name, then part of a case name) |
| Several of the above, or before a release | `npm run evaluate` |

The pre-push hook (`scripts/pre-push-eval.mjs`) runs the quick routing, integration, follow-up, multi-step, risk and playbook evaluations when the pushed files can change them.

## Reading results

- The runner prints pass/fail per gate. Gate thresholds are in `backend/evaluation/run-evaluation.js`. Do not lower a threshold to make a change pass.
- If a gate fails, compare against `main` on the same machine before concluding your change caused it. Local model runs vary.
- Put the before/after numbers for the gates you affected in the PR description.

## Judge tests

`tests/test_deepeval_agent_trajectories.py` grades answers the real agent tools produced on fixed sample data, saved in `tests/fixtures/agent_outputs.json` by `backend/scripts/generate-judge-fixtures.mjs`. Never edit the fixture file by hand; regenerate it and commit the diff.

## Changing the golden dataset

Edit `backend/evaluation/golden-dataset.json`. Every item must validate against `golden-dataset-schema.json`. Add items; do not delete failing ones to raise the score.
