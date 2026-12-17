"""BackAgent 强确定性触发器（严格不做模糊情绪识别）。"""

from __future__ import annotations

import logging
import random
import re
from dataclasses import dataclass

from app.db.models import TriggerConfig

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class TriggerDecision:
    """触发判定结果与下一轮计数器状态。"""

    should_trigger: bool
    reason: str
    next_turns_since_back: int
    next_back_threshold: int


def sample_next_threshold(
    config: TriggerConfig,
    *,
    rng: random.Random | None = None,
) -> int:
    """根据触发模式计算下一次唤醒 BackAgent 所需的间隔轮次。"""
    low = max(1, config.min_turns)
    high = max(low, config.max_turns)
    if config.mode == "random":
        generator = rng if rng is not None else random
        return generator.randint(low, high)
    return low


def evaluate_back_trigger(
    *,
    user_text: str,
    config: TriggerConfig,
    turns_since_back: int,
    next_back_threshold: int,
    force_director: bool = False,
    rng: random.Random | None = None,
) -> TriggerDecision:
    """按规格书 6.1 节评估 3 类强确定性触发条件并给出新计数器状态。

    触发优先级：
    1. 前端手动推进开关（force_director=True）
    2. 关键词或正则表达式命中用户输入
    3. 轮次计数器达标（turns_since_back + 1 >= next_back_threshold）
    """
    triggered = False
    reason = "none"

    if force_director:
        triggered = True
        reason = "force_director"

    if not triggered and user_text:
        for kw in config.keywords:
            if kw and kw in user_text:
                triggered = True
                reason = f"keyword:{kw}"
                break

    if not triggered and user_text:
        for pattern in config.regexes:
            if not pattern:
                continue
            try:
                if re.search(pattern, user_text):
                    triggered = True
                    reason = f"regex:{pattern}"
                    break
            except re.error as exc:
                logger.warning("忽略非法的触发器正则表达式 %r: %s", pattern, exc)

    effective_threshold = max(1, next_back_threshold)
    if not triggered and (turns_since_back + 1 >= effective_threshold):
        triggered = True
        reason = "turn_threshold"

    if triggered:
        return TriggerDecision(
            should_trigger=True,
            reason=reason,
            next_turns_since_back=0,
            next_back_threshold=sample_next_threshold(config, rng=rng),
        )

    return TriggerDecision(
        should_trigger=False,
        reason="none",
        next_turns_since_back=turns_since_back + 1,
        next_back_threshold=effective_threshold,
    )
