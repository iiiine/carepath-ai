# symptom_checkin.py
#
# 問診後追蹤回訪：問診完成一段時間後，問使用者症狀變好、沒變還是變嚴重。
#
# 為什麼需要：
#   問診完成、推薦醫院之後，系統就再也不會主動做任何事。
#   症狀會變化 —— 一般門診等級的頭痛兩天後可能變成需要當天就醫，
#   這個轉變只有再問一次才看得到。
#
# 不變的原則：
#   - 使用者回報的文字一律先過 Safety Pipeline（由呼叫端執行），
#     emergency 照常阻斷。這裡只決定「追蹤情境」對結果的保守下限。
#   - 只能往上調：最終等級 = max(安全評估結果, 追蹤下限)，
#     追蹤情境絕不會讓安全評估的結果變輕。
#   - 好轉不等於風險解除：原本是 urgent 的，回報好轉仍維持 urgent 下限。
#   - 安全評估技術失敗一律 unknown，不因為使用者說「好轉」就當成 standard。
#
# 待追蹤清單不另存：直接由 chat_sessions 的建立時間與當時的
# safety_snapshot 推算，回覆時才寫入 symptom_checkins。
# 因此問診存檔流程完全不用改，這張表缺席也不會影響問診。
#
# 純函式模組：不碰資料庫、不依賴 FastAPI、不呼叫 Gemini。

from datetime import datetime, timedelta
from typing import Any, Dict, List, Optional

from safety_engine import (
    RISK_EMERGENCY,
    RISK_PRIORITY,
    RISK_STANDARD,
    RISK_URGENT,
    SAFETY_ACTIONS,
)


CHECKIN_VERSION = "2026.12.1"


# ============================================================
# 追蹤時間
#
# urgent 本來就建議當天就醫，隔天就該確認狀況；
# standard 給兩天，讓一般門診或居家觀察有時間反映。
#
# emergency 與 unknown 不排追蹤：
#   emergency 的對話不會存進 chat_sessions（中途就阻斷了），
#   該做的是立即就醫，不是兩天後再問。
# ============================================================

CHECKIN_DELAY = {
    RISK_STANDARD: timedelta(hours=48),
    RISK_URGENT: timedelta(hours=24),
}


# 到期後多久內仍顯示。超過代表這次問診已經太久，
# 再問「跟那次比起來」沒有意義，要就重新問診。
CHECKIN_WINDOW = timedelta(days=7)


TREND_BETTER = "better"
TREND_SAME = "same"
TREND_WORSE = "worse"

TRENDS = (
    TREND_BETTER,
    TREND_SAME,
    TREND_WORSE,
)

TREND_LABELS = {
    TREND_BETTER: "好轉",
    TREND_SAME: "差不多",
    TREND_WORSE: "變嚴重",
}


# 稽核紀錄用：追蹤下限把等級往上調時，加進 red_flags 的代碼
CHECKIN_RULE_CODE = "CHECKIN_FLOOR"


# ============================================================
# 到期判斷
# ============================================================

def checkin_due_at(
    created_at: datetime,
    risk_level: Optional[str],
) -> Optional[datetime]:
    """
    回傳這次問診應該追蹤的時間；不該追蹤時回 None。

    舊資料沒有 safety_snapshot（risk_level 為 None）也不追蹤：
    不知道當時的評估結果，就無法決定下限，寧可不問。
    """

    delay = CHECKIN_DELAY.get(
        risk_level
    )

    if delay is None or created_at is None:
        return None

    return created_at + delay


def is_checkin_open(
    created_at: datetime,
    risk_level: Optional[str],
    now: datetime,
) -> bool:
    """到期了、而且還沒過顯示期限。"""

    due = checkin_due_at(
        created_at,
        risk_level,
    )

    if due is None:
        return False

    return due <= now < due + CHECKIN_WINDOW


# ============================================================
# 追蹤下限
# ============================================================

def _max_level(
    *levels: Optional[str],
) -> str:

    known = [
        level
        for level in levels
        if level in RISK_PRIORITY
    ]

    if not known:
        return RISK_STANDARD

    return max(
        known,
        key=lambda level: RISK_PRIORITY[level],
    )


