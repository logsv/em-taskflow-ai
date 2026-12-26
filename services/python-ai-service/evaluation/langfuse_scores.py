"""Optional export of evaluation scores to Langfuse.

Evaluations stay out of Langfuse: their results are in reports/evaluations. LANGFUSE_EVALS=true sends
them, labelled as environment `evaluation`.
"""

import logging
import os
from typing import Any, Dict, Optional

logger = logging.getLogger(__name__)


def send_evaluation_scores(name: str, scores: Dict[str, Any], metadata: Optional[Dict[str, Any]] = None, comment: Optional[str] = None) -> bool:
    """Record one evaluation run as a trace with its measured scores. Non-numeric scores are left out."""
    if os.getenv("LANGFUSE_EVALS", "").lower() != "true":
        return False
    measured = {k: float(v) for k, v in scores.items() if isinstance(v, (int, float)) and not isinstance(v, bool)}
    try:
        from app.telemetry.tracer import connect_langfuse, record_trace

        client = connect_langfuse()
        if not client or not measured:
            return False
        record_trace(client, name, scores=measured, metadata=metadata, comment=comment, environment="evaluation")
        client.flush()
        logger.info(f"Sent {len(measured)} scores for '{name}' to Langfuse")
        return True
    except Exception as e:
        logger.warning(f"Langfuse sync skipped for '{name}': {e}")
        return False
