"""
安全規則的性質驗證（property-based testing）。

案例測試只能說「這幾題是對的」；這裡用 Hypothesis 在整個三態輸入空間
隨機產生症狀組合，驗證規則引擎對「任何輸入」都滿足下列安全性質：

    1. 參照完整    規則讀的每個旗標，抽取器都產得出來（否則規則永遠不會命中）
    2. 可觸發      每條規則在旗標齊全時命中、全部否認時不命中
    3. 單調性      多一個症狀（absent → unknown → present），等級絕不下降
    4. 保守性      unknown 不升級，但也不被忽略：補成 present 一定會命中
    5. 可追問      待確認的規則一定有可以問的旗標
    6. 一致性      同一輸入結果相同；阻斷、紅旗、等級三者互相吻合
    7. 雜訊輸入    任何奇怪的值都不會讓引擎出錯，且不會被當成 absent
    8. 只升不降    AI 安全網對任何回覆都不會讓最終等級低於規則

規則引擎是純函式，三態邏輯沒有否定，因此 3 與 4 在數學上應該成立；
這份測試的價值是防止日後新增規則或改組合子時悄悄破壞它們。

Hypothesis 固定亂數（derandomize）且不寫入範例資料庫，
讓離線測試每次跑出相同結果。
"""

from hypothesis import (
    given,
    settings,
    strategies as st,
)

from safety_engine import (
    ALL_RULES,
    RISK_EMERGENCY,
    RISK_PRIORITY,
    RISK_STANDARD,
    _KeyRecorder,
    _evaluate_rule,
    evaluate_red_flags,
)
from safety_types import (
    STATE_ABSENT,
    STATE_PRESENT,
    STATE_UNKNOWN,
    Truth,
    normalize_state,
)

# symptom_flag_extractor 與 safety_llm_net 會 import services，
# 不可以在模組層載入，一律在測試函式內透過 app fixture 之後才 import。


# ============================================================
# 共用設定
# ============================================================

PROPERTY_SETTINGS = settings(
    max_examples=400,
    derandomize=True,
    database=None,
    deadline=None,
)

P, A, U = (
    STATE_PRESENT,
    STATE_ABSENT,
    STATE_UNKNOWN,
)

STATES = (A, U, P)

# 「症狀資訊量」的順序：明確否認 < 沒提到 < 明確存在
STATE_ORDER = {
    A: 0,
    U: 1,
    P: 2,
}


def _rule_keys(rule):
    """規則讀過的旗標。t_and / t_or 會先求值全部參數，跑一次就能記全。"""

    recorder = _KeyRecorder({})

    _evaluate_rule(rule, recorder)

    return list(recorder.keys)


RULE_KEYS = {
    rule.code: _rule_keys(rule)
    for rule in ALL_RULES
}

REFERENCED_KEYS = sorted(
    {
        key
        for keys in RULE_KEYS.values()
        for key in keys
    }
)


def _level(result):
    return RISK_PRIORITY[result["risk_level"]]


def _matched(result):
    return {flag["code"] for flag in result["red_flags"]}


def _with_unknown_as(flags, state):
    return {
        key: (state if value == U else value)
        for key, value in flags.items()
    }


# ============================================================
# Strategies
# ============================================================

# 一般問診時大多數旗標都是 unknown，提高它的比重，
# 讓產生的案例比較接近真實分布，也更常落在「待確認」的狀態。
state_strategy = st.sampled_from(
    (A, U, U, P)
)

flags_strategy = st.fixed_dictionaries(
    {key: state_strategy for key in REFERENCED_KEYS}
)


@st.composite
def flags_and_raised(draw):
    """
    一組旗標，以及「至少一樣多症狀」的另一組：
    每個旗標只能往 absent → unknown → present 的方向移動或不動。
    """

    base = draw(flags_strategy)

    raised = {}

    for key, value in base.items():

        candidates = [
            state
            for state in STATES
            if STATE_ORDER[state] >= STATE_ORDER[value]
        ]

        raised[key] = draw(st.sampled_from(candidates))

    return base, raised


