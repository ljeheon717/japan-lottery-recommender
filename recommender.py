"""
번호 추천 엔진

방식 (random은 단독, 나머지는 조합 가능)
- random   : 순수 무작위
- frequency: 전체 이력 출현 빈도 가중치
- saju     : 음력 일진(천간) 오행 기반
- lucky    : 최근 3회차 당첨 번호 중 1개를 섞음
- unpopular: 많은 사람이 고르는 생일 번호대와 연속 번호를 피함 (당첨 확률은 같음)

옵션
- fixed    : 모든 세트에 포함할 번호
- excluded : 모든 세트에서 뺄 번호
- spread   : 세트끼리 번호가 최대한 겹치지 않게 분산

공통: 과거 당첨 조합 제외
"""

import math
import random
from collections import Counter
from datetime import date
from typing import Optional
from data import get_history, get_all_history, FALLBACK_DATA

MODES = ("random", "frequency", "saju", "lucky", "unpopular")
MAX_EXCLUDED = 10            # 직접 뺄 수 있는 번호 수
LUCKY_COMBINED_PROB = 0.35   # 다른 방식과 조합할 때 행운 번호 포함 확률

# ── 오행 ──────────────────────────────────────────
_CHEONGAN = ["갑", "을", "병", "정", "무", "기", "경", "신", "임", "계"]
_OHANG_KO = {"木": "목(木)", "火": "화(火)", "土": "토(土)", "金": "금(金)", "水": "수(水)"}


def _ohang_groups(max_n: int) -> dict:
    size = max_n // 5
    groups = {}
    for i, oh in enumerate(["木", "火", "土", "金", "水"]):
        start = i * size + 1
        end = (i + 1) * size if i < 4 else max_n
        groups[oh] = list(range(start, end + 1))
    return groups


def _lunar_cheongan(solar_date: date) -> str:
    BASE = date(1984, 2, 2)
    diff = (solar_date - BASE).days % 10
    return _CHEONGAN[diff % 10]


def _get_ohang(d: date) -> str:
    cg = _lunar_cheongan(d)
    return {"갑": "木", "을": "木", "병": "火", "정": "火",
            "무": "土", "기": "土", "경": "金", "신": "金"}.get(cg, "水")


def _load_past_sets(ltype: str) -> set:
    # 전체 과거 회차를 대상으로 제외 (최근 회차 한정 아님)
    data = get_all_history(ltype) or FALLBACK_DATA.get(ltype, [])
    return {frozenset(row["numbers"]) for row in data}


def _calc_freq(ltype: str, max_n: int) -> dict:
    # 빈도는 전체 이력 기준
    data = get_all_history(ltype) or FALLBACK_DATA.get(ltype, [])
    counter = Counter()
    for row in data:
        for n in row["numbers"]:
            counter[n] += 1
    total = sum(counter.values()) or 1
    return {n: counter.get(n, 0) / total for n in range(1, max_n + 1)}


def _recent_pool(ltype: str, max_n: int, last_n: int = 3) -> list:
    """최근 last_n 회차 당첨 번호 풀"""
    data = get_history(ltype) or FALLBACK_DATA.get(ltype, [])
    nums = []
    for row in data[:last_n]:
        nums.extend(n for n in row["numbers"] if 1 <= n <= max_n)
    return nums


# ── 인기 번호 회피 ────────────────────────────────
def _popularity_weight(n: int) -> float:
    """생일에 쓰이는 번호일수록 낮은 가중치 (월 1~12 < 일 13~31 < 32 이상)"""
    if n == 7:
        return 0.3
    if n <= 12:
        return 0.45
    return 0.65 if n <= 31 else 1.0


def _is_popular_pattern(nums: list, max_n: int) -> bool:
    """많은 사람이 고르기 쉬운 모양: 3개 이상 연속, 등간격, 전부 생일 번호(31 이하)"""
    gaps = [b - a for a, b in zip(nums, nums[1:])]
    if any(a == b == 1 for a, b in zip(gaps, gaps[1:])) or len(set(gaps)) == 1:
        return True
    return max_n > 31 and nums[-1] <= 31


# ── 추출 ──────────────────────────────────────────
def _weighted_sample(population: list, weights: list, k: int) -> list:
    pop, wts, chosen = list(population), list(weights), []
    for _ in range(min(k, len(pop))):
        i = random.choices(range(len(pop)), weights=wts)[0]
        chosen.append(pop.pop(i))
        wts.pop(i)
    return chosen


def _weights(candidates: list, modes: list, freq: dict, ohang_nums: set) -> list:
    """방식별 가중치. 조합일 때는 한 방식이 압도하지 않도록 기여분을 평준화해 더한다."""
    if modes == ["frequency"]:
        return [freq.get(n, 0) + 0.001 for n in candidates]
    if modes == ["unpopular"]:
        return [_popularity_weight(n) for n in candidates]

    active = [m for m in modes if m in ("frequency", "saju", "unpopular")]
    if not active or modes == ["saju"]:
        return [1.0] * len(candidates)

    avg_freq = (sum(freq.values()) / len(freq)) or 0.02
    weights = []
    for n in candidates:
        score = 0.0
        if "frequency" in active:
            score += max(-0.5, min(0.5, freq.get(n, avg_freq) / avg_freq - 1.0))
        if "saju" in active:
            score += 0.5 if n in ohang_nums else -0.1
        if "unpopular" in active:
            score += _popularity_weight(n) - 0.65
        weights.append(math.sqrt(max(0.2, 1.0 + score / len(active))))
    return weights


