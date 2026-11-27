---
name: enterprise-evaluation-framework-ops
description: Evaluation framework for EM TaskFlow AI - golden dataset, Node strategy evaluators and success gates (npm run evaluate), DeepEval judge tests on generated agent fixtures, Ragas, Promptfoo, and the pre-push hook. Use when running or fixing evaluations, a failing gate, judge tests, the golden dataset or the pre-push hook.
---

# Enterprise Evaluation Framework Operational Skill

Use this skill when running, extending, calibrating, or debugging the 3-Phase Enterprise Evaluation Framework in EM TaskFlow AI.

---

## 🏗️ Architecture Overview

The Enterprise Evaluation Framework provides deterministic, automated SLA testing across Node.js backend routing, Python AI RAG retrieval, and LLM-as-a-Judge model output alignment using **100% Local LLM Inference (`qwen3:8b-q8_0`)**.

```
                           [ Golden Dataset Repository ]
                           (golden-dataset.json & schema)
                                        │
             ┌──────────────────────────┼──────────────────────────┐
             ▼                          ▼                          ▼
   [ Node.js Strategy Runner ]  [ Python RAG Evaluator ]  [ LLM-as-a-Judge Factory ]
   ├── MultiAgentTrajectory    ├── ContextPrecision       ├── G-Eval Chain-of-Thought
   ├── RAGPipelineStrategy     ├── ContextRecall          ├── Pairwise Arena Dual-Pass
   └── PreLLMProcessorChain    └── HyDE Synergy Lift      └── CoT Reasoning Alignment
             │                          │                          │
             └──────────────────────────┼──────────────────────────┘
                                        ▼
                         [ SLA Success Gate Enforcement ]
                         ├── Domain Selection Accuracy (>=90%)
                         ├── Unwanted RAG Rate (<=5%)
                         ├── Tool Grounded Rate (>=95%)
                         └── Fast-Path Latency (<300ms)
                                        │
             ┌──────────────────────────┴──────────────────────────┐
             ▼                                                     ▼
  [ Local Git Pre-Push Hook ]                              [ Shadow Telemetry Worker ]
  (.git/hooks/pre-push)                                    (5% trace sampling to langfuse_db)
```

---

## 🛠️ Key Components & File Locations

1. **Golden Dataset Repository (168 Items)**:
   - Schema: `backend/evaluation/golden-dataset-schema.json`
   - Dataset: `backend/evaluation/golden-dataset.json`
   - Domain Breakdown:
     - 10 EM Domain Micro-Agents (8–10 items each): `dora`, `delivery`, `sbi`, `people`, `sprint`, `retro`, `roadmap`, `okr`, `sop`, `critic`.
     - Multi-Turn Session Fact-Matrix & Memory (16 items): `EVAL-CONTEXT-001` to `016`.
     - Autonomous Health Audit & Slack Dispatch (6 items): `EVAL-AUDIT-001` to `006`.
     - RAG Document & SOP Synthesis (12 items): `EVAL-RAG-001` to `012`.
     - Fast-Path Zero-Tool BFCL Gates (12 items): `EVAL-BFCL-001` to `012`.
     - Guardrails & Provenance (6 items): `EVAL-GUARD-001` to `006`.
     - Complex Cross-Domain Workflows (8 items): `EVAL-COMP-001` to `008`.
2. **Node.js Composite Strategy Evaluator**:
   - Strategy Runner: `backend/evaluation/run-evaluation.js`
   - Evaluator Strategies: `backend/evaluation/evaluators/`
     - `multi-agent-eval.js` (MultiAgentTrajectoryStrategy: precision, recall, 1-tool constraint)
     - `rag-eval.js` (RAGPipelineStrategy: single-pass markdown structure & citations)
     - `pre-llm-eval.js` (PreLLMProcessorChain: fast-path <300ms SLA & summary compression)
     - `context-eval.js` (ContextualResolutionStrategy: coreference & session Fact-Matrix recall)
3. **Python AI RAG Evaluator, LLM Judges & Tau-Bench**:
   - Python Evaluator: `services/python-ai-service/evaluation/rag_evaluator.py`
   - LLM Judge Factory: `services/python-ai-service/evaluation/llm_judge.py`
   - EM Tau-Bench Personas: `services/python-ai-service/evaluation/em_tau_bench/user_simulator.py` (`RELEASE_MANAGER`, `ENGINEERING_DIRECTOR`, `GOVERNANCE_AUDITOR`, `TECH_LEAD_COACH`, `AUTONOMOUS_AUDIT_OPERATOR`)
   - Shadow Telemetry Worker: `services/python-ai-service/app/telemetry/shadow_evaluator.py`
   - DeepEval Answer Checks: `services/python-ai-service/tests/test_deepeval_agent_trajectories.py`. The judge grades
     real agent answers saved in `services/python-ai-service/tests/fixtures/agent_outputs.json`, never hand-written ones.
     After changing an agent's output, regenerate them with `cd backend && node scripts/generate-judge-fixtures.mjs`
     (runs the real DORA, delivery, sprint, retro, people and SBI tools on fixed sample data) and commit the diff.
   - Ragas Evaluator: `services/python-ai-service/evaluation/ragas_runner.py`
4. **Git Pre-Push Hook & CI Workflows**:
   - Local Hook: `.git/hooks/pre-push`
   - Path-Based CI Router: `.github/workflows/ci.yml`

---

## ⚡ Operational Commands

### 1. Run Complete Evaluation Suite
```bash
npm run eval:enterprise    # Runs Node evaluate, DeepEval and Ragas
```

### 2. Run Evaluation Sub-Suites
```bash
# DeepEval Agent Trajectory Tests (0 failures)
npm run eval:deepeval

# Ragas Hybrid RAG Evaluation (Faithfulness, Precision, Recall)
npm run eval:ragas


# Promptfoo Prompt Matrix & Red-Teaming (Port 15500 & Promptfoo Cloud)
npm run eval:promptfoo
npm run eval:promptfoo:view
```

### 3. Run Node.js Strategy Evaluators & Unit Tests
```bash
# Backend Jasmine Unit Tests (0 failures)
cd backend && npm test

# Node.js Evaluation Strategy Suite
cd backend && npm run evaluate

# Python Pytest Suite (0 failures)
cd services/python-ai-service && uv run pytest
```

### 4. Admin Portal Hub Links
- **Langfuse Unified Evaluation Dashboard**: `http://localhost:3001`
- **Promptfoo Matrix Server**: `http://localhost:15500` & `https://www.promptfoo.app` (Organization: `emtaskflow-ai`)
- **Adminer DB Explorer**: `http://localhost:8080`
- **Temporal Web UI**: `http://localhost:8233`

---

## 🔒 Verification & Quality Rules

1. **Rule of 100% Local Inference**:
   - All evaluation tasks (routing classification, HyDE expansion, single-pass RAG synthesis, G-Eval CoT scoring, and Pairwise Arena evaluation) must execute against local Ollama running `qwen3:8b-q8_0`.
2. **Rule of Non-Blocking Telemetry Scores**:
   - Evaluation metrics logged via `scoreTrace()` to `langfuse_db` (port 5433) must be wrapped in `try/catch` and execute asynchronously without blocking API request lifecycle or breaking build pipelines.
3. **Rule of Strict Gate SLA Compliance**:
   - Pull requests and pre-push operations require:
     - Domain Selection Accuracy $\ge 90\%$
     - Unwanted RAG Rate $\le 5\%$
     - Tool Grounded Rate $\ge 95\%$
     - Fast-Path SLA $< 300\text{ms}$
