"""
DeepEval checks on the answers the domain agents actually produce.

The answers are not written by hand. `backend/scripts/generate-judge-fixtures.mjs` runs the real
capability tools (DORA, delivery, sprint, retro, people, SBI) on fixed sample data and saves what
they return to `tests/fixtures/agent_outputs.json`. Re-run it after changing an agent:

    cd backend && node scripts/generate-judge-fixtures.mjs

A local LLM judge then grades those answers against what the current flow promises: figures come
from data, gaps are stated instead of filled, and coaching stays factual and blameless.
"""

import json
import re
from pathlib import Path

import pytest
from deepeval.test_case import LLMTestCase

try:
    from deepeval.test_case import LLMTestCaseParams
except ImportError:
    try:
        from deepeval.test_case import SingleTurnParams as LLMTestCaseParams
    except ImportError:
        class LLMTestCaseParams:  # type: ignore
            INPUT = "input"
            ACTUAL_OUTPUT = "actual_output"
            EXPECTED_OUTPUT = "expected_output"
            CONTEXT = "context"
            RETRIEVAL_CONTEXT = "retrieval_context"

from deepeval.metrics import GEval
from evaluation.deepeval_hermes import Hermes3Judge, is_ollama_reachable

FIXTURES_PATH = Path(__file__).parent / "fixtures" / "agent_outputs.json"
FIXTURES = json.loads(FIXTURES_PATH.read_text())

EXPECTED_CASES = {
    "dora_scorecard": "calculate_dora_metrics",
    "delivery_bottlenecks": "analyze_delivery_bottlenecks",
    "sprint_capacity": "calculate_sprint_plan",
    "sprint_capacity_with_velocity": "calculate_sprint_plan",
    "retro_synthesis": "generate_sprint_retro",
    "people_promotion_readiness": "analyze_personnel_growth",
    "sbi_debiasing": "format_sbi_feedback",
    "sbi_from_notes": "format_sbi_feedback",
}

needs_judge = pytest.mark.skipif(
    not is_ollama_reachable(), reason="LLM judge needs a reachable Ollama (OLLAMA_BASE_URL)"
)

_judge = None


def judge():
    global _judge
    if _judge is None:
        _judge = Hermes3Judge()
    return _judge


def case(case_id: str) -> LLMTestCase:
    fixture = FIXTURES[case_id]
    return LLMTestCase(input=fixture["input"], actual_output=fixture["actual_output"])


def grade(name: str, steps: list[str], test_case: LLMTestCase, threshold: float = 0.7) -> None:
    metric = GEval(
        name=name,
        evaluation_steps=steps,
        evaluation_params=[LLMTestCaseParams.INPUT, LLMTestCaseParams.ACTUAL_OUTPUT],
        model=judge(),
        threshold=threshold,
    )
    metric.measure(test_case)
    assert metric.is_successful(), f"{name} scored {metric.score:.2f} (< {threshold}): {metric.reason}"


# ---- Fixture checks (no judge needed) --------------------------------------------------------

def test_fixtures_come_from_the_current_agents():
    """Every graded answer exists and was produced by the tool the capability pipeline calls."""
    assert set(FIXTURES) == set(EXPECTED_CASES)
    for case_id, tool in EXPECTED_CASES.items():
        assert FIXTURES[case_id]["tool"] == tool, case_id
        assert FIXTURES[case_id]["input"].strip(), case_id
        assert len(FIXTURES[case_id]["actual_output"]) > 200, case_id


def test_fixtures_contain_no_invented_figures():
    """Values the agents used to make up must not reappear (missing data is 'not measured')."""
    delivery = FIXTURES["delivery_bottlenecks"]["actual_output"]
    assert "14.5" not in delivery and "47.9" not in delivery
    assert "not measured" in delivery

    for sbi_id in ("sbi_debiasing", "sbi_from_notes"):
        sbi = FIXTURES[sbi_id]["actual_output"]
        assert "Objectivity Score" not in sbi
        assert "1,200" not in sbi and "PR #402" not in sbi

    # The labels are only named in the bias check, never in the feedback itself.
    feedback = FIXTURES["sbi_debiasing"]["actual_output"].split("Bias Check")[0]
    assert not re.search(r"\b(lazy|careless)\b", feedback)


def test_sprint_commitment_needs_completed_sprint_velocity():
    """A commitment is recommended only from completed-sprint velocity; without it, it is unknown."""
    no_history = FIXTURES["sprint_capacity"]["actual_output"]
    assert "**Recommended Commitment**: **unknown**" in no_history

    with_velocity = FIXTURES["sprint_capacity_with_velocity"]["actual_output"]
    assert "**Recommended Commitment**: **unknown**" not in with_velocity
    assert "completed Jira sprint(s)" in with_velocity


# ---- LLM-judge checks ------------------------------------------------------------------------

@needs_judge
def test_deepeval_sbi_feedback_from_notes():
    grade(
        "SBI_From_Notes",
        [
            "Check that the output separates Situation, Behavior and Impact.",
            "Check that the situation, behavior and impact all come from the facts in the input, "
            "and that the output adds no events, numbers or consequences that the input does not state.",
            "Check that the behavior is an observable action, not a judgement of character.",
            "Check that the talking script speaks to the engineer directly and invites their view.",
        ],
        case("sbi_from_notes"),
    )


@needs_judge
def test_deepeval_sbi_debiasing_and_talking_script():
    grade(
        "SBI_DeBiasing",
        [
            "The input contains subjective labels such as 'lazy' and 'careless'. Check that the output "
            "does not present these labels as facts about the engineer.",
            "Check that the output asks the manager to replace each label with what they observed, "
            "instead of inventing a behavior to put in its place.",
            "Check that the output states which parts of the feedback are missing from the notes "
            "(for example the situation) rather than filling them in.",
            "Check that no talking script is drafted from the subjective labels.",
        ],
        case("sbi_debiasing"),
    )


