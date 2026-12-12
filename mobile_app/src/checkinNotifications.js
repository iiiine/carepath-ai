// src/checkinNotifications.js
//
// 問診後追蹤回訪的本機提醒。
//
// 用手機本機排程通知，不走伺服器推播：不需要 Firebase 憑證與推播 token，
// 後端也不必跑排程。代價是換手機或重灌後提醒不會跟過去，
// 但追蹤卡片本身由後端推算，打開 App 一樣看得到。
//
// 延遲時間對齊後端 backend/symptom_checkin.py 的 CHECKIN_DELAY：
// 儘快就醫 24 小時、一般 48 小時。改其中一邊要同步改另一邊。
//
// 用 TIME_INTERVAL 而非 DATE 觸發：Android 12 以上的精確時間觸發
// 需要額外的 SCHEDULE_EXACT_ALARM 權限，追蹤提醒差幾分鐘沒有影響。
//
// ponytail: 一個模組幾個函式，不做通知服務抽象。

import { Platform } from 'react-native';
import * as Notifications from 'expo-notifications';

const CHANNEL_ID = 'checkin';

const DELAY_HOURS = {
  standard: 48,
  urgent: 24,
};


// App 在前景時也顯示通知（沒有 handler 的話前景不會顯示）。
// 模組載入時就會執行，Web 沒有本機通知，跳過以免在 Web 預覽時拋錯。
if (Platform.OS !== 'web') {
  Notifications.setNotificationHandler({
    handleNotification: async () => ({
      shouldShowBanner: true,
      shouldShowList: true,
      shouldPlaySound: true,
      shouldSetBadge: false,
    }),
  });
}


async function ensurePermission() {
  // Android 13 以上要先建立頻道，權限詢問才會出現
  if (Platform.OS === 'android') {
    await Notifications.setNotificationChannelAsync(CHANNEL_ID, {
      name: '問診後追蹤提醒',
      importance: Notifications.AndroidImportance.HIGH,
    });
  }

  const current = await Notifications.getPermissionsAsync();
  if (current.granted) return true;
  if (!current.canAskAgain) return false;

  const requested = await Notifications.requestPermissionsAsync();
  return requested.granted;
}


/**
 * 問診完成並存檔後，排一個追蹤提醒。
 *
 * 只對有 session_id 的問診排（會員、已保存）；
 * 緊急與無法完成評估的問診不會走到完成存檔，也就不會排。
 * 任何失敗都吞掉：提醒是附加功能，不能讓問診結果顯示失敗。
 */
export async function scheduleCheckinReminder(sessionId, riskLevel) {
  if (Platform.OS === 'web' || !sessionId) return;

  const hours = DELAY_HOURS[riskLevel];
  if (!hours) return;

  try {
    if (!(await ensurePermission())) return;

    await Notifications.scheduleNotificationAsync({
      identifier: `checkin-${sessionId}`,
      content: {
        title: 'CarePath AI 追蹤關心',
        body: '上次問診後，症狀有好一點嗎？點這裡告訴我們，變嚴重時會更新就醫建議。',
        data: { type: 'checkin', sessionId },
      },
      trigger: {
        type: Notifications.SchedulableTriggerInputTypes.TIME_INTERVAL,
        seconds: hours * 60 * 60,
        channelId: CHANNEL_ID,
      },
    });
  } catch (error) {
    console.warn('排程追蹤提醒失敗:', error?.message);
  }
}


/** 已回覆或略過的追蹤，取消還沒跳出的提醒。 */
export async function cancelCheckinReminder(sessionId) {
  if (Platform.OS === 'web' || !sessionId) return;
  try {
    await Notifications.cancelScheduledNotificationAsync(`checkin-${sessionId}`);
  } catch {
    // 本來就沒有排或已經跳出過，不需處理
  }
}


/**
 * 使用者點了追蹤提醒時呼叫 onOpen。
 *
 * 冷啟動（App 是被通知叫起來的）與 App 已開啟兩種情況都處理。
 * 回傳取消訂閱的函式。
 */
export function subscribeCheckinTaps(onOpen) {
  if (Platform.OS === 'web') return () => {};

  const handle = (response) => {
    const data = response?.notification?.request?.content?.data;
    if (
      data?.type === 'checkin'
      && response.actionIdentifier === Notifications.DEFAULT_ACTION_IDENTIFIER
    ) {
      onOpen(data.sessionId);
    }
  };

  Notifications.getLastNotificationResponseAsync()
    .then((response) => {
      if (!response) return;
      handle(response);
      // 清掉，避免之後每次開 App 都當成剛點過
      return Notifications.clearLastNotificationResponseAsync();
    })
    .catch(() => {});

  const subscription =
    Notifications.addNotificationResponseReceivedListener(handle);

  return () => subscription.remove();
}
