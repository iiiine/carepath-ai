# routes/checkins.py
#
# 問診後追蹤回訪。判斷邏輯在 symptom_checkin.py，這裡只負責
# 驗證身分、取資料、跑安全評估、組回應。

import json

from datetime import datetime
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, HTTPException, status
from psycopg2.extras import RealDictCursor

from api_errors import log_failure
from models import (
    ChatMessage,
    CheckinRequest,
    CheckinResponse,
    PendingCheckin,
)
from routes.auth import get_current_user
from routes.diagnose import (
    build_safety_alert_message,
    build_safety_model,
)
from safety_pipeline import (
    RISK_LABELS,
    run_safety_pipeline,
)
from services import get_db_connection
from symptom_checkin import (
    CHECKIN_VERSION,
    CHECKIN_WINDOW,
    checkin_audit_flags,
    checkin_due_at,
    decide_checkin,
    is_checkin_open,
)


router = APIRouter(
    prefix="/api/v1/checkins",
    tags=["Checkins"],
)


# ============================================================
# 共用
# ============================================================

def _reject_guest(
    current_user: dict,
) -> None:
    """訪客沒有持久歷史，沒有可追蹤的問診。"""

    if current_user.get(
        "is_guest"
    ):

        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="訪客模式無法使用追蹤回訪",
        )


def _db_now(
    created_at: datetime,
    now_tz: datetime,
    now_local: datetime,
) -> datetime:
    """
    取與 created_at 同一種型別的「現在」。

    chat_sessions.created_at 可能是 timestamp（無時區）或 timestamptz，
    Python 不能拿有時區與無時區的時間互相比較。
    兩者都取自資料庫，時區語意與 created_at 的預設值一致。
    """

    if created_at.tzinfo is None:
        return now_local

    return now_tz


def _history_messages(
    raw_history: Any,
) -> List[ChatMessage]:
    """
    把資料庫的 history_json 轉回 ChatMessage。

    不能直接傳 dict 給 Safety Pipeline：AI 安全網用屬性讀取 role／content，
    dict 會被靜默略過，等於安全網看不到上次問診的內容。
    """

    if isinstance(
        raw_history,
        str,
    ):

        try:
            raw_history = json.loads(
                raw_history
            )

        except json.JSONDecodeError:
            return []


    messages = []

    for item in raw_history or []:

        try:
            messages.append(
                ChatMessage.model_validate(
                    item
                )
            )

        except Exception:
            # 單筆格式不對就略過，不讓整次追蹤失敗
            continue

    return messages


# ============================================================
# 待追蹤清單
# ============================================================

@router.get(
    "/pending",
    response_model=List[PendingCheckin],
)
# 註：一般 def 而非 async def，理由同 diagnose.py。
def get_pending_checkins(
    current_user=Depends(
        get_current_user
    ),
):
    """
    列出已到期、尚未回覆的追蹤。

    待追蹤不另存，由 chat_sessions 的建立時間與當時的
    safety_snapshot 推算。symptom_checkins 還沒建立或查詢失敗時
    回空清單：追蹤是附加功能，不該讓首頁報錯。
    """

    _reject_guest(
        current_user
    )


    conn = get_db_connection()

    if not conn:
        return []


    try:

        with conn.cursor(
            cursor_factory=RealDictCursor
        ) as cur:

            # 先在 SQL 粗篩時間範圍（最長延遲 + 顯示期限），
            # 精確的到期判斷交給 symptom_checkin。
            cur.execute(
                """
                SELECT
                    cs.id,
                    cs.title,
                    cs.suggested_department,
                    cs.original_symptom,
                    cs.created_at,
                    cs.safety_snapshot ->> 'risk_level'
                        AS original_risk_level,
                    CURRENT_TIMESTAMP AS now_tz,
                    LOCALTIMESTAMP    AS now_local
                FROM chat_sessions cs
                LEFT JOIN symptom_checkins sc
                    ON sc.session_id = cs.id
                WHERE cs.user_id = %s
                  AND sc.id IS NULL
                  AND cs.created_at >= CURRENT_TIMESTAMP - %s::interval
                ORDER BY cs.created_at DESC
                LIMIT 20;
                """,
                (
                    current_user[
                        "id"
                    ],
                    f"{CHECKIN_WINDOW.days + 2} days",
                ),
            )

            rows = cur.fetchall()


    except Exception as exc:

        log_failure(
            "checkins.pending",
            exc,
        )

        return []


    finally:

        conn.close()


    pending = []

    for row in rows:

        created_at = row[
            "created_at"
        ]

        level = row[
            "original_risk_level"
        ]

        now = _db_now(
            created_at,
            row["now_tz"],
            row["now_local"],
        )

        if not is_checkin_open(
            created_at,
            level,
            now,
        ):
            continue

        pending.append(
            PendingCheckin(
                session_id=row["id"],
                title=row["title"] or "",
                suggested_department=row[
                    "suggested_department"
                ],
                original_symptom=row[
                    "original_symptom"
                ],
                original_risk_level=level,
                created_at=created_at.isoformat(),
                due_at=checkin_due_at(
                    created_at,
                    level,
                ).isoformat(),
            )
        )

    return pending


