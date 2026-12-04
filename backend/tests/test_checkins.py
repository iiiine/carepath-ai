"""問診後追蹤回訪：只升不降、技術失敗往保守倒、身分與歸屬檢查。"""

from datetime import datetime, timedelta, timezone
from unittest.mock import MagicMock

import pytest

from conftest import connection


NOW = datetime(2026, 12, 4, 12, 0, tzinfo=timezone.utc)


def session_row(
    risk_level="standard",
    checkin_id=None,
    history=None,
):
    return {
        "id": 42,
        "created_at": NOW - timedelta(days=2),
        "history_json": history if history is not None else [
            {"role": "user", "content": "頭痛兩天"},
            {"role": "model", "content": "請問有發燒嗎？"},
        ],
        "original_risk_level": risk_level,
        "checkin_id": checkin_id,
    }


def safety(level, **extra):
    return {
        "assessment_status": "success",
        "risk_level": level,
        "risk_label": level,
        "should_stop_normal_flow": level == "emergency",
        "requires_human_review": level != "standard",
        "has_red_flags": level != "standard",
        "safety_action": "",
        "red_flags": [],
        **extra,
    }


@pytest.fixture
def checkin_setup(app, monkeypatch):
    """依序回傳：讀取問診的連線、寫入追蹤的連線。"""

    from routes import checkins

    def setup(row, pipeline=None):
        load, _ = connection(one=row)
        save, save_cursor = connection()
        db = MagicMock(side_effect=[load, save])
        monkeypatch.setattr(checkins, "get_db_connection", db)
        pipeline = pipeline or MagicMock(return_value=safety("standard"))
        monkeypatch.setattr(checkins, "run_safety_pipeline", pipeline)
        return save, save_cursor, pipeline

    return setup


# ============================================================
# 身分
# ============================================================

def test_guest_is_rejected(app, client):
    from routes.auth import get_current_user

    app.dependency_overrides[get_current_user] = lambda: {"id": 1, "is_guest": True}
    assert client.get("/api/v1/checkins/pending").status_code == 403
    assert client.post("/api/v1/checkins/42", json={"trend": "same"}).status_code == 403


def test_other_users_session_is_not_found(client, member, checkin_setup):
    checkin_setup(None)
    response = client.post("/api/v1/checkins/42", json={"trend": "same"})
    assert response.status_code == 404


def test_already_answered_is_conflict(client, member, checkin_setup):
    checkin_setup(session_row(checkin_id=9))
    response = client.post("/api/v1/checkins/42", json={"trend": "same"})
    assert response.status_code == 409


# ============================================================
# 只升不降
# ============================================================

def test_worse_without_note_is_at_least_urgent(client, member, checkin_setup):
    save, save_cursor, pipeline = checkin_setup(session_row("standard"))

    response = client.post("/api/v1/checkins/42", json={"trend": "worse"})

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["risk_level"] == "urgent"
    assert body["safety"] is None
    assert body["save_status"] == "saved"
    # 沒有補充描述就不跑安全評估
    pipeline.assert_not_called()
    params = save_cursor.execute.call_args.args[1]
    assert params[2:4] == ("answered", "worse")


def test_rule_level_is_never_lowered(client, member, checkin_setup):
    checkin_setup(
        session_row("standard"),
        MagicMock(return_value=safety("urgent")),
    )

    response = client.post(
        "/api/v1/checkins/42",
        json={"trend": "better", "note": "好多了但還是會喘"},
    )

    assert response.json()["risk_level"] == "urgent"


def test_emergency_note_stops_flow(client, member, checkin_setup):
    checkin_setup(
        session_row("standard"),
        MagicMock(return_value=safety(
            "emergency",
            red_flags=[{
                "code": "STROKE",
                "risk_level": "emergency",
                "title": "疑似中風警訊",
                "reason": "單側無力",
            }],
        )),
    )

    response = client.post(
        "/api/v1/checkins/42",
        json={"trend": "same", "note": "右手突然沒力"},
    )

    body = response.json()
    assert body["risk_level"] == "emergency"
    assert body["should_stop_normal_flow"] is True
    assert body["resources_endpoint"] == "/api/v1/emergency-resources"
    assert "疑似中風警訊" in body["message"]