# 抽取器或舊資料可能送進來的各種怪值
noisy_value_strategy = st.one_of(
    st.sampled_from(
        (
            P, A, U,
            " Present ", "ABSENT", "Unknown\n",
            "yes", "no", "true", "false", "有", "沒有", "",
        )
    ),
    st.none(),
    st.booleans(),
    st.integers(),
    st.floats(allow_nan=True),
    st.text(max_size=8),
    st.lists(st.sampled_from((P, A)), max_size=2),
)


# ============================================================
# 1. 參照完整
# ============================================================

def test_every_rule_flag_is_extractable(app):
    """
    規則讀了抽取器 schema 沒有的旗標，那個旗標永遠是 unknown，
    規則就變成永遠不會命中的死規則 —— 而且不會有任何錯誤訊息。
    """

    from symptom_flag_extractor import SymptomFlagsSchema

    schema_keys = set(SymptomFlagsSchema.model_fields)

    missing = {
        code: [key for key in keys if key not in schema_keys]
        for code, keys in RULE_KEYS.items()
    }

    missing = {code: keys for code, keys in missing.items() if keys}

    assert missing == {}


# ============================================================
# 2. 可觸發
# ============================================================

def test_every_rule_fires_when_all_its_flags_present():

    for rule in ALL_RULES:

        flags = {key: P for key in RULE_KEYS[rule.code]}

        assert _evaluate_rule(rule, flags) is Truth.TRUE, rule.code

        result = evaluate_red_flags(flags)

        assert rule.code in _matched(result)
        assert _level(result) >= RISK_PRIORITY[rule.risk_level]


def test_no_rule_fires_when_everything_is_denied():
    """全部明確否認時不得命中，也不得留下待確認 —— 否認就是否認。"""

    result = evaluate_red_flags(
        {key: A for key in REFERENCED_KEYS}
    )

    assert result["risk_level"] == RISK_STANDARD
    assert result["red_flags"] == []
    assert result["indeterminate_rules"] == []


def test_empty_input_is_standard_but_fully_indeterminate():
    """什麼都沒說：等級是 standard，但每條規則都列為待確認，不是「已排除」。"""

    result = evaluate_red_flags({})

    assert result["risk_level"] == RISK_STANDARD
    assert result["red_flags"] == []
    assert {
        rule["code"] for rule in result["indeterminate_rules"]
    } == set(RULE_KEYS)


# ============================================================
# 3. 單調性
# ============================================================

@PROPERTY_SETTINGS
@given(flags_and_raised())
def test_more_symptoms_never_lower_risk(pair):

    base, raised = pair

    before = evaluate_red_flags(base)
    after = evaluate_red_flags(raised)

    assert _level(after) >= _level(before)

    # 已命中的規則不會因為多了症狀而消失
    assert _matched(before) <= _matched(after)


# ============================================================
# 4. 保守性
# ============================================================

@PROPERTY_SETTINGS
@given(flags_strategy)
def test_unknown_neither_escalates_nor_is_ignored(flags):

    result = evaluate_red_flags(flags)

    # unknown 不會自己升級：跟「全部當成否認」的結果相同
    as_absent = evaluate_red_flags(_with_unknown_as(flags, A))

    assert _matched(result) == _matched(as_absent)
    assert result["risk_level"] == as_absent["risk_level"]

    # 但也不會被忽略：每條待確認的規則，在 unknown 補成 present 時都會命中
    as_present = evaluate_red_flags(_with_unknown_as(flags, P))

    pending = {
        rule["code"] for rule in result["indeterminate_rules"]
    }

    assert pending <= _matched(as_present)

    for rule in result["indeterminate_rules"]:
        assert _level(as_present) >= RISK_PRIORITY[rule["risk_level"]]

    # 待確認與已命中互斥
    assert pending.isdisjoint(_matched(result))


# ============================================================
# 5. 可追問
# ============================================================

