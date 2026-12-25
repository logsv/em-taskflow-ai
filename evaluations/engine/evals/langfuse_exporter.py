"""
Langfuse Score Exporter
Evaluations stay out of Langfuse: their results are in the reports. LANGFUSE_EVALS=true sends them,
labelled as environment `evaluation`.
"""

import os
import logging
from typing import Dict, Any

logger = logging.getLogger("langfuse_exporter")


def export_scores_to_langfuse(
    experiment_name: str,
    scores: Dict[str, float],
    metadata: Dict[str, Any] = None,
) -> bool:
    """Flushes measured evaluation scores into Langfuse; scores that are None are left out."""
    if os.getenv("LANGFUSE_EVALS", "").lower() != "true":
        return False
    scores = {name: value for name, value in scores.items() if value is not None}
    if not scores:
        return False
    try:
        from langfuse import Langfuse, propagate_attributes

        langfuse = Langfuse(
            public_key=os.getenv("LANGFUSE_PUBLIC_KEY"),
            secret_key=os.getenv("LANGFUSE_SECRET_KEY"),
            base_url=os.getenv("LANGFUSE_HOST") or "https://us.cloud.langfuse.com",
            environment="evaluation",
        )
        with propagate_attributes(trace_name=experiment_name, user_id="evaluation_engine"):
            span = langfuse.start_observation(name=experiment_name, metadata=metadata or {})
        span.end()
        for score_name, score_val in scores.items():
            span.score_trace(name=score_name, value=float(score_val), comment=f"Modular Evaluation Metric: {score_name}")

        langfuse.flush()
        logger.info(f"🚀 Sent {len(scores)} scores for '{experiment_name}' to Langfuse!")
        return True
    except Exception as e:
        logger.warning(f"⚠️ Langfuse score export skipped (non-blocking): {e}")
        return False
