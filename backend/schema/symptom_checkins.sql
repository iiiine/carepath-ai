-- ============================================================
-- symptom_checkins
--
-- 問診後追蹤回訪的回覆紀錄。邏輯見 symptom_checkin.py。
--
-- 只存「已回覆」或「已略過」的追蹤。待追蹤清單不存，
-- 由 chat_sessions.created_at 與當時的 safety_snapshot 推算 ——
-- 所以這張表還沒建立時，問診流程完全不受影響。
--
-- 專案沒有 migration 工具，schema 變更靠手動同步。
-- 本檔為單一事實來源，可重複執行（全部 IF NOT EXISTS）。
--
-- 套用：
--   cd backend
--   & $py schema/apply_schema.py schema/symptom_checkins.sql
-- ============================================================


CREATE TABLE IF NOT EXISTS symptom_checkins (

    id                  bigserial    PRIMARY KEY,

    -- 一次問診只追蹤一次。UNIQUE 同時擋住重複送出。
    -- 問診紀錄被刪除時追蹤一起刪，不留下對不到來源的回報。
    session_id          integer      NOT NULL UNIQUE
                                     REFERENCES chat_sessions(id) ON DELETE CASCADE,

    -- 型別對齊 users.id（bigint）。查詢一律同時比對 user_id，
    -- 不只靠 session_id，避免拿別人的問診 ID 寫入。
    user_id             bigint       NOT NULL
                                     REFERENCES users(id) ON DELETE CASCADE,

    -- answered：使用者回覆了；dismissed：使用者選擇不回覆
    status              text         NOT NULL
                                     CHECK (status IN ('answered', 'dismissed')),

    -- better / same / worse；dismissed 時為 NULL
    trend               text
                                     CHECK (trend IN ('better', 'same', 'worse')),

    -- 使用者補充的描述，原樣保存
    note                text,

    -- 當時那次問診的等級（取自 chat_sessions.safety_snapshot）
    original_risk_level text,

    -- 合併安全評估與追蹤下限後的最終等級
    final_risk_level    text,

    -- 補充描述跑 Safety Pipeline 的完整結果。沒有補充描述時為 NULL。
    -- 與 chat_sessions.safety_snapshot 相同：保存當下事實，事後不重算。
    safety_snapshot     jsonb,

    -- 追蹤判斷本身（下限、是否由下限調升），稽核用
    decision            jsonb,

    checkin_version     text,

    created_at          timestamptz  NOT NULL DEFAULT CURRENT_TIMESTAMP
);


CREATE INDEX IF NOT EXISTS symptom_checkins_user_id_idx
    ON symptom_checkins (user_id);


COMMENT ON TABLE symptom_checkins IS
    '問診後追蹤回訪的回覆紀錄；待追蹤清單由 chat_sessions 推算，不存這裡';

COMMENT ON COLUMN symptom_checkins.final_risk_level IS
    '安全評估與追蹤下限取較嚴重者；追蹤情境只能往上調';