@PROPERTY_SETTINGS
@given(flags_strategy)
def test_indeterminate_rules_always_have_something_to_ask(flags):
    """
    待確認的規則一定要有可以問的旗標，
    而且只問規則真的有讀、目前仍是 unknown 的旗標，不問已經否認的。
    """

    result = evaluate_red_flags(flags)

    for rule in result["indeterminate_rules"]:

        swing = rule["swing_set"]

        assert swing, rule["code"]

        for key in swing:
            assert key in RULE_KEYS[rule["code"]]
            assert flags.get(key, U) == U

        # engaged 代表主訴已帶動這條規則：至少一個引用的旗標是 present
        assert rule["engaged"] == any(
            flags.get(key) == P for key in RULE_KEYS[rule["code"]]
        )


# ============================================================
# 6. 一致性
# ============================================================

@PROPERTY_SETTINGS
@given(flags_strategy)
def test_result_fields_are_consistent_and_deterministic(flags):

    result = evaluate_red_flags(flags)

    assert evaluate_red_flags(dict(flags)) == result

    levels = [
        RISK_PRIORITY[flag["risk_level"]]
        for flag in result["red_flags"]
    ]

    assert _level(result) == max(levels, default=0)
    assert result["has_red_flags"] == bool(result["red_flags"])
    assert result["matched_rule_count"] == len(result["red_flags"])
    assert result["should_stop_normal_flow"] == (
        result["risk_level"] == RISK_EMERGENCY
    )


@PROPERTY_SETTINGS
@given(
    flags_strategy,
    st.dictionaries(
        st.text(min_size=1, max_size=12).filter(
            lambda key: key not in REFERENCED_KEYS
        ),
        st.sampled_from(STATES),
        max_size=5,
    ),
)
def test_unrelated_flags_do_not_change_result(flags, extra):
    """規則沒讀的旗標（例如抽取器新增、尚未接規則的欄位）不影響判斷。"""

    assert evaluate_red_flags({**flags, **extra}) == evaluate_red_flags(flags)


# ============================================================
# 7. 雜訊輸入
# ============================================================

@PROPERTY_SETTINGS
@given(
    st.dictionaries(
        st.sampled_from(REFERENCED_KEYS),
        noisy_value_strategy,
    )
)
def test_noisy_values_never_crash_and_never_count_as_denied(raw):
    """
    無法辨識的值一律視為 unknown：不會讓引擎出錯，
    也不會被當成 absent 而默默排除規則。
    """

    result = evaluate_red_flags(raw)

    normalized = {
        key: normalize_state(value)
        for key, value in raw.items()
    }

    assert result == evaluate_red_flags(normalized)

    for key, value in raw.items():

        exact = (
            isinstance(value, str)
            and value.strip().lower() in (P, A, U)
        )

        if not exact:
            assert normalized[key] == U


# ============================================================
# 8. AI 安全網只升不降
# ============================================================

RISK_LEVELS = (
    "standard",
    "urgent",
    "emergency",
)

net_reply_strategy = st.one_of(
    st.sampled_from(RISK_LEVELS + ("unknown", "Emergency", "緊急", "")),
    st.none(),
    st.text(max_size=10),
)


@PROPERTY_SETTINGS
@given(
    st.sampled_from(RISK_LEVELS),
    net_reply_strategy,
)
def test_safety_net_only_escalates(app, rule_level, net_level):
    """
    pipeline 的合併方式：should_escalate 成立才採用安全網的等級。
    不論安全網回什麼，最終等級都不低於規則，也不高於兩者中較嚴重者。
    """

    from safety_llm_net import should_escalate

    final = (
        net_level
        if should_escalate(rule_level, net_level)
        else rule_level
    )

    assert final in RISK_LEVELS
    assert RISK_PRIORITY[final] >= RISK_PRIORITY[rule_level]

    if final != rule_level:
        assert net_level in RISK_LEVELS
        assert RISK_PRIORITY[final] == RISK_PRIORITY[net_level]
