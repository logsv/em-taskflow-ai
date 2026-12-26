"""The backend's request and trace ID reach this service's logs and Langfuse spans."""

import json
import logging

import pytest
from fastapi.testclient import TestClient
from langfuse import Langfuse
from langfuse._client.resource_manager import LangfuseResourceManager
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

from app.api import rest_router
from app.main import app
from app.telemetry import tracer
from app.telemetry.json_logger import JSONFormatter, request_context
from evaluation.langfuse_scores import send_evaluation_scores


TRACE_ID = "0123456789abcdef" + "fedcba9876543210"


@pytest.fixture
def langfuse(monkeypatch):
    """A real Langfuse client that keeps its spans in memory instead of sending them."""
    exporter = InMemorySpanExporter()
    client = Langfuse(
        public_key="pk-test",
        secret_key="sk-test",
        base_url="http://127.0.0.1:9",
        tracer_provider=TracerProvider(),
        span_exporter=exporter,
        mask=lambda data, **_: tracer.mask_for_langfuse(data),
    )
    monkeypatch.setattr(tracer, "_langfuse_client", client)
    monkeypatch.setattr(client, "create_score", lambda **score: client.scores.append(score), raising=False)
    client.scores = []

    def spans():
        client._resources.tracer_provider.force_flush()
        return exporter.get_finished_spans()

    client.spans = spans
    yield client
    LangfuseResourceManager.reset()


def test_request_ids_reach_spans_and_logs(monkeypatch, langfuse):
    logged = []

    class Service:
        @tracer.trace_observation("list_documents")
        def list_documents(self):
            record = logging.LogRecord("t", logging.INFO, "f", 1, "listing", None, None)
            logged.append(json.loads(JSONFormatter().format(record)))
            return []

    monkeypatch.setattr(rest_router, "db_service", Service())
    client = TestClient(app)
    client.get("/api/v1/rag/documents", headers={"x-request-id": "req_1", "x-trace-id": TRACE_ID})
    client.get("/api/v1/rag/documents")

    # The second call has no trace, so it leaves no step behind.
    (span,) = langfuse.spans()
    assert format(span.context.trace_id, "032x") == TRACE_ID
    assert format(span.parent.span_id, "016x") == TRACE_ID[16:]
    assert "langfuse.internal.is_app_root" not in span.attributes
    assert (logged[0]["requestId"], logged[0]["traceId"]) == ("req_1", TRACE_ID)
    assert "requestId" not in logged[1]
    assert request_context.get() == {}


def test_failed_call_is_recorded_as_an_error_and_raised(langfuse):
    @tracer.trace_observation("search")
    def search(self, query):
        raise ValueError("no index for ann@example.com")

    token = request_context.set({"traceId": TRACE_ID})
    try:
        with pytest.raises(ValueError):
            search(None, "notes from ann@example.com password=hunter2")
    finally:
        request_context.reset(token)
    (span,) = langfuse.spans()
    assert span.attributes["langfuse.observation.level"] == "ERROR"
    assert span.attributes["langfuse.observation.status_message"] == "no index for [email]"
    assert "ann@example.com" not in span.to_json()
    assert "hunter2" not in span.to_json()


def test_document_ingestion_is_a_trace_of_its_own(langfuse):
    tracer.log_rag_activity_telemetry("embed", "notes.pdf", 12.0, scores={"chunks": 3})
    (span,) = langfuse.spans()
    assert span.name == "temporal_rag_embed"
    assert span.parent is None
    assert span.attributes["user.id"] == "temporal_rag_worker"
    assert langfuse.scores[0]["name"] == "chunks"
    assert langfuse.scores[0]["trace_id"] == format(span.context.trace_id, "032x")


def test_evaluations_reach_langfuse_only_when_asked_for(monkeypatch, langfuse):
    monkeypatch.delenv("LANGFUSE_EVALS", raising=False)
    assert send_evaluation_scores("run", {"faithfulness": 0.5}) is False
    assert langfuse.spans() == ()

    monkeypatch.setenv("LANGFUSE_EVALS", "true")
    assert send_evaluation_scores("run", {"faithfulness": 0.5, "status": "ok", "recall": None}) is True
    (span,) = langfuse.spans()
    assert span.attributes["langfuse.environment"] == "evaluation"
    assert [(s["name"], s["value"]) for s in langfuse.scores] == [("faithfulness", 0.5)]
