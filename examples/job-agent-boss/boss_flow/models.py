from __future__ import annotations

from dataclasses import asdict, dataclass, field
from typing import Any


@dataclass
class JobCard:
    job_name: str | None = None
    salary: str | None = None
    company: str | None = None
    city: str | None = None
    area: str | None = None
    boss_name: str | None = None
    boss_title: str | None = None
    link: str | None = None
    encrypt_job_id: str | None = None
    encrypt_boss_id: str | None = None
    security_id: str | None = None
    raw: dict[str, Any] = field(default_factory=dict)

    def to_public_dict(self) -> dict[str, Any]:
        d = asdict(self)
        d.pop("raw", None)
        return d


@dataclass
class ConversationSummary:
    index: int
    preview: str
    unread: int = 0
    is_top: bool = False


@dataclass
class PreparedMessage:
    draft_text: str
    composer_found: bool
    send_control_found: bool
    filled: bool
    dry_run: bool = True
    sent: bool = False
    notes: list[str] = field(default_factory=list)


@dataclass
class StepResult:
    step: str
    ok: bool
    detail: dict[str, Any] = field(default_factory=dict)
    blocker: str | None = None