# ============================================================
# 讀取要追蹤的那次問診
# ============================================================

def _load_session(
    session_id: int,
    user_id: int,
) -> Dict[str, Any]:
    """
    讀取問診與既有的追蹤紀錄。

    一律同時比對 user_id：拿別人的問診 ID 只會得到 404，
    不洩漏該 ID 是否存在。
    """

    conn = get_db_connection()

    if not conn:

        raise HTTPException(
            status_code=503,
            detail="無法連線至資料庫，請稍後再試",
        )


    try:

        with conn.cursor(
            cursor_factory=RealDictCursor
        ) as cur:

            cur.execute(
                """
                SELECT
                    cs.id,
                    cs.created_at,
                    cs.history_json,
                    cs.safety_snapshot ->> 'risk_level'
                        AS original_risk_level,
                    sc.id AS checkin_id
                FROM chat_sessions cs
                LEFT JOIN symptom_checkins sc
                    ON sc.session_id = cs.id
                WHERE cs.id = %s
                  AND cs.user_id = %s;
                """,
                (
                    session_id,
                    user_id,
                ),
            )

            row = cur.fetchone()


    finally:

        conn.close()


    if not row:

        raise HTTPException(
            status_code=404,
            detail="找不到這次問診紀錄",
        )


    if row["checkin_id"] is not None:

        raise HTTPException(
            status_code=409,
            detail="這次問診已經回覆過追蹤",
        )


    if checkin_due_at(
        row["created_at"],
        row["original_risk_level"],
    ) is None:

        raise HTTPException(
            status_code=409,
            detail="這次問診沒有安排追蹤",
        )


    return row


def _save_checkin(
    session_id: int,
    user_id: int,
    values: Dict[str, Any],
) -> bool:
    """
    寫入追蹤紀錄。失敗只記 log、回 False：
    建議已經算出來了，存不進去不該讓使用者看不到建議。

    重複送出撞到 UNIQUE 時視為已保存（另一個請求已經存了）。
    """

    def as_jsonb(
        value: Any,
    ) -> Optional[str]:
        # 沒有值時存 SQL NULL，不存 JSON 的 null
        if value is None:
            return None

        return json.dumps(
            value,
            ensure_ascii=False,
            default=str,
        )


    conn = get_db_connection()

    if not conn:
        return False


    try:

        with conn.cursor() as cur:

            cur.execute(
                """
                INSERT INTO symptom_checkins (
                    session_id,
                    user_id,
                    status,
                    trend,
                    note,
                    original_risk_level,
                    final_risk_level,
                    safety_snapshot,
                    decision,
                    checkin_version
                )
                VALUES (
                    %s, %s, %s, %s, %s, %s, %s,
                    %s::jsonb,
                    %s::jsonb,
                    %s
                )
                ON CONFLICT (session_id) DO NOTHING;
                """,
                (
                    session_id,
                    user_id,
                    values["status"],
                    values.get("trend"),
                    values.get("note"),
                    values.get("original_risk_level"),
                    values.get("final_risk_level"),
                    as_jsonb(
                        values.get("safety_snapshot")
                    ),
                    as_jsonb(
                        values.get("decision")
                    ),
                    CHECKIN_VERSION,
                ),
            )

        conn.commit()

        return True


    except Exception as exc:

        log_failure(
            "checkins.save",
            exc,
        )

        try:
            conn.rollback()

        except Exception as rollback_err:
            log_failure(
                "checkins.save_rollback",
                rollback_err,
            )

        return False


    finally:

        conn.close()


