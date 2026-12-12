// src/CheckinCard.jsx
//
// 問診後追蹤回訪卡片。後端邏輯見 backend/symptom_checkin.py。
//
// 問診完成 24 小時（儘快就醫）或 48 小時（一般）後，詢問症狀變化。
// 補充描述會先經過安全篩檢；回報變嚴重時，建議至少提高到儘快就醫。
// 這是就醫建議的更新，不是疾病診斷。

import { useEffect, useState } from 'react'
import api from './api/axios'
import { t } from './theme'
import EmergencyResources from './EmergencyResources'
import { useLocationSelection } from './useLocationSelection'


const TRENDS = [
  { value: 'better', label: '好轉' },
  { value: 'same', label: '差不多' },
  { value: 'worse', label: '變嚴重' },
]

const LEVEL_COLORS = {
  standard: t.ok,
  urgent: '#d97706',
  emergency: t.danger,
  unknown: t.danger,
}


const styles = {
  card: {
    background: t.panel,
    border: `1px solid ${t.border}`,
    borderRadius: 12,
    padding: '14px 16px',
    margin: '0 0 12px',
    fontSize: '0.86rem',
    lineHeight: 1.6,
    color: t.text,
  },
  head: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'baseline',
    gap: 8,
    marginBottom: 6,
  },
  title: {
    fontWeight: 700,
    fontSize: '0.92rem',
  },
  meta: {
    color: t.muted,
    fontSize: '0.78rem',
  },
  trendRow: {
    display: 'flex',
    gap: 8,
    flexWrap: 'wrap',
    margin: '10px 0',
  },
  trendButton: (active) => ({
    flex: '1 1 80px',
    padding: '8px 12px',
    borderRadius: 8,
    border: `1px solid ${active ? t.text : t.border}`,
    background: active ? t.userBubble : t.panel,
    color: active ? '#fff' : t.text,
    fontWeight: 600,
    cursor: 'pointer',
  }),
  note: {
    width: '100%',
    minHeight: 64,
    padding: '8px 10px',
    borderRadius: 8,
    border: `1px solid ${t.border}`,
    fontFamily: 'inherit',
    fontSize: '0.84rem',
    resize: 'vertical',
  },
  actions: {
    display: 'flex',
    gap: 8,
    justifyContent: 'flex-end',
    marginTop: 10,
  },
  primary: (disabled) => ({
    padding: '8px 16px',
    borderRadius: 8,
    border: 'none',
    background: disabled ? t.border : t.userBubble,
    color: '#fff',
    fontWeight: 600,
    cursor: disabled ? 'default' : 'pointer',
  }),
  secondary: {
    padding: '8px 12px',
    borderRadius: 8,
    border: `1px solid ${t.border}`,
    background: t.panel,
    color: t.muted,
    cursor: 'pointer',
  },
  badge: (level) => ({
    display: 'inline-block',
    padding: '2px 10px',
    borderRadius: 999,
    background: LEVEL_COLORS[level] || t.muted,
    color: '#fff',
    fontSize: '0.78rem',
    fontWeight: 700,
    marginBottom: 6,
  }),
  error: {
    color: t.danger,
    fontSize: '0.8rem',
    marginTop: 6,
  },
  disclaimer: {
    color: t.muted,
    fontSize: '0.74rem',
    marginTop: 8,
  },
}


// 定位只在真的判為緊急時才要，因此獨立成子元件：
// 放在卡片本身會讓每次顯示追蹤卡都跳出定位權限詢問。
function CheckinEmergency({ safety }) {
  const { location, city } = useLocationSelection()
  return <EmergencyResources location={location} city={city} safety={safety} />
}


function dateText(iso) {
  const date = new Date(iso)
  return Number.isNaN(date.getTime())
    ? ''
    : `${date.getMonth() + 1}/${date.getDate()}`
}


