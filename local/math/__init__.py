"""Mathematical and deterministic temporal calculations."""

from local.math.datetime_utils import (
    get_end_of_day,
    get_end_of_month,
    get_end_of_week,
    get_end_of_year,
    get_start_of_day,
    get_start_of_month,
    get_start_of_week,
    get_start_of_year,
    parse_target_datetime,
    to_iso8601,
    to_utc,
)
from local.math.recurrence import (
    RecurrenceFreq,
    RecurrenceRule,
    get_next_occurrence,
    get_next_occurrences,
)
from local.math.conflicts import (
    TimeInterval,
    available_duration,
    find_available_slots,
    find_conflicts,
    interval_duration,
    intervals_overlap,
    merge_intervals,
    total_duration,
)
from local.math.allocation import (
    WorkloadMetrics,
    allocate_sessions,
    calculate_break_buffer,
    calculate_workload,
    is_feasible,
)

__all__ = [
    "parse_target_datetime",
    "get_start_of_day",
    "get_end_of_day",
    "get_start_of_week",
    "get_end_of_week",
    "get_start_of_month",
    "get_end_of_month",
    "get_start_of_year",
    "get_end_of_year",
    "to_utc",
    "to_iso8601",
    "RecurrenceFreq",
    "RecurrenceRule",
    "get_next_occurrence",
    "get_next_occurrences",
    "TimeInterval",
    "interval_duration",
    "total_duration",
    "intervals_overlap",
    "merge_intervals",
    "find_conflicts",
    "find_available_slots",
    "available_duration",
    "WorkloadMetrics",
    "calculate_break_buffer",
    "calculate_workload",
    "is_feasible",
    "allocate_sessions",
]
