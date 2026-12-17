"""BackAgent 强确定性触发器单元测试。"""

from __future__ import annotations

import random

from app.db.models import TriggerConfig
from app.engine.trigger import evaluate_back_trigger


def test_force_director_always_triggers_and_resets_counter() -> None:
    """手动推进开关必须无条件触发并清零轮次计数。"""
    cfg = TriggerConfig(mode="fixed", min_turns=5, max_turns=5)
    dec = evaluate_back_trigger(
        user_text="普通闲聊",
        config=cfg,
        turns_since_back=1,
        next_back_threshold=5,
        force_director=True,
    )
    assert dec.should_trigger is True
    assert dec.reason == "force_director"
    assert dec.next_turns_since_back == 0
    assert dec.next_back_threshold == 5


def test_keyword_and_regex_trigger_and_invalid_regex_safe() -> None:
    """验证关键词命中、正则命中及非法正则表达式不引发崩溃。"""
    cfg = TriggerConfig(
        mode="fixed",
        min_turns=4,
        max_turns=4,
        keywords=["银钟塔", "禁区"],
        regexes=["[invalid_regex", r"打开.*密室"],
    )
    dec_kw = evaluate_back_trigger(
        user_text="我们去银钟塔看看吧",
        config=cfg,
        turns_since_back=0,
        next_back_threshold=4,
    )
    assert dec_kw.should_trigger is True
    assert dec_kw.reason == "keyword:银钟塔"

    dec_re = evaluate_back_trigger(
        user_text="我伸手打开了地下密室的铁门",
        config=cfg,
        turns_since_back=0,
        next_back_threshold=4,
    )
    assert dec_re.should_trigger is True
    assert dec_re.reason == r"regex:打开.*密室"


def test_turn_threshold_fixed_and_random_mode() -> None:
    """验证固定轮次与随机区间模式下的递增与重抽行为。"""
    cfg = TriggerConfig(mode="random", min_turns=2, max_turns=5)
    rng = random.Random(42)

    # 第 1 轮：0 + 1 < 3，不触发
    d1 = evaluate_back_trigger(
        user_text="早安",
        config=cfg,
        turns_since_back=0,
        next_back_threshold=3,
        rng=rng,
    )
    assert d1.should_trigger is False
    assert d1.next_turns_since_back == 1
    assert d1.next_back_threshold == 3

    # 第 2 轮：1 + 1 < 3，不触发
    d2 = evaluate_back_trigger(
        user_text="今天吃什么",
        config=cfg,
        turns_since_back=d1.next_turns_since_back,
        next_back_threshold=d1.next_back_threshold,
        rng=rng,
    )
    assert d2.should_trigger is False
    assert d2.next_turns_since_back == 2

    # 第 3 轮：2 + 1 >= 3，触发并清零重抽到 [2, 5]
    d3 = evaluate_back_trigger(
        user_text="散步吧",
        config=cfg,
        turns_since_back=d2.next_turns_since_back,
        next_back_threshold=d2.next_back_threshold,
        rng=rng,
    )
    assert d3.should_trigger is True
    assert d3.reason == "turn_threshold"
    assert d3.next_turns_since_back == 0
    assert 2 <= d3.next_back_threshold <= 5
