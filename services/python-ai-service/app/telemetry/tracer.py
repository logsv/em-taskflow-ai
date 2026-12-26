"""
Non-blocking Dual Telemetry Module (Langfuse & Arize Phoenix / OpenInference) for Python AI Service
Enforces Rule 2 (Zero-Downtime Telemetry): Tracing failures never crash API requests or add blocking latency.
"""

import os
import re
import json
import logging
import threading
import time
import httpx
from functools import wraps
from typing import Dict, Any, Optional
from app.telemetry.json_logger import redact, request_context
from app.telemetry.safe import log_handled

logger = logging.getLogger(__name__)

LANGFUSE_ENABLED = os.getenv("LANGFUSE_ENABLED", "true").lower() in ("true", "1")
LANGFUSE_PUBLIC_KEY = os.getenv("LANGFUSE_PUBLIC_KEY", "")
LANGFUSE_SECRET_KEY = os.getenv("LANGFUSE_SECRET_KEY", "")
LANGFUSE_HOST = os.getenv("LANGFUSE_HOST") or "https://us.cloud.langfuse.com"

PHOENIX_ENABLED = os.getenv("PHOENIX_ENABLED", "true").lower() in ("true", "1")
PHOENIX_COLLECTOR_ENDPOINT = os.getenv("PHOENIX_COLLECTOR_ENDPOINT", "http://phoenix:6006/v1/traces")

otel_tracer = None

# 1. Langfuse client, connected in the background and retried, because the app also runs offline.
LANGFUSE_RETRY_SECONDS = 60
_langfuse_client = None
_langfuse_next_try = 0.0
_EMAIL = re.compile(r"[\w.%+-]+@[\w-]+(?:\.[\w-]+)+")
# "password=..." and the like, typed into a message.
_LABELLED_SECRET = re.compile(r"\b(password|passwd|pwd|secret|token|api[ _-]?key)(\s*[=:]\s*)[^\s\"',;]+", re.IGNORECASE)


def mask_for_langfuse(data):
    """Copy of a value without credentials and email addresses."""
    if isinstance(data, dict):
        return {k: mask_for_langfuse(v) for k, v in redact(data).items()}
    if isinstance(data, (list, tuple)):
        return [mask_for_langfuse(v) for v in data]
    if isinstance(data, str):
        return _LABELLED_SECRET.sub(r"\1\2***", _EMAIL.sub("[email]", redact(data)))
    return data


def connect_langfuse():
    """Connect now, waiting for the health check. Returns the client, or None when that is not possible."""
    global _langfuse_client
    if _langfuse_client or not _langfuse_configured():
        return _langfuse_client
    try:
        httpx.get(f"{LANGFUSE_HOST}/api/public/health", timeout=5.0).raise_for_status()
        from langfuse import Langfuse
        from opentelemetry.sdk.trace import TracerProvider

        _langfuse_client = Langfuse(
            public_key=LANGFUSE_PUBLIC_KEY,
            secret_key=LANGFUSE_SECRET_KEY,
            base_url=LANGFUSE_HOST,
            mask=lambda data, **_: mask_for_langfuse(data),
            # Its own provider: Phoenix and OTEL_ENABLED spans are not for Langfuse.
            tracer_provider=TracerProvider(),
        )
        logger.info(f"Langfuse tracing initialized (Host: {LANGFUSE_HOST})")
    except Exception as e:
        logger.info(f"Langfuse unavailable at {LANGFUSE_HOST} ({e}); tracing is off until it responds")
    return _langfuse_client


def _langfuse_configured() -> bool:
    return bool(LANGFUSE_ENABLED and LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY)


def get_langfuse_client():
    """The Langfuse client, or None while it is not configured or not reachable. Never blocks."""
    global _langfuse_next_try
    if _langfuse_configured() and _langfuse_client is None and time.monotonic() >= _langfuse_next_try:
        _langfuse_next_try = time.monotonic() + LANGFUSE_RETRY_SECONDS
        threading.Thread(target=connect_langfuse, name="langfuse-connect", daemon=True).start()
    return _langfuse_client


get_langfuse_client()


def start_step(client, trace_id: str, name: str, step_input: Dict[str, Any]):
    """Start a step inside the backend's trace, whose ID ends with the ID of its root span."""
    from opentelemetry import baggage, context, trace

    parent = trace.SpanContext(int(trace_id, 16), int(trace_id[16:], 16), is_remote=True, trace_flags=trace.TraceFlags(1))
    # The baggage tells the SDK that this trace already has a root elsewhere.
    parent_context = baggage.set_baggage("langfuse_trace_id", trace_id, trace.set_span_in_context(trace.NonRecordingSpan(parent), context.Context()))
    token = context.attach(parent_context)
    try:
        return client.start_observation(name=name, input=step_input)
    finally:
        context.detach(token)


def record_trace(client, name: str, scores=None, metadata=None, comment=None, **attributes):
    """Record finished work as a trace of its own. `attributes` are the SDK's (user_id, tags, environment)."""
    from langfuse import propagate_attributes
    from opentelemetry import context

    token = context.attach(context.Context())
    try:
        with propagate_attributes(trace_name=name, **attributes):
            span = client.start_observation(name=name, metadata=metadata)
            span.end()
            for score_name, value in (scores or {}).items():
                span.score_trace(name=score_name, value=float(value), comment=comment)
    finally:
        context.detach(token)


