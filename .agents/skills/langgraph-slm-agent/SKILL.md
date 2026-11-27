---
name: langgraph-slm-agent
description: How a chat request is routed in EM TaskFlow AI - fast-path classifier, LLM planner with schema-checked output, the capability pipeline (execute, verify, compose, abstain) and the LangGraph supervisor for integration-only plans. Use when changing or debugging routing, domain selection, planner prompts, router fallbacks, or supervisor and sub-agent tool calls.
---

# LangGraph SLM Agent & Supervisor Skill

Use this skill when developing, testing, or debugging LangGraph supervisor agents, router classifications, or sub-agent ReAct tools.

---

## 📌 Architecture Overview

Request flow (`backend/src/services/agentService.js`):

1. **Fast-Path Classifier** (`classifyFastPath` in `backend/src/agent/llmRouter.js`):
   - Answers greetings, code generation, arithmetic and attached-document questions directly, with no tools and no RAG.

2. **LLM Planner** (`getRouterChain()` in `llmRouter.js`):
   - One call through `backend/src/llm/gateway.js` with the `RouterPlanSchema` JSON schema (at most 4 domains), temperature 0.
   - Invalid output gets one repair turn; after that the rule-based plan (`getDeterministicFallbackPlan`) is used and the plan is marked `plan_source: rule_fallback`.

3. **Capability Pipeline** (`backend/src/pipeline/capabilityPipeline.js`) for the EM domains:
   - Execute: runs the domain tools from `backend/src/capabilities/registry.js` in parallel, each with a timeout.
   - Verify: every requested domain ran and returned data; failed or empty sources are listed by name.
   - Compose: the answer is built from the tool summaries only, so no LLM rewrites the figures. If nothing succeeded, it abstains.
   - `backend/src/pipeline/verifier.js` checks figures in any LLM-written answer against the evidence.

4. **LangGraph Supervisor** (`backend/src/agent/graph.js`):
   - Runs only for integration-only plans (`jira`, `github`, `notion`, `calendar`, `slack`).
   - **Tool Bounding Rule**: each worker agent gets at most 1 tool per call, to keep tool-call accuracy above 95% on the local model.

---

## 🧪 Verification Commands

### Test Fast-Path & Router Classification
```bash
cd backend
node -e "import('./src/agent/llmRouter.js').then(async (m) => { console.log('Fast-Path:', m.classifyFastPath('hello')); console.log('Router:', await m.getRouterChain().invoke({ query: 'my PRs' })); });"
```

### Run Full Test Suite (0 failures)
```bash
cd backend
npm test
```
