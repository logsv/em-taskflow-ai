"""Axiom log shipping in app/telemetry/json_logger.py."""

import json
import logging

import httpx

from app.telemetry.json_logger import AxiomHandler, setup_json_logging


def _logger(handler):
    logger = logging.getLogger("test.axiom")
    logger.handlers = [handler]
    logger.propagate = False
    logger.setLevel(logging.INFO)
    return logger


def test_ships_redacted_events_to_the_dataset():
    requests = []

    def respond(request):
        requests.append(request)
        return httpx.Response(200, json={})

    handler = AxiomHandler("test-token", "test-dataset", transport=httpx.MockTransport(respond))
    _logger(handler).info(
        "Really? GET https://example.com/a?code=secret failed", extra={"details": {"ip": "10.0.0.1", "api_key": "s", "count": 2}}
    )
    handler.close()

    assert str(requests[0].url) == "https://api.axiom.co/v1/datasets/test-dataset/ingest"
    assert requests[0].headers["Authorization"] == "Bearer test-token"
    [event] = json.loads(requests[0].content)
    assert event["message"] == "Really? GET https://example.com/a failed"
    assert event["details"]["count"] == 2
    assert "ip" not in event["details"]
    assert "api_key" not in event["details"]
    assert "_time" in event


def test_outage_is_reported_once_and_never_raised(capsys):
    def refuse(request):
        raise httpx.ConnectError("refused")

    handler = AxiomHandler("test-token", "test-dataset", edge="eu.example", transport=httpx.MockTransport(refuse))
    handler.BATCH_SIZE = 1
    logger = _logger(handler)
    logger.info("one")
    logger.info("two")
    handler.close()

    assert capsys.readouterr().err.count("Axiom log shipping failed") == 1


def test_shipping_is_off_without_a_token(monkeypatch):
    monkeypatch.delenv("AXIOM_TOKEN", raising=False)
    monkeypatch.setenv("AXIOM_DATASET", "test-dataset")
    root = logging.getLogger()
    before, level = root.handlers[:], root.level
    try:
        setup_json_logging()
        assert not any(isinstance(h, AxiomHandler) for h in root.handlers)
    finally:
        root.handlers, root.level = before, level