def test_pipeline_receives_prior_conversation_as_messages(client, member, checkin_setup):
    """AI 安全網用屬性讀 role/content，傳 dict 會被靜默略過。"""

    _, _, pipeline = checkin_setup(session_row("standard"))

    client.post("/api/v1/checkins/42", json={"trend": "same", "note": "還是痛"})

    history = pipeline.call_args.kwargs["history"]
    assert [msg.role for msg in history] == ["user", "model"]
    assert history[0].content == "頭痛兩天"


# ============================================================
# 失敗處理
# ============================================================

def test_pipeline_crash_is_unknown_not_standard(client, member, checkin_setup):
    checkin_setup(
        session_row("standard"),
        MagicMock(side_effect=RuntimeError("boom")),
    )

    response = client.post(
        "/api/v1/checkins/42",
        json={"trend": "better", "note": "好多了"},
    )

    body = response.json()
    assert response.status_code == 200
    assert body["risk_level"] == "unknown"
    assert body["should_stop_normal_flow"] is True


def test_save_failure_still_returns_advice(client, member, checkin_setup):
    save, save_cursor, _ = checkin_setup(session_row("urgent"))
    save_cursor.execute.side_effect = RuntimeError("db down")

    response = client.post("/api/v1/checkins/42", json={"trend": "same"})

    body = response.json()
    assert response.status_code == 200
    assert body["risk_level"] == "urgent"
    assert body["save_status"] == "failed"
    save.rollback.assert_called_once()


# ============================================================
# 待追蹤清單
# ============================================================

def test_pending_lists_only_due_sessions(client, member, monkeypatch):
    from routes import checkins

    def row(session_id, hours_ago, level):
        return {
            "id": session_id,
            "title": f"問診{session_id}",
            "suggested_department": "家醫科",
            "original_symptom": "頭痛",
            "created_at": NOW - timedelta(hours=hours_ago),
            "original_risk_level": level,
            "now_tz": NOW,
            "now_local": NOW.replace(tzinfo=None),
        }

    conn, _ = connection(many=[
        row(1, 50, "standard"),   # 已過 48 小時：顯示
        row(2, 30, "standard"),   # 還沒到 48 小時
        row(3, 30, "urgent"),     # 已過 24 小時：顯示
        row(4, 30, None),         # 舊資料沒有快照：不追蹤
        row(5, 24 * 9, "urgent"), # 超過顯示期限
    ])
    monkeypatch.setattr(checkins, "get_db_connection", lambda: conn)

    response = client.get("/api/v1/checkins/pending")

    assert response.status_code == 200
    assert [item["session_id"] for item in response.json()] == [1, 3]


def test_pending_handles_naive_timestamps(client, member, monkeypatch):
    from routes import checkins

    conn, _ = connection(many=[{
        "id": 1,
        "title": "問診",
        "suggested_department": None,
        "original_symptom": None,
        "created_at": (NOW - timedelta(hours=50)).replace(tzinfo=None),
        "original_risk_level": "standard",
        "now_tz": NOW,
        "now_local": NOW.replace(tzinfo=None),
    }])
    monkeypatch.setattr(checkins, "get_db_connection", lambda: conn)

    response = client.get("/api/v1/checkins/pending")

    assert [item["session_id"] for item in response.json()] == [1]


def test_pending_is_empty_when_table_is_missing(client, member, monkeypatch):
    """追蹤是附加功能：資料表還沒建立不該讓首頁報錯。"""

    from routes import checkins

    conn, cur = connection()
    cur.execute.side_effect = RuntimeError('relation "symptom_checkins" does not exist')
    monkeypatch.setattr(checkins, "get_db_connection", lambda: conn)

    response = client.get("/api/v1/checkins/pending")

    assert response.status_code == 200
    assert response.json() == []
