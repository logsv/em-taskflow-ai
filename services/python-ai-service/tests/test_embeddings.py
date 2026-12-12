"""POST /api/v1/embeddings: vectors from local Ollama, nothing stored."""

import httpx
from fastapi.testclient import TestClient

from app.main import app
from app.services import embeddings

client = TestClient(app)


class FakeResponse:
    def __init__(self, status_code, payload=None, text=""):
        self.status_code = status_code
        self._payload = payload or {}
        self.text = text

    def json(self):
        return self._payload


def test_returns_one_vector_per_text_from_ollama(monkeypatch):
    calls = []

    def fake_post(url, json, timeout):
        calls.append((url, json))
        return FakeResponse(200, {"embeddings": [[0.1, 0.2, 0.3] for _ in json["input"]]})

    monkeypatch.setattr(embeddings.httpx, "post", fake_post)
    monkeypatch.setenv("OLLAMA_BASE_URL", "http://ollama.test:11434/")

    response = client.post("/api/v1/embeddings", json={"texts": ["Alex wants to lead the API redesign", "x" * 5000]})

    assert response.status_code == 200
    data = response.json()
    assert data["dimensions"] == 3
    assert len(data["embeddings"]) == 2
    assert calls[0][0] == "http://ollama.test:11434/api/embed"
    assert len(calls[0][1]["input"][1]) == embeddings.MAX_CHARS


def test_reports_503_when_ollama_is_unreachable(monkeypatch):
    def fake_post(url, json, timeout):
        raise httpx.ConnectError("connection refused")

    monkeypatch.setattr(embeddings.httpx, "post", fake_post)

    response = client.post("/api/v1/embeddings", json={"texts": ["hello"]})

    assert response.status_code == 503
    assert "unreachable" in response.json()["detail"]


def test_reports_503_when_ollama_returns_no_usable_embeddings(monkeypatch):
    monkeypatch.setattr(embeddings.httpx, "post", lambda url, json, timeout: FakeResponse(200, {"embeddings": []}))

    assert client.post("/api/v1/embeddings", json={"texts": ["hello"]}).status_code == 503


def test_rejects_an_empty_or_oversized_batch():
    assert client.post("/api/v1/embeddings", json={"texts": []}).status_code == 422
    too_many = ["t"] * (embeddings.MAX_TEXTS + 1)
    assert client.post("/api/v1/embeddings", json={"texts": too_many}).status_code == 422