@needs_judge
def test_deepeval_people_competency_radar_and_promotion_readiness():
    grade(
        "People_Growth_Readiness",
        [
            "Check that the output scores the engineer across 12 competency dimensions with current and target levels.",
            "Check that it gives a promotion readiness percentage and names the dimensions with significant gaps.",
            "Check that prerequisites are listed as still to be verified rather than claimed as met.",
            "Check that development horizons (3-6 months, 6-18 months, 1-3 years) are given and tied to the measured gaps.",
        ],
        case("people_promotion_readiness"),
    )


@needs_judge
def test_deepeval_delivery_bottlenecks_anti_blame():
    grade(
        "Delivery_AntiBlame",
        [
            "Check that the analysis focuses on structural flow issues (WIP over limit, blocked dependencies, "
            "overdue tickets) rather than blaming or ranking individual developers.",
            "Check that metrics without data (review latency, cycle time) are shown as 'not measured' "
            "instead of being given a number.",
            "Check that each recommendation follows from a problem shown in the data above it.",
        ],
        case("delivery_bottlenecks"),
    )


@needs_judge
def test_deepeval_zero_silent_failure_fallback_provenance():
    grade(
        "Data_Provenance",
        [
            # ADR-010: no PostgreSQL snapshots; a failed live read falls back to the Redis copy of the
            # last live result (at most 5 minutes old).
            "Check that the output says the live source was unavailable and the figures come from a cached copy "
            "of the last live result, not from a live read.",
            "Check that the timestamp of the cached result is stated.",
            "Check that sub-metrics the cached result does not hold (review queue latency, CI duration) are reported "
            "as not measured rather than estimated.",
        ],
        case("dora_scorecard"),
        threshold=0.6,
    )


@needs_judge
def test_deepeval_dora_relevancy():
    """The scorecard answers the DORA question asked.

    A rubric rather than AnswerRelevancyMetric: that metric splits the answer into statements, and the
    local judge cannot split a markdown table, so it reported the four values as missing.
    """
    grade(
        "DORA_Answer_Relevancy",
        [
            "Check that the output answers the question for the team and the time window named in the input.",
            "Check that it gives a value for each of the four DORA metrics: deployment frequency, lead time "
            "for changes, change failure rate and time to restore (MTTR). Values in a markdown table count.",
            "Check that any other content (data source notice, bottleneck notes, recommendations) is about "
            "this team's delivery performance; penalise content unrelated to the question.",
        ],
        case("dora_scorecard"),
    )


@needs_judge
def test_deepeval_sprint_capacity_and_tech_debt_allocation():
    grade(
        "Sprint_Capacity",
        [
            "Check that the capacity plan shows how capacity was calculated (team size, sprint days, hours, focus factor).",
            # Velocity history is not read from a snapshot (ADR-010), so the fixture has none: the plan must
            # say so rather than estimate a commitment.
            "Check that the recommended commitment is based on the velocity of completed sprints, or, when there is "
            "no completed-sprint history, that it is reported as unknown rather than estimated.",
            "Check that the commitment is split 70/20/10 between features, tech debt and an unplanned buffer, and that "
            "the parts add up to the commitment; when the commitment is unknown, the parts must be unknown too, "
            "not invented.",
            "Check that data that could not be checked (PTO without a calendar, backlog without Jira) is called out "
            "and that assumptions are labelled as assumptions.",
        ],
        case("sprint_capacity"),
    )


@needs_judge
def test_deepeval_sprint_commitment_arithmetic_from_jira_velocity():
    grade(
        "Sprint_Commitment_Arithmetic",
        [
            "Check that the rolling velocity is the mean of the completed-sprint points listed in the output "
            "(for example 41, 38 and 44 points average to about 41).",
            "Check that the recommended commitment equals that velocity scaled by the stated net capacity "
            "percentage and rounded (for example 41 x 98% is about 40), and that no other figure is used.",
            "Check that the commitment is split 70/20/10 between features, tech debt and an unplanned buffer, "
            "and that the three parts add up to the commitment.",
            "Check that data that could not be checked (PTO without a calendar, backlog without Jira) is called out "
            "and that assumptions are labelled as assumptions.",
        ],
        case("sprint_capacity_with_velocity"),
    )


@needs_judge
def test_deepeval_retro_thematic_clustering_and_smart_actions():
    grade(
        "Retro_Synthesis",
        [
            "Check that the retro separates what went well from what needs improvement, using the notes in the input.",
            "Check that the improvement points are grouped into themes (for example CI / test reliability).",
            "Check that draft action items are proposed for the themes.",
            "Check that action items do not name owners who were not given in the input (unassigned is correct).",
        ],
        case("retro_synthesis"),
    )


@needs_judge
def test_deepeval_fact_matrix_session_memory_retention():
    """The thread memory saved after the DORA turn keeps the topic and stores no figures or invented facts."""
    fixture = FIXTURES["dora_scorecard"]
    test_case = LLMTestCase(input=fixture["input"], actual_output=fixture["session_fact_matrix"])
    grade(
        "Fact_Matrix_Retention",
        [
            "The input is the user's question; the actual output is the thread memory saved after answering it.",
            "Check that the memory records the topic of the question (DORA metrics).",
            "Check that the memory contains no metric values, scores or tiers: those are re-fetched live, "
            "so storing them would go stale.",
            "Check that the memory adds no facts, people or pull requests that are not in the question.",
        ],
        test_case,
    )
