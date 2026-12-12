"""Text embeddings from local Ollama, for callers that store vectors themselves.

The backend's episodic memory (ADR-014) keeps its vectors in taskflow_backend; this module only
computes them and writes nothing.
"""
import os
from typing import List

import httpx

from app.model_config import DEFAULT_EMBEDDING_MODEL

MAX_TEXTS = 32
MAX_CHARS = 2000


class EmbeddingUnavailable(Exception):
    """Ollama could not produce embeddings (down, model missing, or a malformed reply)."""


def ollama_base_url() -> str:
    return os.getenv("OLLAMA_BASE_URL", "http://localhost:11434").rstrip("/")


def embed_texts(texts: List[str], model: str = DEFAULT_EMBEDDING_MODEL, timeout: float = 20.0) -> List[List[float]]:
    """One embedding per text, in order. Texts are cut to MAX_CHARS. Raises EmbeddingUnavailable."""
    inputs = [str(t or "")[:MAX_CHARS] for t in texts]
    try:
        res = httpx.post(f"{ollama_base_url()}/api/embed", json={"model": model, "input": inputs}, timeout=timeout)
    except httpx.HTTPError as exc:
        raise EmbeddingUnavailable(f"Ollama unreachable: {exc}") from exc
    if res.status_code != 200:
        raise EmbeddingUnavailable(f"Ollama returned HTTP {res.status_code}: {res.text[:200]}")
    embeddings = res.json().get("embeddings")
    if not isinstance(embeddings, list) or len(embeddings) != len(inputs) or not all(isinstance(e, list) and e for e in embeddings):
        raise EmbeddingUnavailable("Ollama returned no usable embeddings")
    return embeddings
