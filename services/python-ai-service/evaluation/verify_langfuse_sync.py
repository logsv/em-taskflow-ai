"""
Sends one test trace with a score to Langfuse, to check the keys and the host.
Run with LANGFUSE_EVALS=true: it is stored under environment `evaluation`.
"""

import logging
import sys

from dotenv import load_dotenv

# Load local environment
load_dotenv()

from evaluation.langfuse_scores import send_evaluation_scores

logging.basicConfig(level=logging.INFO)

if __name__ == "__main__":
    sent = send_evaluation_scores("test_evaluation_sync", {"sync_check": 1.0}, comment="Automated verification test score")
    if not sent:
        logging.error("Nothing was sent: check LANGFUSE_EVALS=true, the Langfuse keys and LANGFUSE_HOST")
    sys.exit(0 if sent else 1)
