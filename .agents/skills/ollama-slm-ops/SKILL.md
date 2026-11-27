---
name: ollama-slm-ops
description: Local Ollama inference for EM TaskFlow AI - the qwen3:8b-q8_0 chat model and nomic-embed-text embeddings, model configuration, parameters and the no-cloud-key policy. Use when installing or changing models, when Ollama is unreachable or slow, or when tuning model parameters.
---

# Ollama SLM & Model Operations Skill

Use this skill when configuring, testing, or troubleshooting local Ollama Small Language Models (`qwen3:8b-q8_0`, `nomic-embed-text`), zero-cloud key policies, and model parameters.

---

## 📌 Architecture Overview

1. **Local Ollama Inference Engine**:
   - URL: `http://localhost:11434` (or `http://host.docker.internal:11434` in Docker).
   - Default Models: `qwen3:8b-q8_0` (Reasoning, Agent Supervisor & Evaluations) and `nomic-embed-text` (RAG Vector Embeddings).
   - Model names live in one place per service: `backend/src/llm/models.js` and `services/python-ai-service/app/model_config.py` (override with `LLM_DEFAULT_MODEL` / `RAG_EMBEDDING_MODEL`). Install them with `scripts/setup-ollama-models.sh`, which removes old models only after both pulls succeed.
   - Zero Cloud Key Requirement: External cloud providers disabled (`LLM_GOOGLE_ENABLED: false`, `LLM_OPENAI_ENABLED: false`).

2. **Fast-Path & Router Parameters**:
   - Model parameter tuning (temperature default 0.2, context window length `num_ctx`, top_k) initialized via `src/llm/index.js` and persisted in `app_settings`.
   - **Database Persistence**: Model parameters and provider configurations in `app_settings` must never be dropped or cleared.

---

## 🧪 Verification Commands

### Test Local Ollama Connection & Loaded Models
```bash
curl -s http://localhost:11434/api/tags
```

### Test Direct Model Generation
```bash
curl -X POST http://localhost:11434/api/generate -d '{"model": "qwen3:8b-q8_0", "prompt": "hi", "stream": false}'
```

### Run Full Backend Test Suite (0 failures)
```bash
cd backend
npm test
```
