---
name: add-risk-playbook
description: Use when adding a new kind of delivery risk for the audit to find, or changing how an existing risk (stalled pull request, blocked ticket, sprint at risk) is found, investigated or worded.
---

# Add or change a kind of risk

Read ADR-017 in `docs/architecture/adrs.md` first. Rules in code decide what is a risk. The model only looks for the cause of one that was found, and a person approves every message.

## Steps

1. **Rule**: in `backend/src/domain/risks.js`, add a function that returns a `Risk` or `null` from live figures. Add its key to `RiskRule` and `RULE_TITLES`, and its sentence to `describeRisk`. Figures come from the record; never estimate one.
2. **Live read**: in `backend/src/services/riskRecords.js`, make `readRecord` return the risk (`null` once it is solved), the facts and the records it links to. A failed read must throw. It must never look like a solved risk.
3. **Find**: add it to the sources in `backend/src/temporal/riskActivities.js`. A source that could not be read is `null`, not an empty list.
4. **Playbook**: in `backend/src/agent/prompts.js`, add a few lines to `INVESTIGATION_PLAYBOOKS` under the same key: what to look at first, and what does not count as a cause.
5. **Clues**: in `backend/src/agent/riskInvestigator.js`, add the key to `HAS_CLUES`. Without a clue the model is not called and the result is "cause not found". If a fact only repeats the risk, leave it out in `withoutTheRisk`.
6. **Tests**: `backend/test/domain/risks.spec.js` (just below, at and above the limit) and `backend/test/agent/riskInvestigator.spec.js`.
7. **Eval cases**: in `backend/evaluation/evaluators/risk-investigation-eval.js`, add at least one case with a stated cause, one with missing data and one with a description that gives no reason.
8. **Docs**: the risk review section of `docs/autonomous-jobs/autonomous-audit-engine.md`.

Do not give the investigator a second tool or a tool that writes. New actions besides a Slack message need their own approval step.

## Verify

```bash
cd backend && npm test
cd backend && npm run eval:risks <rule>   # one kind of risk; needs Ollama
cd backend && npm run eval:risks          # all: the others must not get worse
```
