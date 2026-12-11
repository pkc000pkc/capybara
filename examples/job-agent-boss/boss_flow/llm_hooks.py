"""LLM hooks — intentionally separate from the browser workflow.

There is no API token in the verification environment. Callers may replace these
with a local 9B later. Verification uses fixed placeholders only.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Protocol


@dataclass(frozen=True)
class MatchDecision:
    accept: bool
    reason: str
    score: float | None = None


@dataclass(frozen=True)
class DraftMessage:
    text: str
    source: str  # "placeholder" | "llm"


class JobMatcher(Protocol):
    def decide(self, job: dict[str, Any], resume_facts: dict[str, Any] | None = None) -> MatchDecision: ...


class MessageDrafter(Protocol):
    def draft(self, job: dict[str, Any], resume_facts: dict[str, Any] | None = None) -> DraftMessage: ...


class AlwaysAcceptMatcher:
    """Deterministic stand-in: accept everything so the pipeline can be exercised."""

    def decide(self, job: dict[str, Any], resume_facts: dict[str, Any] | None = None) -> MatchDecision:
        return MatchDecision(accept=True, reason="placeholder-always-accept", score=None)


class PlaceholderDrafter:
    """Fixed greeting text — not an LLM output."""

    def __init__(self, text: str | None = None) -> None:
        self._text = text or (
            "您好，我对这个岗位很感兴趣，想了解一下团队技术栈和岗位侧重点。"
            "（验证占位文案，未真正发送）"
        )

    def draft(self, job: dict[str, Any], resume_facts: dict[str, Any] | None = None) -> DraftMessage:
        title = (job or {}).get("jobName") or (job or {}).get("title") or ""
        prefix = f"【关于{title}】" if title else ""
        return DraftMessage(text=prefix + self._text, source="placeholder")
