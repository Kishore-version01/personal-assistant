from enum import Enum


class PermissionLevel(str, Enum):
    """
    Permission levels governing assistant actions:
    - READ: Retrieve information (read-only, no side effects).
    - SUGGEST: Propose an idea or action without executing it.
    - PREPARE: Prepare action staging, requires explicit user confirmation.
    - EXECUTE: Perform authorized action directly without additional confirmation.
    """
    READ = "READ"
    SUGGEST = "SUGGEST"
    PREPARE = "PREPARE"
    EXECUTE = "EXECUTE"