def checkin_floor(
    trend: str,
    original_level: Optional[str],
) -> str:
    """
    追蹤情境本身代表的最低等級。

    - 變嚴重：至少 urgent（症狀在惡化，建議當天就醫）
    - 好轉／差不多：維持原本等級（症狀消失不等於風險解除）

    原本等級無法辨識時以 standard 計，
    但變嚴重仍會拉到 urgent。
    """

    base = (
        original_level
        if original_level in CHECKIN_DELAY
        else RISK_STANDARD
    )

    if trend == TREND_WORSE:
        return _max_level(
            base,
            RISK_URGENT,
        )

    return base


# ============================================================
# 追蹤結果
# ============================================================

def decide_checkin(
    trend: str,
    original_level: Optional[str],
    safety_result: Optional[Dict[str, Any]],
) -> Dict[str, Any]:
    """
    合併安全評估與追蹤下限，產生最終結果。

    safety_result：
        使用者有補充描述時，呼叫端跑 Safety Pipeline 的結果；
        沒有補充描述時為 None（沒有新的文字可評估）。

    回傳：
        risk_level            最終等級
        safety_level          安全評估本身的等級（None 代表沒跑）
        floor_level           追蹤下限
        floor_applied         是否由追蹤下限把等級往上調
        should_stop_normal_flow
        message               給使用者看的文字（不是診斷）
    """

    if trend not in TRENDS:
        raise ValueError(
            f"未知的追蹤回報：{trend}"
        )


    floor_level = checkin_floor(
        trend,
        original_level,
    )


    # --------------------------------------------------------
    # 安全評估技術失敗：一律 unknown 並中止
    #
    # 使用者就算說「好轉」，補充描述沒評估完成就不能當成沒事。
    # --------------------------------------------------------

    if safety_result is not None and (
        safety_result.get("technical_failure")
        or safety_result.get("risk_level") not in RISK_PRIORITY
    ):

        return {
            "risk_level": "unknown",
            "safety_level": "unknown",
            "floor_level": floor_level,
            "floor_applied": False,
            "should_stop_normal_flow": True,
            "message": (
                "目前系統無法完成您補充內容的安全風險篩檢。"
                "如果症狀明顯、持續惡化，或您對自身狀況感到不安，"
                "請直接尋求專業醫療協助。"
            ),
        }


    safety_level = (
        safety_result.get("risk_level")
        if safety_result is not None
        else None
    )


    final_level = _max_level(
        safety_level,
        floor_level,
    )


    floor_applied = (
        safety_level is not None
        and RISK_PRIORITY[floor_level]
        > RISK_PRIORITY[safety_level]
    )


    return {
        "risk_level": final_level,
        "safety_level": safety_level,
        "floor_level": floor_level,
        "floor_applied": floor_applied,
        "should_stop_normal_flow": (
            final_level == RISK_EMERGENCY
        ),
        "message": build_checkin_message(
            trend,
            original_level,
            final_level,
        ),
    }


def build_checkin_message(
    trend: str,
    original_level: Optional[str],
    final_level: str,
) -> str:
    """
    追蹤結果的說明文字。

    刻意不提任何疾病名稱：這裡只回應「該多快就醫」。
    """

    if final_level == RISK_EMERGENCY:
        return SAFETY_ACTIONS[RISK_EMERGENCY]


    if trend == TREND_WORSE:
        return (
            "症狀比上次問診時嚴重，建議今天就安排就醫評估，"
            "不要只等待症狀自行緩解。"
            "就醫時可以出示上次的就醫摘要，讓醫師了解變化經過。"
        )


    if final_level == RISK_URGENT:

        if trend == TREND_BETTER:
            return (
                "很高興症狀有改善。不過上次的評估是需要儘快就醫，"
                "症狀減輕不代表風險已經排除，"
                "如果還沒有就醫，仍建議儘早接受醫療評估。"
            )

        return (
            "症狀沒有改善。上次的評估是需要儘快就醫，"
            "如果還沒有就醫，建議今天就安排。"
        )


    if trend == TREND_BETTER:
        return (
            "很高興症狀有改善。請持續觀察，"
            "如果再次出現或變嚴重，可以隨時重新問診。"
        )

    return (
        "症狀持續沒有改善，建議安排門診評估，"
        "不要只等待症狀自行緩解。"
    )


