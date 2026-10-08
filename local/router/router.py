"""Lightweight global request router.

Deterministically routes user requests to DETERMINISTIC (with ParsedIntent),
ESCALATE_TO_AI (for complex planning and reasoning), or ASK_CLARIFICATION.
Contains zero AI/LLM calls, database queries, or action execution.
"""

from __future__ import annotations

from datetime import datetime
import re

from local.router.models import ParsedIntent, RouteDecision, RouteType
from local.router.parsers import (
    parse_calendar_intent,
    parse_reminder_intent,
    parse_task_intent,
)

# AI escalation heuristics (applied only after deterministic parsing fails)
_AI_ESCALATION_PATTERNS = [
    r"\bplan\b",
    r"\borganize\b",
    r"\bprioritize\b",
    r"\boptimize\b",
    r"\bbalance\b",
    r"\brearrange\b",
    r"\bstrategy\b",
    r"\bbest\s+time\b",
    r"\bfigure\s+out\b",
    r"\bhelp\s+me\s+decide\b",
    r"\bwork\s+around\b",
    r"\bconsider\b",
    r"\btradeoff\b",
    r"\bhow\s+should\s+i\b",
    r"\brealistic\s+schedule\b",
    r"\bless\s+stressful\b",
    r"\ba\s+lot\s+going\s+on\b",
    r"\baround\s+my\s+classes\b",
    r"\bkeep(?:ing)?\s+evenings\s+free\b",
    r"\bwhat\s+should\s+i\s+work\s+on\b",
]

_AI_ESCALATION_RE = re.compile("|".join(_AI_ESCALATION_PATTERNS), re.IGNORECASE)

# Conversational wrappers that can enclose deterministic commands
_CONVERSATIONAL_PREFIX_RE = re.compile(
    r"^(?:(?:could|can|would)\s+you\s+(?:please\s+)?tell\s+me\s+|"
    r"(?:could|can|would)\s+you\s+(?:please\s+)?|"
    r"please\s+|"
    r"i\s+need\s+a\s+reminder\s+to\s+)",
    re.IGNORECASE,
)


def _try_deterministic_parsers(
    text: str,
    reference_time: datetime,
) -> ParsedIntent | None:
    """Attempt parsing via reminder, task, and calendar parsers in order."""
    # 1. Reminder parser
    intent = parse_reminder_intent(text, reference_time)
    if intent is not None:
        return intent

    # 2. Task parser
    intent = parse_task_intent(text, reference_time)
    if intent is not None:
        return intent

    # 3. Calendar parser
    intent = parse_calendar_intent(text, reference_time)
    if intent is not None:
        return intent

    return None


def route_request(
    query: str | None,
    reference_time: datetime | None = None,
) -> RouteDecision:
    """Classify user query into DETERMINISTIC, ESCALATE_TO_AI, or ASK_CLARIFICATION.

    Args:
        query: Raw user request string.
        reference_time: Timezone-aware reference timestamp.

    Returns:
        RouteDecision containing route type, parsed intent (if deterministic),
        raw query, and confidence score.
    """
    # 1. Input validation & normalization
    if query is None or not isinstance(query, str):
        return RouteDecision(
            route=RouteType.ASK_CLARIFICATION,
            intent=None,
            raw_query=str(query) if query is not None else "",
            confidence=0.30,
        )

    cleaned = query.strip()
    if not cleaned:
        return RouteDecision(
            route=RouteType.ASK_CLARIFICATION,
            intent=None,
            raw_query=query,
            confidence=0.30,
        )

    if reference_time is None:
        reference_time = datetime.now().astimezone()

    # 2. Attempt deterministic parsing on raw cleaned query
    intent = _try_deterministic_parsers(cleaned, reference_time)

    # 3. If raw cleaned failed, attempt with conversational prefix stripped
    if intent is None:
        stripped_prefix = _CONVERSATIONAL_PREFIX_RE.sub("", cleaned).strip()
        # Handle "i need a reminder to study at 8 PM" -> "remind me to study at 8 PM"
        if re.match(r"^i\s+need\s+a\s+reminder\s+to\s+", cleaned, re.IGNORECASE):
            rewritten = "remind me to " + _CONVERSATIONAL_PREFIX_RE.sub("", cleaned).strip()
            intent = _try_deterministic_parsers(rewritten, reference_time)
        elif stripped_prefix and stripped_prefix != cleaned:
            intent = _try_deterministic_parsers(stripped_prefix, reference_time)

    if intent is not None:
        # Preserve original raw query on intent
        intent.raw_query = query
        return RouteDecision(
            route=RouteType.DETERMINISTIC,
            intent=intent,
            raw_query=query,
            confidence=0.95,
        )

    # 4. Check for AI escalation indicators (complex planning, reasoning, trade-offs)
    if _AI_ESCALATION_RE.search(cleaned):
        return RouteDecision(
            route=RouteType.ESCALATE_TO_AI,
            intent=None,
            raw_query=query,
            confidence=0.80,
        )

    # 5. Default fallback: ambiguous or unsupported command -> ASK_CLARIFICATION
    return RouteDecision(
        route=RouteType.ASK_CLARIFICATION,
        intent=None,
        raw_query=query,
        confidence=0.30,
    )
