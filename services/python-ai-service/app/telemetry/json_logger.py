import atexit
import json
import logging
import os
import queue
import re
import sys
import threading
import time
from contextvars import ContextVar
from datetime import datetime, timezone

import httpx


# IDs of the backend request being served ({"requestId", "traceId"}), set by the middleware in app/main.py.
request_context: ContextVar[dict] = ContextVar("request_context", default={})


class JSONFormatter(logging.Formatter):
    """Custom JSON Log Formatter for Python AI Microservice."""

    def format(self, record: logging.LogRecord) -> str:
        log_obj = {
            "timestamp": datetime.fromtimestamp(record.created, tz=timezone.utc).isoformat(),
            "level": record.levelname.lower(),
            "service": "em-taskflow-python-ai",
            "logger": record.name,
            "message": record.getMessage(),
            **request_context.get(),
        }
        if record.exc_info:
            log_obj["exception"] = self.formatException(record.exc_info)
        
        # Merge structured extra details
        details = {}
        if hasattr(record, "details") and isinstance(record.details, dict):
            details.update(record.details)
        if hasattr(record, "action"):
            details["action"] = record.action
        if hasattr(record, "module"):
            details["module"] = record.module
        if hasattr(record, "duration_ms"):
            details["duration_ms"] = record.duration_ms
        if details:
            log_obj["details"] = details

        return json.dumps(log_obj)


# Fields that must not leave the machine: client IPs and credentials.
_PRIVATE_KEYS = re.compile(
    r"^(ip|remoteAddress|auth|(access|refresh|id|bot)?[-_]?token)$|authorization|cookie|password|secret|api[-_]?key",
    re.IGNORECASE,
)

# Credentials written inside free text: Authorization values and well-known token formats.
_SECRET_TEXT = re.compile(
    r"\bBearer\s+[\w.~+/-]{16,}=*|\b(?:xa[ap]t|xox[abeprs]|gh[pousr]|github_pat|ntn|secret|sk|pk)[-_](?=[\w-]*\d)[\w-]{20,}"
)


def _strip_query_strings(text: str) -> str:
    """Drop the query string of every URL or path in a text (it can carry codes and search text)."""

    def strip(match: re.Match) -> str:
        token = match.group()
        slash = token.find("/")
        query = token.find("?", slash) if slash != -1 else -1
        return token if query == -1 else token[:query]

    return re.sub(r"[^\s\"'<>]+", strip, text)


def redact(value):
    """Copy of a log value that may leave the machine: no client IPs, credentials or query strings."""
    if isinstance(value, dict):
        return {k: redact(v) for k, v in value.items() if not _PRIVATE_KEYS.search(k)}
    if isinstance(value, list):
        return [redact(v) for v in value]
    return _SECRET_TEXT.sub("***", _strip_query_strings(value)) if isinstance(value, str) else value


class AxiomHandler(logging.Handler):
    """Ships redacted log events to Axiom from a background thread.

    Logging calls only enqueue, so a slow or unreachable Axiom never blocks or fails a request.
    When the queue is full, new events are dropped (they are still on stdout).
    """

    THREAD_NAME = "axiom-log-shipper"
    BATCH_SIZE = 500
    FLUSH_SECONDS = 1.0

    def __init__(self, token: str, dataset: str, edge: str | None = None, transport: httpx.BaseTransport | None = None):
        super().__init__()
        self.setFormatter(JSONFormatter())
        self._url = (
            f"https://{edge}/v1/ingest/{dataset}" if edge else f"https://api.axiom.co/v1/datasets/{dataset}/ingest"
        )
        self._client = httpx.Client(headers={"Authorization": f"Bearer {token}"}, timeout=5.0, transport=transport)
        self._queue: queue.Queue = queue.Queue(maxsize=10_000)
        self._failing = False
        self._thread = threading.Thread(target=self._run, name=self.THREAD_NAME, daemon=True)
        # httpx logs every request it makes; keep the shipper's own requests out of all handlers.
        logging.getLogger("httpx").addFilter(lambda record: record.threadName != self.THREAD_NAME)
        self._thread.start()
        atexit.register(self.close)

    def emit(self, record: logging.LogRecord):
        # Shipping the shipper's own logs would never end.
        if record.threadName == self.THREAD_NAME:
            return
        try:
            event = redact(json.loads(self.format(record)))
            event["_time"] = event.pop("timestamp")
            self._queue.put_nowait(event)
        except queue.Full:
            self._report("queue is full, dropping events")
        except Exception:
            self.handleError(record)

    def close(self):
        if self._thread.is_alive():
            try:
                self._queue.put_nowait(None)
                self._thread.join(timeout=6)
            except queue.Full:
                self._report("queue is full at shutdown, dropping events")
        super().close()

    def _run(self):
        running = True
        while running:
            batch = [self._queue.get()]
            deadline = time.monotonic() + self.FLUSH_SECONDS
            while batch[-1] is not None and len(batch) < self.BATCH_SIZE:
                try:
                    batch.append(self._queue.get(timeout=max(0.0, deadline - time.monotonic())))
                except queue.Empty:
                    break
            running = batch[-1] is not None
            events = [event for event in batch if event is not None]
            if events:
                self._send(events)

    def _send(self, events: list[dict]):
        try:
            self._client.post(self._url, json=events).raise_for_status()
            self._failing = False
        except Exception as exc:
            self._report(f"{type(exc).__name__}: {exc}")

    def _report(self, reason: str):
        """Write the first failure of an outage to stderr; logging it would feed this handler again."""
        if not self._failing:
            self._failing = True
            sys.stderr.write(json.dumps({"level": "warning", "message": "Axiom log shipping failed", "error": reason}) + "\n")


def setup_json_logging(level: int = logging.INFO):
    """Configures the root Python logger to output single-line JSON logs."""
    root_logger = logging.getLogger()
    root_logger.setLevel(level)
    
    # Remove existing default handlers
    for handler in root_logger.handlers[:]:
        root_logger.removeHandler(handler)
        
    handler = logging.StreamHandler()
    handler.setFormatter(JSONFormatter())
    root_logger.addHandler(handler)

    token, dataset = os.environ.get("AXIOM_TOKEN"), os.environ.get("AXIOM_DATASET")
    if token and dataset:
        root_logger.addHandler(AxiomHandler(token, dataset, os.environ.get("AXIOM_EDGE")))

    return root_logger



