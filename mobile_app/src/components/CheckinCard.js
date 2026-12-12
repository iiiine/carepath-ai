// src/components/CheckinCard.js
//
// 問診後追蹤回訪卡片，與網頁端 frontend/src/CheckinCard.jsx 同一份契約。
// 後端邏輯見 backend/symptom_checkin.py。
//
// 補充描述會先經過安全篩檢；回報變嚴重時，建議至少提高到儘快就醫。
// 這是就醫建議的更新，不是疾病診斷。

import React, { useEffect, useMemo, useState } from 'react';
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  ActivityIndicator,
  StyleSheet,
} from 'react-native';

import client from '../api/client';
import { t } from '../theme';
import { useElderMode } from '../context/ElderModeContext';
import EmergencyResources from './EmergencyResources';
import { cancelCheckinReminder } from '../checkinNotifications';


const TRENDS = [
  { value: 'better', label: '好轉' },
  { value: 'same', label: '差不多' },
  { value: 'worse', label: '變嚴重' },
];

const LEVEL_COLORS = {
  standard: '#16A34A',
  urgent: '#D97706',
  emergency: t.danger,
  unknown: t.danger,
};


function dateText(iso) {
  const date = new Date(iso);
  return Number.isNaN(date.getTime())
    ? ''
    : `${date.getMonth() + 1}/${date.getDate()}`;
}