# 2. Initialize OpenTelemetry Tracer for OpenInference / Arize Phoenix if available
if PHOENIX_ENABLED:
    try:
        from opentelemetry import trace
        from opentelemetry.sdk.trace import TracerProvider
        from opentelemetry.sdk.resources import Resource

        resource = Resource.create({"service.name": "python-ai-service", "project.name": "emtaskflow"})
        provider = TracerProvider(resource=resource)
        trace.set_tracer_provider(provider)
        otel_tracer = trace.get_tracer("python-ai-service.retriever", "1.0.0")
        logger.info(f"✅ OpenInference tracer initialized for Phoenix (Endpoint: {PHOENIX_COLLECTOR_ENDPOINT})")
    except Exception as e:
        logger.debug(f"OpenTelemetry initialization warning: {str(e)}")


def trace_observation(name: str):
    """
    Non-blocking dual decorator for tracing function execution, parameters, and duration
    across both Langfuse and Arize Phoenix (OpenInference).
    Fails safely without raising exceptions if telemetry fails.
    """
    def decorator(func):
        @wraps(func)
        def wrapper(*args, **kwargs):
            span = None
            otel_span = None

            # Start Langfuse span
            # Only inside a request: a step without its trace explains nothing.
            trace_id = request_context.get().get("traceId")
            langfuse_client = get_langfuse_client()
            if langfuse_client and trace_id:
                try:
                    # args[0] is the service object; file contents are not worth storing.
                    shown = [a for a in args[1:] if not isinstance(a, bytes)]
                    span = start_step(langfuse_client, trace_id, name, {"args": str(mask_for_langfuse(shown))[:2000], "kwargs": str(mask_for_langfuse(kwargs))[:2000]})
                except Exception as e:
                    logger.debug(f"Langfuse span start warning: {str(e)}")

            # Start OpenInference span for Phoenix
            if otel_tracer:
                try:
                    span_kind = "RETRIEVER" if any(k in name.lower() for k in ["search", "rerank", "extract", "chunk"]) else "CHAIN"
                    input_val = str(args[1]) if len(args) > 1 else str(kwargs.get("query_text") or kwargs.get("query") or args[:1])
                    otel_span = otel_tracer.start_span(
                        name,
                        attributes={
                            "openinference.span.kind": span_kind,
                            "input.value": input_val,
                        },
                    )
                except Exception as exc:
                    log_handled("app.telemetry.tracer.wrapper", exc)

            try:
                result = func(*args, **kwargs)

                # End Langfuse span
                if span:
                    try:
                        count = {"count": len(result)} if isinstance(result, list) else {}
                        span.update(output={"success": True, **count})
                        span.end()
                    except Exception as exc:
                        log_handled("app.telemetry.tracer.wrapper", exc)

                # End OpenTelemetry span
                if otel_span:
                    try:
                        out_val = f"Returned {len(result)} items" if isinstance(result, list) else "Success"
                        otel_span.set_attribute("output.value", out_val)
                        otel_span.end()
                    except Exception as exc:
                        log_handled("app.telemetry.tracer.wrapper", exc)

                return result
            except Exception as err:
                if span:
                    try:
                        span.update(output={"success": False}, level="ERROR", status_message=mask_for_langfuse(str(err)))
                        span.end()
                    except Exception as exc:
                        log_handled("app.telemetry.tracer.wrapper", exc)

                if otel_span:
                    try:
                        otel_span.set_attribute("error", True)
                        otel_span.set_attribute("output.value", str(err))
                        otel_span.end()
                    except Exception as exc:
                        log_handled("app.telemetry.tracer.wrapper", exc)

                raise err
        return wrapper
    return decorator


def log_rag_activity_telemetry(
    activity_name: str,
    filename: str,
    duration_ms: float,
    metadata: Optional[Dict[str, Any]] = None,
    scores: Optional[Dict[str, float]] = None,
    status: str = "completed",
):
    """
    Non-blocking telemetry logger for Temporal RAG ingestion activities.
    Logs trace spans and metrics to Langfuse and Arize Phoenix without blocking workflow execution.
    """
    meta = metadata or {}
    meta["duration_ms"] = duration_ms
    meta["status"] = status
    meta["filename"] = filename

    # 1. Langfuse Trace & Scores
    langfuse_client = get_langfuse_client()
    if langfuse_client:
        try:
            record_trace(
                langfuse_client,
                f"temporal_rag_{activity_name}",
                scores=scores,
                metadata=meta,
                comment="RAG activity metric",
                user_id="temporal_rag_worker",
                tags=["temporal", "rag_ingest", filename.split(".")[-1].lower() if "." in filename else "doc"],
            )
            langfuse_client.flush()
        except Exception as e:
            logger.debug(f"Langfuse RAG activity telemetry warning: {str(e)}")

    # 2. OpenTelemetry Span for Arize Phoenix
    if otel_tracer:
        try:
            span = otel_tracer.start_span(
                f"temporal.rag.{activity_name}",
                attributes={
                    "openinference.span.kind": "RETRIEVER",
                    "rag.filename": filename,
                    "rag.duration_ms": duration_ms,
                    "rag.status": status,
                },
            )
            span.end()
        except Exception as exc:
            log_handled("app.telemetry.tracer.log_rag_activity_telemetry", exc)


