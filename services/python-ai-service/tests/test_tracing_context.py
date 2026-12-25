"""The backend's request and trace ID reach this service's logs and Langfuse spans."""

import json
import logging

import pytest
from fastapi.testclient import TestClient

from app.api import rest_router
from app.main import app
from app.telemetry import tracer
from app.telemetry.json_logger import JSONFormatter, request_context


class FakeLangfuse:
    def __init__(self):
        self.started, self.ended = [], []

    def span(self, **kwargs):
        self.started.append(kwargs)
        return self

    def end(self, **kwargs):
        self.ended.append(kwargs)


@pytest.fixture
def langfuse(monkeypatch):
    fake = FakeLangfuse()
    monkeypatch.setattr(tracer, "_langfuse_client", fake)
    return fake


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
    client.get("/api/v1/rag/documents", headers={"x-request-id": "req_1", "x-trace-id": "tr_1"})
    client.get("/api/v1/rag/documents")

    assert [s["trace_id"] for s in langfuse.started] == ["tr_1", None]
    assert (logged[0]["requestId"], logged[0]["traceId"]) == ("req_1", "tr_1")
    assert "requestId" not in logged[1]
    assert request_context.get() == {}


def test_failed_call_is_recorded_as_an_error_and_raised(langfuse):
    @tracer.trace_observation("search")
    def search(self, query):
        raise ValueError("no index")

    with pytest.raises(ValueError):
        search(None, "q")
    assert langfuse.ended[0]["level"] == "ERROR"
    assert langfuse.ended[0]["status_message"] == "no index"