def _draw(candidates: list, need: int, modes: list, freq: dict, ohang_nums: set, usage: Optional[Counter]) -> list:
    """우선순위가 높은 묶음부터 가중 추출.
    usage가 있으면 앞 세트에서 덜 쓴 번호가 먼저, 오행 단독이면 오늘의 오행 번호가 먼저다."""
    groups: dict = {}
    for n in candidates:
        key = (usage[n] if usage is not None else 0,
               0 if modes != ["saju"] or n in ohang_nums else 1)
        groups.setdefault(key, []).append(n)

    chosen: list = []
    for key in sorted(groups):
        if len(chosen) >= need:
            break
        group = groups[key]
        chosen += _weighted_sample(group, _weights(group, modes, freq, ohang_nums), need - len(chosen))
    return chosen


# ── 공개 API ──────────────────────────────────────
def recommend_multi(
    ltype: str,
    max_n: int,
    pick: int,
    bonus_count: int,
    modes: list,
    fixed: Optional[list] = None,
    count: int = 1,
    target_date: Optional[date] = None,
    excluded: Optional[list] = None,
    spread: bool = False,
) -> list[dict]:
    chosen_modes = [m for m in MODES if m in (modes or [])]
    if len(chosen_modes) > 1:
        chosen_modes = [m for m in chosen_modes if m != "random"]
    modes = chosen_modes or ["random"]

    fixed = [n for n in dict.fromkeys(fixed or []) if 1 <= n <= max_n][:pick - 1]
    excluded = [n for n in dict.fromkeys(excluded or []) if 1 <= n <= max_n and n not in fixed][:MAX_EXCLUDED]
    pool = [n for n in range(1, max_n + 1) if n not in excluded]

    past_sets = _load_past_sets(ltype)
    freq = _calc_freq(ltype, max_n)
    recent = set(_recent_pool(ltype, max_n)) if "lucky" in modes else set()
    today = target_date or date.today()
    ohang = _get_ohang(today)
    ohang_nums = set(_ohang_groups(max_n)[ohang])
    usage: Optional[Counter] = Counter() if spread and count > 1 else None

    results = []
    for _ in range(count):
        lucky = None
        options = [n for n in recent if n in pool and n not in fixed]
        if options and (modes == ["lucky"] or random.random() < LUCKY_COMBINED_PROB):
            if usage is not None:
                least = min(usage[n] for n in options)
                options = [n for n in options if usage[n] == least]
            lucky = random.choice(options)

        base = fixed + ([lucky] if lucky else [])
        candidates = [n for n in pool if n not in base]
        for attempt in range(1000):
            nums = sorted(base + _draw(candidates, pick - len(base), modes, freq, ohang_nums, usage))
            if frozenset(nums) in past_sets:
                continue
            # 고정 번호 때문에 피할 수 없는 경우가 있어 일정 횟수까지만 다시 뽑는다
            if "unpopular" in modes and attempt < 200 and _is_popular_pattern(nums, max_n):
                continue
            break

        if usage is not None:
            usage.update(nums)
        rest = [n for n in pool if n not in nums]
        results.append({
            "numbers": nums,
            "bonus": sorted(random.sample(rest, bonus_count)),
            "mode": "+".join(modes),
            "reason": _build_reason(nums, modes, fixed, excluded, lucky, freq, ohang, ohang_nums, today, usage is not None),
        })
    return results


def _join(nums) -> str:
    return ", ".join(str(n) for n in sorted(nums))


def _build_reason(nums, modes, fixed, excluded, lucky, freq, ohang, ohang_nums, today, spread) -> list:
    reasons = []
    if "random" in modes:
        reasons.append("조건 없이 무작위로 뽑았어요")
    if "frequency" in modes:
        top = set(sorted(freq, key=lambda n: -freq[n])[:10])
        hot = [n for n in nums if n in top]
        reasons.append(f"많이 나온 번호 상위 10개 중: {_join(hot)}" if hot
                       else "많이 나온 번호에 가중치를 줬지만 이번엔 상위 10개가 없어요")
    if "saju" in modes:
        hit = [n for n in nums if n in ohang_nums]
        reasons.append(f"오늘 일진 {_lunar_cheongan(today)}일 → 오행 {_OHANG_KO[ohang]}"
                       + (f", 해당 번호: {_join(hit)}" if hit else ""))
    if "lucky" in modes:
        reasons.append(f"행운 번호 {lucky}: 최근 3회 당첨 번호 중 하나예요" if lucky
                       else "이번 세트에는 행운 번호가 들어가지 않았어요")
    if "unpopular" in modes:
        high = [n for n in nums if n > 31]
        reasons.append("생일에 많이 쓰는 번호와 연속 번호를 덜 뽑았어요"
                       + (f". 32 이상: {_join(high)}" if high else ""))
    if fixed:
        reasons.append(f"꼭 넣을 번호: {_join(fixed)}")
    if excluded:
        reasons.append(f"뺀 번호: {_join(excluded)}")
    if spread:
        reasons.append("다른 세트와 되도록 겹치지 않게 골랐어요")
    return reasons
