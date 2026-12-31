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
npm run eval:follow-ups      # does a follow-up stay on the records of the last answer?
npm run eval:steps           # questions in several steps, compared with the router path
npm run eval:risks           # risk investigator: right cause, or "cause not found"
npm run eval:playbooks       # the other playbooks: right records, no judgement, no guesses
node evaluation/evaluators/integration-options-eval.js   # do the integration agents pick the right read?
```

---

## 🪝 Before a push

A Git hook runs the evaluations that the pushed commits can affect. Any other push is not delayed.

| Evaluation | Runs when you change |
|---|---|
| Routing, about 20 golden cases | the router, follow-up handling or the golden evaluation |
| Integration agents | the integration agents, their search fields or read tools |
| Follow-up questions | the follow-up rules, chat context or integration agents |
| Multi-step questions | the step plan or the integration agents |
| Risk investigator | the investigator or the risk rules |
| Other playbooks | the investigator or the records a playbook gets |
| All of them | the prompts or the model gateway |

Turn it on once per clone:

```bash
git config core.hooksPath .githooks
```

| Command | Effect |
|---|---|
| `git push` | The evaluations above, only when their files changed |
| `EVAL=full git push` | All of them, with every golden case, recorded in Langfuse |
| `EVAL=skip git push` | No check |

The push stops when an evaluation does not pass or Ollama is not running. The check tests the files in your folder, including uncommitted edits. The files that count are listed in `scripts/pre-push-eval.mjs`.