def checkin_audit_flags(
    decision: Dict[str, Any],
    trend: str,
) -> List[Dict[str, str]]:
    """
    追蹤下限把等級往上調時，留下可稽核的紀錄。

    與 AI 安全網的 AI_SAFETY_NET 同一種形式，
    事後看得出等級是被哪一層調上去的。
    """

    if not decision.get("floor_applied"):
        return []

    return [
        {
            "code": CHECKIN_RULE_CODE,
            "risk_level": decision["floor_level"],
            "title": "追蹤回報提高風險等級",
            "reason": (
                "使用者回報症狀「"
                + TREND_LABELS.get(trend, trend)
                + "」，依追蹤規則維持較保守的就醫建議。"
            ),
        }
    ]


# ============================================================
# Built-in smoke test（純邏輯，不呼叫 Gemini、不連資料庫）
# ============================================================

if __name__ == "__main__":

    t0 = datetime(2026, 12, 1, 9, 0)

    # --------------------------------------------------------
    # 到期時間
    # --------------------------------------------------------

    assert checkin_due_at(t0, "urgent") == t0 + timedelta(hours=24)
    assert checkin_due_at(t0, "standard") == t0 + timedelta(hours=48)
    assert checkin_due_at(t0, "emergency") is None
    assert checkin_due_at(t0, "unknown") is None
    assert checkin_due_at(t0, None) is None

    assert not is_checkin_open(t0, "standard", t0 + timedelta(hours=47))
    assert is_checkin_open(t0, "standard", t0 + timedelta(hours=48))
    assert is_checkin_open(t0, "urgent", t0 + timedelta(days=7))
    assert not is_checkin_open(t0, "urgent", t0 + timedelta(days=8, hours=1))

    # --------------------------------------------------------
    # 追蹤下限
    # --------------------------------------------------------

    assert checkin_floor("worse", "standard") == "urgent"
    assert checkin_floor("worse", "urgent") == "urgent"
    assert checkin_floor("worse", None) == "urgent"
    assert checkin_floor("better", "urgent") == "urgent"
    assert checkin_floor("same", "standard") == "standard"

    # --------------------------------------------------------
    # 只升不降：任何組合下，最終等級都不低於安全評估結果
    # --------------------------------------------------------

    for trend in TRENDS:
        for original in ("standard", "urgent", None):
            for safety_level in ("standard", "urgent", "emergency"):

                decision = decide_checkin(
                    trend,
                    original,
                    {"risk_level": safety_level},
                )

                assert (
                    RISK_PRIORITY[decision["risk_level"]]
                    >= RISK_PRIORITY[safety_level]
                ), (trend, original, safety_level)

                assert (
                    RISK_PRIORITY[decision["risk_level"]]
                    >= RISK_PRIORITY[checkin_floor(trend, original)]
                ), (trend, original, safety_level)

    # 變嚴重但安全規則沒命中：拉到 urgent，並留下稽核紀錄
    decision = decide_checkin("worse", "standard", {"risk_level": "standard"})
    assert decision["risk_level"] == "urgent"
    assert decision["floor_applied"]
    assert checkin_audit_flags(decision, "worse")[0]["code"] == CHECKIN_RULE_CODE

    # 補充描述命中急症：照常阻斷
    decision = decide_checkin("better", "standard", {"risk_level": "emergency"})
    assert decision["risk_level"] == "emergency"
    assert decision["should_stop_normal_flow"]
    assert not decision["floor_applied"]

    # 原本 urgent、回報好轉：維持 urgent（症狀消失不等於風險解除）
    decision = decide_checkin("better", "urgent", None)
    assert decision["risk_level"] == "urgent"
    assert "不代表風險已經排除" in decision["message"]

    # 沒有補充描述時不算「由下限調升」：沒有安全評估可比較
    decision = decide_checkin("worse", "standard", None)
    assert decision["risk_level"] == "urgent"
    assert not decision["floor_applied"]

    # --------------------------------------------------------
    # 技術失敗：unknown 並中止，就算回報好轉也一樣
    # --------------------------------------------------------

    for broken in (
        {"technical_failure": True, "risk_level": "unknown"},
        {"risk_level": "unknown"},
        {},
    ):
        decision = decide_checkin("better", "standard", broken)
        assert decision["risk_level"] == "unknown", broken
        assert decision["should_stop_normal_flow"]

    try:
        decide_checkin("fine", "standard", None)
        raise AssertionError("未知的回報應該拒絕")
    except ValueError:
        pass

    print("✅ symptom_checkin smoke test 全部通過")