export default function CheckinCard({ user, onStartConsultation }) {
  const [pending, setPending] = useState([])
  const [trend, setTrend] = useState(null)
  const [note, setNote] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')
  const [result, setResult] = useState(null)

  const isGuest = !user || user.is_guest

  useEffect(() => {
    if (isGuest) return
    let cancelled = false
    // 追蹤是附加功能：失敗就不顯示，不打擾問診。
    api.get('/api/v1/checkins/pending', { timeout: 15000 })
      .then(({ data }) => { if (!cancelled) setPending(Array.isArray(data) ? data : []) })
      .catch(() => {})
    return () => { cancelled = true }
  }, [isGuest, user?.id])

  // 一次只問最近的一筆，避免一次塞一排卡片給長輩
  const current = pending[0]
  if (isGuest || (!current && !result)) return null

  const next = () => {
    setPending(list => list.slice(1))
    setTrend(null)
    setNote('')
    setError('')
  }

  const submit = async () => {
    if (!trend || submitting) return
    setSubmitting(true)
    setError('')
    try {
      const { data } = await api.post(
        `/api/v1/checkins/${current.session_id}`,
        { trend, note: note.trim() || null },
        { timeout: 60000 },
      )
      setResult(data)
      next()
    } catch (err) {
      // 409 代表已經回覆過（例如另一個分頁），直接換下一筆
      if (err.response?.status === 409) next()
      else setError('暫時無法送出，請稍後再試。症狀變嚴重時請直接就醫。')
    } finally {
      setSubmitting(false)
    }
  }

  const dismiss = async () => {
    try {
      await api.post(`/api/v1/checkins/${current.session_id}/dismiss`, null, { timeout: 15000 })
    } catch {
      // 略過失敗不影響使用：下次開啟時會再問一次
    }
    next()
  }

  // ------------------------------------------
  // 回覆結果
  // ------------------------------------------
  if (result) {
    const stop = result.should_stop_normal_flow
    return (
      <section
        aria-label="追蹤回訪結果"
        role={stop ? 'alert' : undefined}
        style={{
          ...styles.card,
          borderColor: stop ? t.danger : t.border,
          background: stop ? '#fef2f2' : t.panel,
        }}
      >
        <div style={styles.badge(result.risk_level)}>
          {result.risk_label}
        </div>
        <p className="elder-readable-text" style={{ whiteSpace: 'pre-line' }}>
          {result.message}
        </p>

        {result.risk_level === 'emergency' && (
          <CheckinEmergency safety={result.safety} />
        )}

        <div style={styles.actions}>
          {!stop && onStartConsultation && (
            <button type="button" style={styles.secondary} onClick={onStartConsultation}>
              重新問診
            </button>
          )}
          <button type="button" style={styles.primary(false)} onClick={() => setResult(null)}>
            知道了
          </button>
        </div>

        <p style={styles.disclaimer}>
          這是就醫建議的更新，不是疾病診斷。
        </p>
      </section>
    )
  }

  // ------------------------------------------
  // 追蹤問題
  // ------------------------------------------
  return (
    <section aria-label="問診後追蹤" style={styles.card}>
      <div style={styles.head}>
        <span style={styles.title}>上次問診後，症狀有變化嗎？</span>
        <span style={styles.meta}>
          {dateText(current.created_at)}
          {current.suggested_department ? ` · ${current.suggested_department}` : ''}
        </span>
      </div>

      {current.original_symptom && (
        <p className="elder-readable-text" style={{ color: t.muted }}>
          當時描述：{current.original_symptom}
        </p>
      )}

      <div style={styles.trendRow} role="radiogroup" aria-label="症狀變化">
        {TRENDS.map(option => (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={trend === option.value}
            style={styles.trendButton(trend === option.value)}
            onClick={() => setTrend(option.value)}
          >
            {option.label}
          </button>
        ))}
      </div>

      <textarea
        style={styles.note}
        value={note}
        maxLength={2000}
        onChange={event => setNote(event.target.value)}
        placeholder="想補充的狀況（選填），例如：開始發燒、晚上痛到睡不著"
        aria-label="補充描述"
      />

      {error && <p role="status" style={styles.error}>{error}</p>}

      <div style={styles.actions}>
        <button type="button" style={styles.secondary} onClick={dismiss} disabled={submitting}>
          不用了
        </button>
        <button
          type="button"
          style={styles.primary(!trend || submitting)}
          onClick={submit}
          disabled={!trend || submitting}
        >
          {submitting ? '評估中…' : '送出'}
        </button>
      </div>
    </section>
  )
}