export default function CheckinCard({ user, location, city, refreshKey, onStartConsultation }) {
  const { s } = useElderMode();
  const styles = useMemo(() => makeStyles(s), [s]);

  const [pending, setPending] = useState([]);
  const [trend, setTrend] = useState(null);
  const [note, setNote] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState(null);

  const isGuest = !user || user.is_guest;

  useEffect(() => {
    if (isGuest) {
      setPending([]);
      return undefined;
    }
    let cancelled = false;
    // 追蹤是附加功能：失敗就不顯示，不打擾問診
    client.get('/api/v1/checkins/pending', { timeout: 20000 })
      .then(({ data }) => { if (!cancelled) setPending(Array.isArray(data) ? data : []); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [isGuest, user?.id, refreshKey]);

  // 一次只問最近的一筆
  const current = pending[0];
  if (isGuest || (!current && !result)) return null;

  const next = () => {
    setPending((list) => list.slice(1));
    setTrend(null);
    setNote('');
    setError('');
  };

  const submit = async () => {
    if (!trend || submitting) return;
    setSubmitting(true);
    setError('');
    try {
      const { data } = await client.post(
        `/api/v1/checkins/${current.session_id}`,
        { trend, note: note.trim() || null },
      );
      cancelCheckinReminder(current.session_id);
      setResult(data);
      next();
    } catch (err) {
      // 409 代表已經回覆過，直接換下一筆
      if (err.response?.status === 409) next();
      else setError('暫時無法送出，請稍後再試。症狀變嚴重時請直接就醫。');
    } finally {
      setSubmitting(false);
    }
  };

  const dismiss = async () => {
    try {
      await client.post(`/api/v1/checkins/${current.session_id}/dismiss`, null, { timeout: 20000 });
      cancelCheckinReminder(current.session_id);
    } catch {
      // 略過失敗不影響使用：下次開啟時會再問一次
    }
    next();
  };

  // ------------------------------------------
  // 回覆結果
  // ------------------------------------------
  if (result) {
    const stop = result.should_stop_normal_flow;
    return (
      <View
        style={[styles.card, stop && styles.cardAlert]}
        accessibilityRole={stop ? 'alert' : undefined}
      >
        <View style={[styles.badge, { backgroundColor: LEVEL_COLORS[result.risk_level] || t.muted }]}>
          <Text style={styles.badgeText}>{result.risk_label}</Text>
        </View>
        <Text style={styles.body}>{result.message}</Text>

        {result.risk_level === 'emergency' && (
          <EmergencyResources location={location} city={city} safety={result.safety} />
        )}

        <View style={styles.actions}>
          {!stop && onStartConsultation && (
            <TouchableOpacity style={styles.secondary} onPress={onStartConsultation} accessibilityRole="button">
              <Text style={styles.secondaryText}>重新問診</Text>
            </TouchableOpacity>
          )}
          <TouchableOpacity style={styles.primary} onPress={() => setResult(null)} accessibilityRole="button">
            <Text style={styles.primaryText}>知道了</Text>
          </TouchableOpacity>
        </View>

        <Text style={styles.disclaimer}>這是就醫建議的更新，不是疾病診斷。</Text>
      </View>
    );
  }

  // ------------------------------------------
  // 追蹤問題
  // ------------------------------------------
  return (
    <View style={styles.card} accessibilityLabel="問診後追蹤">
      <Text style={styles.title}>上次問診後，症狀有變化嗎？</Text>
      <Text style={styles.meta}>
        {dateText(current.created_at)}
        {current.suggested_department ? ` · ${current.suggested_department}` : ''}
      </Text>

      {!!current.original_symptom && (
        <Text style={styles.muted} numberOfLines={3}>當時描述：{current.original_symptom}</Text>
      )}

      <View style={styles.trendRow} accessibilityRole="radiogroup">
        {TRENDS.map((option) => {
          const active = trend === option.value;
          return (
            <TouchableOpacity
              key={option.value}
              style={[styles.trendButton, active && styles.trendButtonActive]}
              onPress={() => setTrend(option.value)}
              accessibilityRole="radio"
              accessibilityState={{ checked: active }}
            >
              <Text style={[styles.trendText, active && styles.trendTextActive]}>{option.label}</Text>
            </TouchableOpacity>
          );
        })}
      </View>

      <TextInput
        style={styles.input}
        value={note}
        onChangeText={setNote}
        maxLength={2000}
        multiline
        placeholder="想補充的狀況（選填），例如：開始發燒、晚上痛到睡不著"
        placeholderTextColor={t.muted}
        accessibilityLabel="補充描述"
      />

      {!!error && <Text style={styles.error}>{error}</Text>}

      <View style={styles.actions}>
        <TouchableOpacity style={styles.secondary} onPress={dismiss} disabled={submitting} accessibilityRole="button">
          <Text style={styles.secondaryText}>不用了</Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={[styles.primary, (!trend || submitting) && styles.primaryDisabled]}
          onPress={submit}
          disabled={!trend || submitting}
          accessibilityRole="button"
        >
          {submitting
            ? <ActivityIndicator color="#fff" />
            : <Text style={styles.primaryText}>送出</Text>}
        </TouchableOpacity>
      </View>
    </View>
  );
}


const makeStyles = (s) => StyleSheet.create({
  card: {
    alignSelf: 'stretch',
    backgroundColor: t.panel,
    borderWidth: s.border,
    borderColor: s.borderStrong,
    borderRadius: s.radius,
    padding: s.pad,
    marginBottom: s.gapLg,
    gap: s.gap,
  },
  cardAlert: {
    borderColor: t.danger,
    backgroundColor: '#FEF2F2',
  },
  title: {
    fontSize: s.subtitle,
    lineHeight: s.lineSubtitle,
    fontWeight: '700',
    color: s.textStrong,
  },
  meta: {
    fontSize: s.caption,
    color: t.muted,
  },
  body: {
    fontSize: s.body,
    lineHeight: s.lineBody,
    color: s.textStrong,
  },
  muted: {
    fontSize: s.body,
    lineHeight: s.lineBody,
    color: t.muted,
  },
  trendRow: {
    flexDirection: 'row',
    gap: s.gap,
  },
  trendButton: {
    flex: 1,
    minHeight: s.touch,
    borderRadius: s.radius,
    borderWidth: s.border,
    borderColor: s.borderStrong,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: t.panel,
  },
  trendButtonActive: {
    backgroundColor: t.userBubble,
    borderColor: t.userBubble,
  },
  trendText: {
    fontSize: s.body,
    fontWeight: '600',
    color: s.textStrong,
  },
  trendTextActive: {
    color: '#fff',
  },
  input: {
    minHeight: s.touch * 1.6,
    borderWidth: s.border,
    borderColor: s.borderStrong,
    borderRadius: s.radius,
    padding: s.gapLg,
    fontSize: s.input,
    color: s.textStrong,
    textAlignVertical: 'top',
  },
  actions: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: s.gap,
  },
  primary: {
    minHeight: s.touch,
    minWidth: s.touch * 2,
    paddingHorizontal: s.pad,
    borderRadius: s.radius,
    backgroundColor: t.userBubble,
    alignItems: 'center',
    justifyContent: 'center',
  },
  primaryDisabled: {
    backgroundColor: s.borderStrong,
  },
  primaryText: {
    color: '#fff',
    fontSize: s.body,
    fontWeight: '700',
  },
  secondary: {
    minHeight: s.touch,
    paddingHorizontal: s.pad,
    borderRadius: s.radius,
    borderWidth: s.border,
    borderColor: s.borderStrong,
    alignItems: 'center',
    justifyContent: 'center',
  },
  secondaryText: {
    color: t.muted,
    fontSize: s.body,
  },
  badge: {
    alignSelf: 'flex-start',
    paddingHorizontal: s.gapLg,
    paddingVertical: 2,
    borderRadius: 999,
  },
  badgeText: {
    color: '#fff',
    fontSize: s.caption,
    fontWeight: '700',
  },
  error: {
    color: t.danger,
    fontSize: s.caption,
  },
  disclaimer: {
    color: t.muted,
    fontSize: s.caption,
  },
});