# ============================================================
# 回覆追蹤
# ============================================================

@router.post(
    "/{session_id}",
    response_model=CheckinResponse,
)
def respond_checkin(
    session_id: int,
    payload: CheckinRequest,
    current_user=Depends(
        get_current_user
    ),
):
    """
    回覆追蹤：症狀好轉、差不多或變嚴重，可附補充描述。

    補充描述一律先跑 Safety Pipeline（帶入上次問診的對話），
    再與追蹤下限取較嚴重者。追蹤情境只能把建議往上調。

    這是就醫建議的更新，不是疾病診斷。
    """

    _reject_guest(
        current_user
    )


    session = _load_session(
        session_id,
        current_user[
            "id"
        ],
    )


    original_level = session[
        "original_risk_level"
    ]

    note = (
        payload.note or ""
    ).strip()


    # --------------------------------------------------------
    # Safety Pipeline
    #
    # 沒有補充描述就沒有新文字可評估，只套用追蹤下限。
    # 有描述時，pipeline 拋出例外一律視為技術失敗 → unknown。
    # --------------------------------------------------------

    safety_result: Optional[Dict[str, Any]] = None

    if note:

        try:

            safety_result = run_safety_pipeline(
                symptom_text=note,
                history=_history_messages(
                    session["history_json"]
                ),
            )

        except Exception as exc:

            log_failure(
                "checkins.safety_pipeline",
                exc,
            )

            safety_result = {
                "assessment_status": "unavailable",
                "risk_level": "unknown",
                "risk_label": RISK_LABELS["unknown"],
                "should_stop_normal_flow": True,
                "requires_human_review": True,
                "has_red_flags": False,
                "safety_action": "",
                "technical_failure": True,
            }


    decision = decide_checkin(
        payload.trend,
        original_level,
        safety_result,
    )


    final_level = decision[
        "risk_level"
    ]


    # 緊急時沿用問診的阻斷文案（含警訊名稱與求助資訊），
    # 同一個等級對使用者只有一種說法。
    message = (
        build_safety_alert_message(
            safety_result
        )
        if final_level == "emergency"
        and safety_result is not None
        else decision["message"]
    )


    print(
        "🛡️ [追蹤回訪] "
        f"session={session_id} "
        f"trend={payload.trend} "
        f"original={original_level} "
        f"safety={decision['safety_level']} "
        f"final={final_level}"
    )


    saved = _save_checkin(
        session_id,
        current_user[
            "id"
        ],
        {
            "status": "answered",
            "trend": payload.trend,
            "note": note or None,
            "original_risk_level": original_level,
            "final_risk_level": final_level,
            "safety_snapshot": safety_result,
            "decision": {
                **decision,
                "audit_flags": checkin_audit_flags(
                    decision,
                    payload.trend,
                ),
            },
        },
    )


    return CheckinResponse(
        session_id=session_id,
        trend=payload.trend,
        risk_level=final_level,
        risk_label=RISK_LABELS.get(
            final_level,
            RISK_LABELS["unknown"],
        ),
        should_stop_normal_flow=decision[
            "should_stop_normal_flow"
        ],
        message=message,
        safety=(
            build_safety_model(
                safety_result
            )
            if safety_result is not None
            else None
        ),
        resources_endpoint=(
            "/api/v1/emergency-resources"
            if final_level == "emergency"
            else None
        ),
        save_status=(
            "saved"
            if saved
            else "failed"
        ),
        checkin_version=CHECKIN_VERSION,
    )


# ============================================================
# 略過追蹤
# ============================================================

@router.post(
    "/{session_id}/dismiss",
)
def dismiss_checkin(
    session_id: int,
    current_user=Depends(
        get_current_user
    ),
):
    """使用者選擇不回覆。記下來，之後不再出現。"""

    _reject_guest(
        current_user
    )


    session = _load_session(
        session_id,
        current_user[
            "id"
        ],
    )


    saved = _save_checkin(
        session_id,
        current_user[
            "id"
        ],
        {
            "status": "dismissed",
            "original_risk_level": session[
                "original_risk_level"
            ],
        },
    )


    if not saved:

        raise HTTPException(
            status_code=503,
            detail="暫時無法保存，請稍後再試",
        )


    return {
        "status": "dismissed",
        "session_id": session_id,
    }
