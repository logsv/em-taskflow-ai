"""
Non-blocking Dual Telemetry Module (Langfuse & Arize Phoenix / OpenInference) for Python AI Service
Enforces Rule 2 (Zero-Downtime Telemetry): Tracing failures never crash API requests or add blocking latency.
"""

import os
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
LANGFUSE_HOST = os.getenv("LANGFUSE_HOST", "http://langfuse:3000")

PHOENIX_ENABLED = os.getenv("PHOENIX_ENABLED", "true").lower() in ("true", "1")
PHOENIX_COLLECTOR_ENDPOINT = os.getenv("PHOENIX_COLLECTOR_ENDPOINT", "http://phoenix:6006/v1/traces")

otel_tracer = None

# 1. Langfuse client, connected in the background and retried, because Langfuse is optional and may
# start after this service.
LANGFUSE_RETRY_SECONDS = 60
_langfuse_client = None
_langfuse_next_try = 0.0


def _connect_langfuse():
    global _langfuse_client
    try:
        httpx.get(f"{LANGFUSE_HOST}/api/public/health", timeout=1.0).raise_for_status()
        from langfuse import Langfuse

        _langfuse_client = Langfuse(
            public_key=LANGFUSE_PUBLIC_KEY,
            secret_key=LANGFUSE_SECRET_KEY,
            host=LANGFUSE_HOST,
            mask=lambda data: redact(data),
        )
        logger.info(f"Langfuse tracing initialized (Host: {LANGFUSE_HOST})")
    except Exception as e:
        logger.info(f"Langfuse unavailable at {LANGFUSE_HOST} ({e}); tracing is off until it responds")


def get_langfuse_client():
    """The Langfuse client, or None while it is not configured or not reachable. Never blocks."""
    global _langfuse_next_try
    configured = LANGFUSE_ENABLED and LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY
    if configured and _langfuse_client is None and time.monotonic() >= _langfuse_next_try:
        _langfuse_next_try = time.monotonic() + LANGFUSE_RETRY_SECONDS
        threading.Thread(target=_connect_langfuse, name="langfuse-connect", daemon=True).start()
    return _langfuse_client


get_langfuse_client()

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
            langfuse_client = get_langfuse_client()
            if langfuse_client:
                try:
                    # args[0] is the service object; file contents are not worth storing.
                    shown = [a for a in args[1:] if not isinstance(a, bytes)]
                    span = langfuse_client.span(
                        name=name,
                        trace_id=request_context.get().get("traceId"),
                        input={"args": str(shown)[:2000], "kwargs": str(kwargs)[:2000]},
                    )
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
                        span.end(output={"success": True, **count})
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
                        span.end(output={"success": False}, level="ERROR", status_message=redact(str(err)))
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
            trace = langfuse_client.trace(
                name=f"temporal_rag_{activity_name}",
                user_id="temporal_rag_worker",
                metadata=meta,
                tags=["temporal", "rag_ingest", filename.split(".")[-1].lower() if "." in filename else "doc"],
            )
            if scores:
                for score_name, score_val in scores.items():
                    trace.score(
                        name=score_name,
                        value=float(score_val),
                        comment=f"RAG Activity Metric: {score_name}",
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


