# 3-Phase Evaluation Framework

EM TaskFlow AI implements an enterprise evaluation framework to continuously benchmark multi-agent routing precision, RAG retrieval faithfulness, and LLM output quality against the local chat model (`backend/src/llm/models.js`) across **schema-validated Golden Dataset test cases** and **5 EM Tau-Bench user personas**.

---

## 🏗️ 3-Phase Architecture

```
                           [ Golden Dataset Repository ]
                              (golden-dataset.json)     
                                        │
             ┌──────────────────────────┼──────────────────────────┐
             ▼                          ▼                          ▼
   [ Node.js Strategy Runner ]  [ Python RAG Evaluator ]  [ LLM-as-a-Judge Factory ]
   ├── MultiAgentTrajectory    ├── ContextPrecision       ├── G-Eval Chain-of-Thought
   ├── RAGPipelineStrategy     ├── ContextRecall          ├── Pairwise Arena Dual-Pass
   ├── ContextualResolution    ├── HyDE Synergy Lift      ├── Tau-Bench (5 Personas)
   └── PreLLMProcessorChain    └── DeepEval Trajectories  └── Fact-Matrix Retention
             │                          │                          │
             └──────────────────────────┼──────────────────────────┘
                                        ▼
                         [ SLA Success Gate Enforcement ]
                         ├── Domain Selection Accuracy (>=90%)
                         ├── Unwanted RAG Rate (<=5%)
                         ├── Tool Grounded Rate (>=95%)
                         ├── Fast-Path Latency (<300ms)
                         └── 1-Tool Constraint Adherence (100%)
                                        │
             ┌──────────────────────────┴──────────────────────────┐
             ▼                                                     ▼
  [ Local Git Pre-Push Hook ]                              [ Shadow Telemetry Worker ]
  (.githooks/pre-push)                                     (5% trace sampling to Langfuse)
```

---

## ⚡ Execution Commands

```bash
# From the repository root
npm run eval:enterprise      # golden dataset, DeepEval and Ragas
npm run eval:deepeval        # answer quality, graded by the local model
npm run eval:ragas           # document search quality
npm run eval:promptfoo       # prompt matrix (shares results with Promptfoo Cloud)

# From backend/
npm run evaluate             # full golden dataset with the pass/fail gates
npm run eval:risks           # risk investigator: right cause, or "cause not found"
node evaluation/evaluators/integration-options-eval.js   # do the integration agents pick the right read?
```

---

## 🪝 Before a push

A Git hook runs a quick routing check when the pushed commits change routing: the router, prompts, model gateway, follow-up handling or the golden evaluation itself. Any other push is not delayed. Turn it on once per clone:

```bash
git config core.hooksPath .githooks
```

| Command | Effect |
|---|---|
| `git push` | Quick check of about 20 golden cases, only when routing files changed |
| `EVAL=full git push` | Every golden case, recorded in Langfuse |
| `EVAL=skip git push` | No check |

The push stops when a score is below its target or Ollama is not running. The check tests the files in your folder, including uncommitted edits. The files that count as routing are listed in `scripts/pre-push-eval.mjs`.
