// src/screens/ConsultScreen.js
import React, { useState, useContext, useRef, useEffect, useMemo } from 'react';
import { 
  View, Text, TextInput, TouchableOpacity, StyleSheet, 
  KeyboardAvoidingView, Platform, ScrollView, Alert, Linking, Image,
  Modal, Animated, TouchableWithoutFeedback, PanResponder, Pressable, ActivityIndicator
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useNavigation, useRoute } from '@react-navigation/native';
import * as Location from 'expo-location';
import NearbyHospitalMap from '../components/NearbyHospitalMap';
import Slider from '@react-native-community/slider';

import { AuthContext } from '../context/AuthContext';
import { t } from '../theme';
import { useElderMode } from '../context/ElderModeContext';
import Icon from '@react-native-vector-icons/material-design-icons';
import client from '../api/client';
import VisitSummaryPanel from './VisitSummaryPanel';
import SafetyAuditPanel from '../components/SafetyAuditPanel';
import EmergencyResources from '../components/EmergencyResources';
import DoctorScheduleInfo from '../components/DoctorScheduleInfo';
import { useSpeechInput } from '../hooks/useSpeechInput';
import { useSpeechOutput } from '../hooks/useSpeechOutput';
import CheckinCard from '../components/CheckinCard';
import { scheduleCheckinReminder, subscribeCheckinTaps } from '../checkinNotifications';

const MAX_SYMPTOM_CHARS = 2000;

function formatHospitalDistance(hospital) {
  const meters = hospital?.distance_meters;
  if (
    hospital?.distance_reference !== 'provided_coordinates'
    || typeof meters !== 'number'
    || !Number.isFinite(meters)
    || meters < 0
  ) return '';
  return meters >= 1000 ? `${(meters / 1000).toFixed(1)} 公里` : `${meters} 公尺`;
}

function hospitalNavigationUrl(hospital) {
  const destination = [hospital?.name, hospital?.address].filter(Boolean).join(' ');
  return `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(destination)}`;
}

const CITIES = [
  '臺北市', '新北市', '桃園市', '臺中市', '臺南市', '高雄市',
  '基隆市', '新竹市', '新竹縣', '苗栗縣', '彰化縣', '南投縣',
  '雲林縣', '嘉義市', '嘉義縣', '屏東縣', '宜蘭縣', '花蓮縣',
  '臺東縣', '澎湖縣', '金門縣', '連江縣',
];

// ============================================================
// 快捷症狀
// ============================================================
//
// 預設值：新會員、訪客、或縱向分析取不到資料時使用。
// 個人化：會員的「常問症狀」排在前面，不足的名額用預設值補齊。
//
// 之所以是補齊而不是整組替換：後端 analyze_recurring_symptoms()
// 要求同一症狀出現兩次以上才算常問，因此新會員會有很長一段時間
// 拿到空陣列。整組替換會讓快捷列時有時無，補齊制則讓新會員看到的
// 畫面跟現在完全一樣。
// ============================================================

const DEFAULT_QUICK_SYMPTOMS = ['頭痛', '發燒', '喉嚨痛', '肚子痛', '皮膚起疹', '牙齒痛'];

const QUICK_SYMPTOM_LIMIT = 6;

// 後端的症狀概念用臨床用語，預設快捷用口語，兩者指同一件事。
// 不做對應的話，會員問過「肚子痛」會同時出現「腹痛」與「肚子痛」兩顆標籤。
// 統一換成口語說法：既能去重，也符合本 app 的高齡友善取向。
//
// 只涵蓋預設六項會撞到的詞。對應來源是
// longitudinal_intelligence.py 的症狀概念詞庫，該處若調整這兩個詞要一起改。
const QUICK_SYMPTOM_ALIASES = {
  腹痛: '肚子痛',
  牙痛: '牙齒痛',
};

// 縱向分析的時間窗。快捷標籤只需要近期習慣，不必拉滿 365 天。
const QUICK_SYMPTOM_WINDOW_DAYS = 90;

// 純函式：合併常問症狀與預設值，回傳含來源標記的清單。
// personalized 供畫面決定要不要上淡底色，不影響送出的文字。
// 後端已依 session_count 由多到少排序，這裡不重排。
const mergeQuickSymptoms = (recurringSymptoms) => {
  const merged = [];
  const seen = new Set();

  const push = (label, personalized) => {
    const raw = typeof label === 'string' ? label.trim() : '';
    const text = QUICK_SYMPTOM_ALIASES[raw] || raw;
    if (!text || seen.has(text)) return;
    seen.add(text);
    merged.push({ label: text, personalized });
  };

  (Array.isArray(recurringSymptoms) ? recurringSymptoms : []).forEach((item) => push(item?.symptom, true));
  DEFAULT_QUICK_SYMPTOMS.forEach((label) => push(label, false));

  return merged.slice(0, QUICK_SYMPTOM_LIMIT);
};

// 仿 Gemini 的起伏點點動畫元件
// 等多久才顯示「伺服器喚醒中」。設 6 秒是因為後端暖機時整輪問診約 3~5 秒，
// 太短會在正常回應時誤跳提示，反而讓人以為系統很慢。
const WAKE_HINT_DELAY = 6000;

const TypingIndicator = () => {
  const { s } = useElderMode();
  const styles = useMemo(() => makeStyles(s), [s]);
  const dot1 = useRef(new Animated.Value(0)).current;
  const dot2 = useRef(new Animated.Value(0)).current;
  const dot3 = useRef(new Animated.Value(0)).current;

  // 後端在免費方案上閒置會休眠，冷啟動要等數十秒。單純轉圈會讓人以為當掉，
  // 等超過 WAKE_HINT_DELAY 就補一行說明，讓使用者知道是在等而不是壞了。
  const [showWakeHint, setShowWakeHint] = useState(false);

  useEffect(() => {
    const timer = setTimeout(() => setShowWakeHint(true), WAKE_HINT_DELAY);
    return () => clearTimeout(timer);
  }, []);

  useEffect(() => {
    const animate = () => {
      Animated.loop(
        Animated.stagger(150, [
          Animated.sequence([
            Animated.timing(dot1, { toValue: 1, duration: 250, useNativeDriver: true }),
            Animated.timing(dot1, { toValue: 0, duration: 250, useNativeDriver: true })
          ]),
          Animated.sequence([
            Animated.timing(dot2, { toValue: 1, duration: 250, useNativeDriver: true }),
            Animated.timing(dot2, { toValue: 0, duration: 250, useNativeDriver: true })
          ]),
          Animated.sequence([
            Animated.timing(dot3, { toValue: 1, duration: 250, useNativeDriver: true }),
            Animated.timing(dot3, { toValue: 0, duration: 250, useNativeDriver: true })
          ])
        ])
      ).start();
    };
    animate();
  }, []);

  const getStyle = (dot) => ({
    transform: [{ translateY: dot.interpolate({ inputRange: [0, 1], outputRange: [0, -6] }) }],
    opacity: dot.interpolate({ inputRange: [0, 1], outputRange: [0.4, 1] })
  });

  return (
    <View>
      <View style={styles.typingContainer}>
        <Animated.View style={[styles.typingDot, getStyle(dot1)]} />
        <Animated.View style={[styles.typingDot, getStyle(dot2)]} />
        <Animated.View style={[styles.typingDot, getStyle(dot3)]} />
      </View>
      {showWakeHint && (
        <Text style={styles.wakeHintText}>
          伺服器喚醒中，首次連線約需一分鐘，請稍候…
        </Text>
      )}
    </View>
  );
};

// 摺疊/全螢幕包裝元件
const CollapsibleBox = ({ title, icon, children, defaultExpanded = true, maxHeight = 350 }) => {
  // 級距直接取自 context，不再由外部傳 isElder 進來
  const { elderMode, s } = useElderMode();
  const styles = useMemo(() => makeStyles(s), [s]);
  const [expanded, setExpanded] = useState(defaultExpanded);
  return (
    <View style={styles.modernCard}>
      <TouchableOpacity activeOpacity={0.7} onPress={() => setExpanded(!expanded)} style={styles.cardHeaderRow}>
        <View style={{ flexDirection: 'row', alignItems: 'center' }}>
          <Text style={styles.cardIcon}>{icon}</Text>
          <Text style={styles.resultTitle}>{title}</Text>
        </View>
        <View style={styles.expandBox}>
          <Text style={styles.expandBoxText}>{expanded ? '收合' : '展開'}</Text>
        </View>
      </TouchableOpacity>
      {expanded && (
        <>
          <View style={styles.divider} />
          <View style={{ maxHeight: elderMode ? maxHeight * 1.5 : maxHeight }}>
            <ScrollView nestedScrollEnabled={true} contentContainerStyle={{ paddingRight: 4 }}>
              {children}
            </ScrollView>
          </View>
        </>
      )}
    </View>
  );
};

export default function ConsultScreen() {
  const navigation = useNavigation();
  const route = useRoute();
  const insets = useSafeAreaInsets();
  const { user, logout } = useContext(AuthContext);
  const scrollViewRef = useRef(); 
  
  const [inputText, setInputText] = useState('');
  const [inputFocused, setInputFocused] = useState(false);
  const [loading, setLoading] = useState(false);
  const [painLevel, setPainLevel] = useState(3);
  
  const [userLocation, setUserLocation] = useState(null);
  const [locationStatus, setLocationStatus] = useState('loading');
  const [selectedCity, setSelectedCity] = useState('');
  const [cityPickerVisible, setCityPickerVisible] = useState(false);
  const [history, setHistory] = useState([]);
  const [messages, setMessages] = useState([
    { role: 'model', content: '您好！我是 CarePath AI，請在下方選擇您不舒服的程度。您今天哪裡不舒服呢？' }
  ]);
  const [diagnosisResult, setDiagnosisResult] = useState(null);

  // 🎯 亮點功能狀態：高齡友善、安全阻斷、就醫摘要Modal
  // 高齡友善模式已抽到 context，所有畫面共用同一個開關
  const { elderMode, s, toggleElderMode } = useElderMode();
  const styles = useMemo(() => makeStyles(s), [s]);
  // 語音對話模式：說完直接送出，但走的仍是同一個 handleSendMessage
  // → /diagnose → Safety Pipeline，不另開路徑。聽到的字會原樣出現在對話泡泡裡。
  // 一般模式維持原本行為：辨識結果放進輸入框，確認後再按送出。
  const [voiceMode, setVoiceMode] = useState(false);
  const speech = useSpeechInput({
    onText: (spoken) => {
      const current = inputText.trimEnd();
      const combined = (current ? `${current}，${spoken}` : spoken).slice(0, MAX_SYMPTOM_CHARS);
      if (voiceMode) {
        handleSendMessage(combined);
        return;
      }
      setInputText(combined);
    },
  });
  // 語音朗讀：只念後端回來的 AI 回覆（已經過 Safety Pipeline）
  const tts = useSpeechOutput({ rate: elderMode ? 0.9 : 1 });
  const [safetyAlert, setSafetyAlert] = useState(null);
  const [latestSafety, setLatestSafety] = useState(null);
  const [conversationId, setConversationId] = useState({ userId: null, id: null });
  const [summaryModalVisible, setSummaryModalVisible] = useState(false);

  // 🎯 核心修復：如果沒有資料庫 sessionId (例如訪客問診)，就採用臨時本地快取，確保訪客也能看摘要！
  const [tempSummaryData, setTempSummaryData] = useState(null);

  // 問診後追蹤回訪：點了提醒通知就回到這個畫面並重新抓待追蹤清單
  const [checkinRefreshKey, setCheckinRefreshKey] = useState(0);
  useEffect(() => subscribeCheckinTaps(() => {
    navigation.navigate('Consult');
    setCheckinRefreshKey((key) => key + 1);
  }), [navigation]);

  const sessionId = route.params?.sessionId || diagnosisResult?.session_id;
  // 快捷標籤：只存後端回來的常問症狀原始資料，實際清單由 useMemo 推導。
  //
  // 連同 userId 一起存的理由：訪客、登出、換帳號都只要靠推導條件擋掉，
  // 不需要在 effect 裡同步 setState 清空（那會造成串聯 render），
  // 也不會讓上一個帳號的常問症狀閃現在下一個帳號的畫面上。
  const [recurringSymptoms, setRecurringSymptoms] = useState({ userId: null, items: [] });

  const isMember = !!user && !user.is_guest;

  // 先渲染預設值，個人化資料回來後再換掉。
  // 刻意不擋畫面：問診是主要入口，快捷標籤不值得讓使用者等一個網路來回。
  const quickSymptoms = useMemo(
    () => mergeQuickSymptoms(
      isMember && recurringSymptoms.userId === user?.id ? recurringSymptoms.items : []
    ),
    [isMember, recurringSymptoms, user?.id]
  );

  const [isDrawerOpen, setIsDrawerOpen] = useState(false);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const slideAnim = useRef(new Animated.Value(-300)).current; 

  // onClosed 會在關閉動畫真的跑完、Modal 也卸載之後才呼叫
  const toggleDrawer = (open, onClosed) => {
    if (open) {
      setIsDrawerOpen(true);
      Animated.timing(slideAnim, { toValue: 0, duration: 250, useNativeDriver: true }).start();
    } else {
      Animated.timing(slideAnim, { toValue: -300, duration: 250, useNativeDriver: true }).start(() => {
        setIsDrawerOpen(false);
        if (onClosed) onClosed();
      });
    }
  };

  const handleNavigate = (screenName) => {
    // ponytail: 一定要等抽屜的 Modal 真的關掉再跳頁，不用 setTimeout 猜時間。
    // 側邊欄放在 Modal 裡，若 Modal 尚未卸載就導覽，它會蓋在新畫面上方，
    // 使用者看到的就是一片空白。之前的假等 600ms 只是碰巧蓋過這個競態。
    // 也不再顯示「跳轉中」浮層——目的地畫面自己會顯示載入狀態。
    toggleDrawer(false, () => navigation.navigate(screenName));
  };

  const edgePanResponder = useRef(
    PanResponder.create({
      onMoveShouldSetPanResponder: (evt, gestureState) => gestureState.dx > 15 && gestureState.moveX < 40,
      onPanResponderRelease: (evt, gestureState) => { if (gestureState.dx > 30) toggleDrawer(true); }
    })
  ).current;

  const drawerPanResponder = useRef(
    PanResponder.create({
      onMoveShouldSetPanResponder: (evt, gestureState) => gestureState.dx < -10,
      onPanResponderRelease: (evt, gestureState) => { if (gestureState.dx < -30) toggleDrawer(false); }
    })
  ).current;

  useEffect(() => {
    handleResetChat();
  }, [user]);

  // 讀取會員常問症狀，填入快捷標籤。
  // 訪客不打這支 API——後端一定回 403，沒必要每次進畫面都製造一筆失敗請求。
  // 任何失敗都靜默不處理：清單自然維持預設值，快捷標籤是輔助功能，不該干擾問診。
  useEffect(() => {
    if (!isMember) return;

    const userId = user?.id;
    let cancelled = false;

    (async () => {
      try {
        const response = await client.get('/api/v1/longitudinal', {
          params: { window_days: QUICK_SYMPTOM_WINDOW_DAYS },
        });
        if (cancelled) return;
        if (response.data?.status !== 'success') return;
        // recurring_symptoms 巢狀在 analysis 底下，與 LongitudinalHealthPanel 讀法一致
        const items = response.data.analysis?.recurring_symptoms;

        // 「查無常問症狀」會回空陣列；完全沒有這個欄位代表回傳結構跟預期不符。
        // 靜默退回預設值會讓這種錯誤看不出來，因此這裡明確警告。
        if (!Array.isArray(items)) {
          console.warn('⚠️ 縱向分析回傳缺少 analysis.recurring_symptoms，快捷標籤沿用預設值');
          return;
        }

        setRecurringSymptoms({ userId, items });
      } catch (err) {
        if (!cancelled) {
          console.log('⚠️ 常問症狀載入失敗，快捷標籤退回預設值', err?.response?.status || err?.message);
        }
      }
    })();

    return () => { cancelled = true; };
  }, [isMember, user?.id]);

  useEffect(() => {
    (async () => {
      setLocationStatus('loading');
      try {
        let { status } = await Location.requestForegroundPermissionsAsync();
        if (status !== 'granted') {
          setUserLocation(null);
          setLocationStatus(status === 'denied' ? 'denied' : 'unavailable');
          return;
        }
        let location = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced });
        setUserLocation({ latitude: location.coords.latitude, longitude: location.coords.longitude });
        setLocationStatus('success');
      } catch (error) {
        console.error('取得目前位置失敗：', error);
        setUserLocation(null);
        setLocationStatus('unavailable');
      }
    })();
  }, []);

  useEffect(() => {
    if (route.params?.sessionId) loadHistoricalSession(route.params.sessionId);
  }, [route.params?.sessionId]);

  const loadHistoricalSession = async (id) => {
    try {
      setLoading(true);
      setLoadingHistory(true);
      const res = await client.get('/api/v1/history');
      const sessionList = Array.isArray(res.data) ? res.data : [];
      const targetSession = sessionList.find(session => String(session.id) === String(id));
      
      if (!targetSession) {
        Alert.alert('提示', '找不到該筆歷史紀錄');
        return;
      }

      const savedHistory = Array.isArray(targetSession.history) ? targetSession.history : [];
      setMessages(savedHistory.length > 0 ? savedHistory : [{ role: 'model', content: '（尚無對話內容）' }]);
      setHistory(savedHistory);
      setPainLevel(targetSession.pain_level ?? 3);
      setSafetyAlert(null);
      setLatestSafety(null);
      setConversationId({ userId: null, id: null });
      
      setDiagnosisResult({
        session_id: id,
        status: 'completed',
        is_complete: true,
        symptom: targetSession.original_symptom || targetSession.symptom_text || '',
        suggested_department: targetSession.suggested_department || '一般科',
        possible_causes: Array.isArray(targetSession.possible_causes) ? targetSession.possible_causes : [],
        nearby_medical_resources: Array.isArray(targetSession.nearby_medical_resources) ? targetSession.nearby_medical_resources : [],
        message: ''
      });
      
    } catch (error) {
      console.error('讀取歷史紀錄失敗:', error);
      Alert.alert('提示', '無法載入該筆紀錄，請確認網路連線');
    } finally {
      setLoading(false);
      setLoadingHistory(false);
    }
  };

  // 語音對話循環：送出 → 念出 AI 回覆 → 念完自動開始聽 → 說完自動送出。
  // 只有「這次送出換來的回覆」才念，載入歷史紀錄不會突然念起舊訊息。
  // 緊急警示照樣念出來，但念完不再聽 —— 那時該做的是就醫，不是繼續問診。
  const awaitingVoiceReplyRef = useRef(false);

  useEffect(() => {
    if (!voiceMode || loading || !awaitingVoiceReplyRef.current) return;
    awaitingVoiceReplyRef.current = false;

    const last = messages[messages.length - 1];
    if (last?.role !== 'model') return;

    const keepTalking = !safetyAlert && !diagnosisResult;
    tts.speak(last.content, {
      onEnd: () => {
        if (keepTalking) speech.start();
      },
    });
  }, [voiceMode, loading, messages, safetyAlert, diagnosisResult, tts, speech]);

  const handleToggleVoiceMode = () => {
    if (voiceMode) {
      setVoiceMode(false);
      tts.cancel();
      speech.abort();
      return;
    }

    setVoiceMode(true);
    if (loading || safetyAlert || diagnosisResult) return;

    tts.speak('語音對話已開啟。請說出您哪裡不舒服，說完停一下，我會自動送出。', {
      onEnd: () => speech.start(),
    });
  };

  const handleSendMessage = async (textToSubmit = inputText) => {
    if (!textToSubmit.trim() || loading || safetyAlert) return;
    if (textToSubmit.trim().length > MAX_SYMPTOM_CHARS) {
      Alert.alert('文字過長', `症狀描述最多 ${MAX_SYMPTOM_CHARS} 字，請刪減後再送出。`);
      return;
    }
    const userText = textToSubmit.trim();
    speech.abort();
    // AI 還在念上一則時使用者就開口或送出，以使用者為準
    tts.cancel();
    awaitingVoiceReplyRef.current = voiceMode;
    setInputText(''); 
    setMessages(prev => [...prev, { role: 'user', content: userText }]);
    setLoading(true);

    try {
      const lat = selectedCity ? null : userLocation?.latitude ?? null;
      const lng = selectedCity ? null : userLocation?.longitude ?? null;
      const response = await client.post('/api/v1/diagnose', {
        pain_level: Number(painLevel),
        symptom_text: userText,
        user_latitude: lat,
        user_longitude: lng,
        user_city: selectedCity || null,
        conversation_id: isMember && conversationId.userId === user?.id ? conversationId.id : null,
        history,
      });

      const data = response.data;
      setLatestSafety(data.safety ?? null);
      if (data.conversation_id && isMember) {
        setConversationId({ userId: user?.id ?? null, id: data.conversation_id });
      }
      
      // 🎯 安全優先設計：緊急安全阻斷
      if (data.status === 'safety_alert') {
        setSafetyAlert(data);
        setMessages(prev => [...prev, { role: 'model', content: data.message }]);
        setHistory(data.history || []);
        setLoading(false);
        return;
      }

      setMessages(prev => [...prev, { role: 'model', content: data.message }]);
      
      if (!data.is_complete) {
        setHistory(data.history || []);
      } else {
        setDiagnosisResult(data);

        // 有 session_id 代表會員且已存檔，才排追蹤提醒（訪客沒有可追蹤的紀錄）
        if (data.session_id) {
          scheduleCheckinReminder(data.session_id, data.safety?.risk_level);
        }

        // 🎯 核心優化：新問診結束後，如果後端沒有生成 session_id (例如訪客)，
        // 則直接為 VisitSummaryPanel 組裝本次的暫存摘要資料，達到100%平權體驗！
        if (!data.session_id) {
          const user_age = user && !user.is_guest ? (user.age || '未填') : '未提供';
          const user_gender = user && !user.is_guest ? (user.gender || '未填') : '未提供';

          setTempSummaryData({
            status: "success",
            summary: {
              session_id: null,
              session_created_at: new Date().toISOString(),
              chief_complaint: data.symptom || userText,
              pain_level: Number(painLevel),
              recommended_department: data.suggested_department || '一般科',
              possible_causes: Array.isArray(data.possible_causes) ? data.possible_causes : [],
              possible_causes_disclaimer: "以上僅為 AI 初步分流評估，並非最終疾病診斷。",
              handoff_text: `【CarePath AI 臨床分流摘要】\n主訴症狀：${data.symptom || userText}\n自評不適度：${painLevel}/5\n建議就診科別：${data.suggested_department || '一般科'}\n可能原因：${(data.possible_causes || []).join('、')}\n\n* 請將此摘要出示給醫療診間護理人員或醫師參考。`,
              disclaimer: "此摘要僅供就醫溝通參考，不能取代醫師問診、檢查與正式診斷。",
              safety: {
                risk_level: "standard",
                risk_label: "一般",
                safety_action: "目前安全篩檢無即時高危險警訊，可依推薦科別就醫諮詢。",
                red_flags: []
              },
              patient_context: {
                has_profile_data: false,
                age: user_age,
                biological_sex: user_gender,
                allergies: [],
                medications: [],
                chronic_conditions: []
              },
              symptom_course: {
                patient_statements: [data.symptom || userText]
              }
            }
          });
        } else {
          setTempSummaryData(null); // 會員正常走 API 加載
        }
      }
    } catch (error) {
      setMessages(prev => [...prev, { role: 'model', content: '系統連線異常，請確認網路狀態。' }]);
    } finally {
      setLoading(false);
    }
  };

  const handleResetChat = () => {
    speech.abort();
    tts.cancel();
    navigation.setParams({ sessionId: undefined });
    setDiagnosisResult(null);
    setSafetyAlert(null);
    setLatestSafety(null);
    setConversationId({ userId: null, id: null });
    setTempSummaryData(null); // 重設暫存摘要
    setHistory([]);
    setMessages([{ role: 'model', content: '您好！我是 CarePath AI，請在下方選擇您不舒服的程度。您今天哪裡不舒服呢？' }]);
  };

  // 渲染氣泡，如果是高齡模式，除最後一筆外淡化
  const renderMessages = () => {
    const latestModelIdx = messages.reduce((acc, msg, i) => msg.role === 'model' ? i : acc, -1);
    
    return messages.map((msg, index) => {
      const isLatestModel = msg.role === 'model' && index === latestModelIdx;
      const isUser = msg.role === 'user';
      
      return (
        <View 
          key={index} 
          style={[
            styles.messageRow, 
            isUser ? styles.messageRowUser : styles.messageRowModel,
            elderMode && !isLatestModel && { opacity: 0.4 } // 高齡模式非當前問話淡化
          ]}
        >
          {msg.role === 'model' && (
            <Image source={require('../../assets/carepath-icon.png')} style={styles.avatarImage} resizeMode="contain" />
          )}
          <View 
            style={[
              styles.bubble, 
              isUser ? styles.bubbleUser : styles.bubbleModel,
              isLatestModel && elderMode && styles.bubbleLatestModelElder // 高齡當前突顯
            ]}
          >
            <Text 
              style={[
                isUser ? styles.bubbleTextUser : styles.bubbleTextModel,
                isLatestModel && elderMode && styles.bubbleTextLatestModelElder
              ]}
            >
              {msg.content}
            </Text>
          </View>
        </View>
      );
    });
  };

  return (
    <View style={styles.container}>
      
      {!isDrawerOpen && (
        <View {...edgePanResponder.panHandlers} style={styles.edgeTouchZone} />
      )}

      {/* 頂部標題 */}
      <View style={[styles.header, { paddingTop: Math.max(insets.top, 20) + 10 }]}>
        <View style={styles.userSection}>
          <TouchableOpacity
            onPress={() => toggleDrawer(true)}
            style={styles.menuButton}
            accessibilityLabel="開啟選單"
            accessibilityRole="button"
          >
            <Icon name="menu" size={s.title} color={t.text} />
          </TouchableOpacity>
          <View style={styles.avatar}>
            <Text style={styles.avatarText}>{user && !user.is_guest ? user.username.charAt(0).toUpperCase() : '訪'}</Text>
          </View>
          <Text style={styles.headerUser}>
            {user && !user.is_guest ? user.username : '訪客模式'}
          </Text>
        </View>
        
        <View style={{ flexDirection: 'row', gap: 8, alignItems: 'center' }}>
          {/* 高齡友善快速切換按鈕 */}
          <TouchableOpacity 
            onPress={toggleElderMode} 
            style={[styles.elderToggleBtn, elderMode && styles.elderToggleBtnActive]}
            accessibilityLabel="高齡模式"
            accessibilityRole="switch"
            accessibilityState={{ checked: elderMode }}
          >
            <Text style={[styles.elderToggleText, elderMode && styles.elderToggleTextActive]}>
              {elderMode ? '✓ 高齡模式' : '高齡模式'}
            </Text>
          </TouchableOpacity>

          {(diagnosisResult || safetyAlert) && (
            <TouchableOpacity onPress={handleResetChat} style={styles.resetButton}>
              <Text style={styles.resetButtonText}>新問診</Text>
            </TouchableOpacity>
          )}

          {user && !user.is_guest ? (
            <TouchableOpacity onPress={logout} style={styles.authButton}>
              <Text style={styles.authButtonText}>登出</Text>
                </TouchableOpacity>
          ) : (
            <TouchableOpacity onPress={() => navigation.navigate('Login')} style={styles.authButtonPrimary}>
              <Text style={styles.authButtonTextPrimary}>登入</Text>
                  </TouchableOpacity>
          )}
              </View>
            </View>
            
      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : 'height'} style={styles.keyboardView}>
        <ScrollView 
          ref={scrollViewRef}
          contentContainerStyle={[styles.scrollContent]}
          onContentSizeChange={() => scrollViewRef.current?.scrollToEnd({ animated: true })}
        >
          {messages.length === 1 && !loading && !route.params?.sessionId && (
            <View style={styles.welcomeSection}>
              <Image source={require('../../assets/carepath-wordmark.png')} style={styles.wordmarkImage} resizeMode="contain" />
              <Text style={styles.mainTitle}>今天哪裡不舒服？</Text>
              <Text style={styles.subTitle}>
                用您自己的話說就好，我會幫您判斷看哪一科，再找附近的醫院診所。
              </Text>
            </View>
          )}

          {/* 問診後追蹤回訪：沒有到期的追蹤時不顯示 */}
          {messages.length === 1 && !loading && !route.params?.sessionId && (
            <CheckinCard
              user={user}
              location={selectedCity ? null : userLocation}
              city={selectedCity}
              refreshKey={checkinRefreshKey}
              onStartConsultation={handleResetChat}
            />
          )}

          {/* 🎯 安全優先設計：緊急安全阻斷看板 */}
          {safetyAlert && (
            <View style={styles.safetyAlertContainer}>
              <View style={styles.safetyHeaderRow}>
                <View style={styles.safetyAlertIcon}><Text style={{ color: '#fff', fontWeight: '900', fontSize: 20 }}>!</Text></View>
                <Text style={styles.safetyAlertTitle}>醫療安全風險警報</Text>
                <View style={styles.safetyBadge}>
                  <Text style={styles.safetyBadgeText}>
                    {safetyAlert.safety?.risk_label || (safetyAlert.safety?.risk_level === 'emergency' ? '緊急' : '安全評估')}
                  </Text>
                </View>
              </View>

              <Text style={styles.safetyMessage}>
                {safetyAlert.safety?.safety_action || safetyAlert.message}
              </Text>

              {Array.isArray(safetyAlert.safety?.red_flags) && safetyAlert.safety.red_flags.length > 0 && (
                <View style={{ marginTop: 12 }}>
                  <Text style={styles.redFlagHeader}>偵測到的緊急症狀：</Text>
                  {safetyAlert.safety.red_flags.map((flag, idx) => (
                    <View key={idx} style={styles.redFlagItem}>
                      <Text style={styles.redFlagTitle}>• {flag.title || flag.code}</Text>
                      {flag.reason && <Text style={styles.redFlagDesc}>{flag.reason}</Text>}
                    </View>
                  ))}
                </View>
              )}

              <EmergencyResources
                location={userLocation}
                city={selectedCity}
                safety={safetyAlert.safety}
                onSelectCity={() => setCityPickerVisible(true)}
              />
              <TouchableOpacity onPress={handleResetChat} style={styles.safetyResetBtn}>
                <Text style={styles.safetyResetBtnText}>重新開始問診</Text>
              </TouchableOpacity>
            </View>
          )}

          {diagnosisResult ? (
            <View style={styles.resultSection}>
              {!elderMode && <SafetyAuditPanel safety={latestSafety} />}

              {!elderMode && (
                <CollapsibleBox title="對話紀錄" defaultExpanded={false} maxHeight={300}>
                  {renderMessages()}
                </CollapsibleBox>
              )}

              <CollapsibleBox title="診斷結果與建議" defaultExpanded={true}>
                <View style={styles.infoRow}>
                  <Text style={styles.infoLabel}>推薦科別</Text>
                  <View style={styles.badge}><Text style={styles.badgeText}>{diagnosisResult.suggested_department}</Text></View>
                </View>
                <View style={styles.infoRow}>
                  <Text style={styles.infoLabel}>可能原因</Text>
                  <Text style={styles.infoValue}>{Array.isArray(diagnosisResult.possible_causes) ? diagnosisResult.possible_causes.join('、') : ''}</Text>
                </View>

                {/* 🎯 AI 就醫摘要按鈕：不論有沒有資料庫 sessionId，只要問診完成即 100% 允許點擊！ */}
                {(sessionId || tempSummaryData) && (
                  <TouchableOpacity
                    style={styles.summaryTriggerBtn}
                    onPress={() => setSummaryModalVisible(true)}
                  >
                    <Text style={styles.summaryTriggerText}>
                      📄 開啟本次 AI 就醫摘要 (出示給醫師)
                    </Text>
                  </TouchableOpacity>
                )}
              </CollapsibleBox>

              <CollapsibleBox title="附近推薦醫療院所" defaultExpanded={true} maxHeight={600}>
                
                {Array.isArray(diagnosisResult.nearby_medical_resources) && diagnosisResult.nearby_medical_resources.length > 0 && (
                  (() => {
                    const topHospital = diagnosisResult.nearby_medical_resources[0];
                    const distance = formatHospitalDistance(topHospital);
                    return (
                      <View style={styles.topRecommendCard}>
                        <View style={styles.topRecommendHeader}>
                          <Image source={require('../../assets/carepath-icon.png')} style={styles.topRecommendMascot} resizeMode="contain" />
                          <View style={{ flex: 1 }}>
                            <View style={styles.topRecommendBadgeRow}>
                              <View style={styles.topBadge}><Text style={styles.topBadgeText}>最推薦</Text></View>
                              <Text style={styles.topBadgeSub}>
                                {distance
                                  ? '專長最符合、距離最近'
                                  : '依科別與專長匹配'}
                              </Text>
                            </View>
                            <Text style={styles.topHospitalName}>{topHospital.name}</Text>
                            <Text style={styles.topHospitalInfo}>
                              {topHospital.address} 
                              {distance ? ` · 約 ${distance}` : ''}
                            </Text>
                          </View>
                        </View>
                        <View style={styles.topRecommendActions}>
                          <TouchableOpacity onPress={() => Linking.openURL(hospitalNavigationUrl(topHospital))} style={styles.topActionBtnPrimary}>
                            <Text style={styles.topActionBtnTextPrimary}>導航前往</Text>
                          </TouchableOpacity>
                          {topHospital.phone && (
                            <TouchableOpacity onPress={() => Linking.openURL(`tel:${topHospital.phone}`)} style={styles.topActionBtn}>
                              <Text style={styles.topActionBtnText}>撥打電話</Text>
                            </TouchableOpacity>
                          )}
                        </View>
                      </View>
                    );
                  })()
                )}

                {/* 🎯 地圖修復與定位座標防禦 */}
                  <View style={styles.mapCard}>
                    <NearbyHospitalMap
                      style={styles.map}
                      userLocation={selectedCity ? null : userLocation}
                      hospitals={diagnosisResult.nearby_medical_resources}
                    />
                  </View>
                {Array.isArray(diagnosisResult.nearby_medical_resources) && diagnosisResult.nearby_medical_resources.map((hospital, idx) => {
                  const hasBookingUrl = hospital.booking_url?.trim() && /^https?:\/\//i.test(hospital.booking_url?.trim());
                  return (
                    <View key={idx} style={[styles.modernCard, { marginBottom: 12, shadowOpacity: 0.02, elevation: 1 }]}>
                      <View style={styles.hospitalHeaderRow}>
                        <View style={{ flex: 1, paddingRight: 10 }}>
                          <Text style={styles.hospitalName}>{hospital.name}</Text>
                          <Text style={styles.hospitalInfo}>{hospital.address}</Text>
                          {/* 健保署公告的一般門診時段，不代表當日必定開診 */}
                          {hospital.opening_hours?.summary ? (
                            <Text style={styles.hospitalHours}>
                              院方公告門診時段：{hospital.opening_hours.summary}
                            </Text>
                          ) : null}
                        </View>
                        {/* booking_url 是三態：網址 → 按鈕；說明文字 → 原文照顯示；
                            null → 我們沒有這家醫院的掛號資訊，只能請使用者洽院方。
                            不可把 null 講成「僅提供現場掛號」，那是我們不知道的事。 */}
                        {hasBookingUrl ? (
                          <TouchableOpacity onPress={() => Linking.openURL(hospital.booking_url)} style={styles.bookingBtn}>
                            <Text style={styles.bookingBtnText}>線上掛號</Text>
                          </TouchableOpacity>
                        ) : (
                          <Text style={styles.bookingNote}>
                            {hospital.booking_url?.trim() || '掛號方式請洽院方'}
                          </Text>
                        )}
                      </View>
                      <View style={styles.hospitalActions}>
                        {hospital.phone && (
                          <TouchableOpacity onPress={() => Linking.openURL(`tel:${hospital.phone}`)} style={styles.actionBtn}>
                            <Text style={styles.actionBtnText}>撥打電話</Text>
                          </TouchableOpacity>
                        )}
                        <TouchableOpacity onPress={() => Linking.openURL(hospitalNavigationUrl(hospital))} style={[styles.actionBtn, styles.actionBtnPrimary]}>
                          <Text style={styles.actionBtnTextPrimary}>開啟導航</Text>
                        </TouchableOpacity>
                      </View>
                      {/* 沒有醫師名單時仍要說明，不能整個區塊消失。
                          後端只在「該院有此科醫師」或「健保署公告該院設有此科」
                          兩種情況才會推薦，因此空清單一定屬於後者。 */}
                      <View style={styles.doctorSection}>
                        <Text style={styles.doctorSectionTitle}>推薦駐診醫師</Text>
                        {hospital.available_doctors && hospital.available_doctors.length > 0 ? (
                          hospital.available_doctors.map((doc, dIdx) => (
                            <View key={dIdx} style={styles.doctorRow}>
                              <Text style={styles.doctorName}>{doc.name} 醫師</Text>
                              <Text style={styles.doctorSpecialty}>專長：{doc.specialty}</Text>
                              <DoctorScheduleInfo
                                hospitalCode={hospital.hospital_code}
                                doctorName={doc.name}
                              />
                            </View>
                          ))
                        ) : (
                          <Text style={styles.doctorEmptyNote}>
                            本院設有{diagnosisResult.suggested_department || '該科別'}，但尚未取得醫師名單，實際門診請洽院方。
                          </Text>
                        )}
                      </View>
                    </View>
                  );
                })}
              </CollapsibleBox>
            </View>
          ) : (
            <>
              {renderMessages()}
              {!elderMode && <SafetyAuditPanel safety={latestSafety} />}
              {/* 載入歷史紀錄時已有全螢幕浮層，這裡不再重複顯示打字氣泡 */}
              {loading && !loadingHistory && (
                <View style={[styles.messageRow, styles.messageRowModel]}>
                  <Image source={require('../../assets/carepath-icon.png')} style={styles.avatarImage} resizeMode="contain" />
                  <View style={[styles.bubble, styles.bubbleModel]}>
                    <TypingIndicator />
                  </View>
                </View>
              )}
            </>
          )}
        </ScrollView>

        {!diagnosisResult && !safetyAlert && (
          <View style={styles.bottomSection}>
            {/* 單行橫向捲動：原本是置中換行，六個標籤會排成參差的 3+3 或 4+2，
                高齡模式字級放大後更亂。改成一行可滑，字級變動也不會重排。 */}
            {!inputFocused && (
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                style={styles.quickTagsScroll}
                contentContainerStyle={styles.quickTags}
                keyboardShouldPersistTaps="handled"
              >
                {quickSymptoms.map((item) => (
                  <TouchableOpacity
                    key={item.label}
                    style={[styles.tag, item.personalized && styles.tagPersonalized]}
                    onPress={() => setInputText(item.label)}
                    accessibilityRole="button"
                    accessibilityHint="填入輸入框，可再補充描述後送出"
                    accessibilityLabel={item.personalized ? `${item.label}，您常問的症狀` : item.label}
                  >
                    <View style={styles.tagInner}>
                      {item.personalized && (
                        <Icon name="history" size={s.caption + 2} color={t.userBubble} />
                      )}
                      <Text style={[styles.tagText, item.personalized && styles.tagTextPersonalized]}>
                        {item.label}
                      </Text>
                    </View>
                  </TouchableOpacity>
                ))}
              </ScrollView>
            )}

            <View style={styles.inputBox}>
              <TextInput
                style={styles.textInput}
                placeholder="傳訊息給 CarePath AI..."
                placeholderTextColor={t.muted}
                value={inputText}
                onChangeText={(text) => setInputText(text.slice(0, MAX_SYMPTOM_CHARS))}
                maxLength={MAX_SYMPTOM_CHARS}
                onSubmitEditing={() => handleSendMessage(inputText)}
                onFocus={() => setInputFocused(true)}
                onBlur={() => setInputFocused(false)}
              />
              {speech.supported && (
                <TouchableOpacity
                  style={[
                    styles.speechButton,
                    speech.listening && styles.speechButtonActive,
                    (loading || speech.starting) && styles.speechButtonDisabled,
                  ]}
                  onPress={speech.listening
                    ? speech.stop
                    : () => {
                        // 正在念回覆時按麥克風 = 插話
                        tts.cancel();
                        speech.start();
                      }}
                  disabled={loading || speech.starting}
                  accessibilityRole="button"
                  accessibilityLabel={speech.listening ? '停止語音輸入' : '用說的輸入症狀'}
                  accessibilityState={{ disabled: loading || speech.starting, selected: speech.listening }}
                >
                  <Icon
                    name={speech.listening ? 'stop' : 'microphone'}
                    size={s.subtitle}
                    color={speech.listening ? '#ffffff' : t.text}
                  />
                </TouchableOpacity>
              )}
              <TouchableOpacity 
                style={[
                  styles.sendButton,
                  (!inputText.trim() || loading) && { backgroundColor: t.subtle }
                ]}
                onPress={() => handleSendMessage(inputText)}
                disabled={!inputText.trim() || loading}
                accessibilityLabel="送出訊息"
                accessibilityRole="button"
                accessibilityState={{ disabled: !inputText.trim() || loading }}
              >
                <Text style={[styles.sendIcon, (!inputText.trim() || loading) && { color: t.muted }]}>↑</Text>
              </TouchableOpacity>
            </View>
            {!!inputText.length && (
              <Text style={[styles.inputCounter, inputText.length >= 1800 && styles.inputCounterWarning]}>
                {inputText.length} / {MAX_SYMPTOM_CHARS} 字
                {inputText.length >= 1800 ? '（接近上限）' : ''}
              </Text>
            )}
            {(speech.starting || speech.listening || speech.error) && (
              <View style={styles.speechStatus}>
                <Text
                  accessibilityLiveRegion="polite"
                  style={speech.error ? styles.speechStatusError : { color: t.muted }}
                >
                  {speech.error
                    || (speech.starting
                      ? '正在準備語音辨識...'
                      : speech.interim
                        ? `正在聆聽：${speech.interim}`
                        : voiceMode
                          ? '正在聆聽，說完停一下會自動送出。'
                          : '正在聆聽，說完停一下會自動結束。')}
                </Text>
                {!speech.error && (
                  <Text style={{ color: t.muted, marginTop: 2 }}>
                    {voiceMode
                      ? '語音由裝置辨識服務處理，可能會使用網路；聽到的字會顯示在對話中。'
                      : '語音由裝置辨識服務處理，可能會使用網路；辨識文字不會自動送出。'}
                  </Text>
                )}
              </View>
            )}
            {/* 語音對話：說完自動送出、AI 回覆自動念出。裝置不支援聽或念就不顯示 */}
            {speech.supported && tts.supported && (
              <View style={styles.voiceModeRow}>
                <TouchableOpacity
                  style={[styles.voiceModeButton, voiceMode && styles.voiceModeButtonActive]}
                  onPress={handleToggleVoiceMode}
                  accessibilityRole="switch"
                  accessibilityLabel="語音對話"
                  accessibilityState={{ checked: voiceMode }}
                >
                  <Icon name="account-voice" size={s.body} color={voiceMode ? '#ffffff' : t.text} />
                  <Text style={[styles.voiceModeText, voiceMode && { color: '#ffffff' }]}>
                    {voiceMode ? '語音對話：開' : '語音對話'}
                  </Text>
                </TouchableOpacity>
                {voiceMode && (
                  <Text style={styles.voiceModeHint} accessibilityLiveRegion="polite">
                    {tts.speaking ? '正在念回覆…按麥克風可以直接插話' : '說完會自動送出'}
                  </Text>
                )}
              </View>
            )}

            {!inputFocused && (
              <>
                {/* 不適度改用 slider：原本是點一下加一、到 5 再繞回 1，
                    要選 2 得從 3 一路點四次。滑動可直接抵達目標值。 */}
                <View style={styles.painRow}>
                  <Text style={styles.painLabel}>不適度</Text>
                  <Slider
                    style={styles.painSlider}
                    minimumValue={1}
                    maximumValue={5}
                    step={1}
                    value={painLevel}
                    onValueChange={setPainLevel}
                    minimumTrackTintColor={painLevel >= 4 ? t.danger : t.userBubble}
                    maximumTrackTintColor={t.border}
                    thumbTintColor={painLevel >= 4 ? t.danger : t.userBubble}
                    accessibilityLabel="自評不適度"
                    accessibilityValue={{ min: 1, max: 5, now: painLevel }}
                  />
                  <Text style={[styles.painValue, painLevel >= 4 && { color: t.danger }]}>
                    {painLevel} / 5
                  </Text>
                </View>

                <View style={styles.controlsRow}>
                  <TouchableOpacity
                    onPress={() => setCityPickerVisible(true)}
                    style={[styles.controlBadge, styles.controlBadgeRow, (locationStatus === 'success' || selectedCity) && { borderColor: t.userBubble }]}
                    accessibilityRole="button"
                    accessibilityLabel="選擇縣市或查看定位狀態"
                  >
                    <Icon
                      name={locationStatus === 'success' && !selectedCity ? 'map-marker-check' : 'map-marker'}
                      size={s.caption + 1}
                      color={(locationStatus === 'success' || selectedCity) ? t.userBubble : t.muted}
                    />
                    <Text style={[styles.controlBadgeText, (locationStatus === 'success' || selectedCity) && { color: t.userBubble }]}>
                      {selectedCity || (
                        locationStatus === 'loading' ? '定位中...' :
                          locationStatus === 'success' ? '已定位' :
                            locationStatus === 'denied' ? '未授權定位' : '未定位，選縣市'
                      )}
                    </Text>
                  </TouchableOpacity>
                </View>
              </>
            )}
          </View>
        )}
      </KeyboardAvoidingView>

      {/* 智慧醫療選單 Drawer */}
      <Modal visible={isDrawerOpen} transparent={true} animationType="none" onRequestClose={() => toggleDrawer(false)}>
        <View style={styles.drawerOverlay}>
          <Animated.View {...drawerPanResponder.panHandlers} style={[styles.drawerContent, { transform: [{ translateX: slideAnim }] }]}>
            <View style={styles.drawerHeader}>
              <Text style={styles.drawerTitle}>智慧醫療選單</Text>
            </View>
            <TouchableOpacity style={styles.drawerItem} onPress={() => { toggleDrawer(false); handleResetChat(); }}>
              <Text style={styles.drawerItemText}>AI 問診</Text>
            </TouchableOpacity>
            <TouchableOpacity style={styles.drawerItem} onPress={() => handleNavigate('Dashboard')}>
              <Text style={styles.drawerItemText}>個人化健康儀表板</Text>
            </TouchableOpacity>
            <TouchableOpacity style={styles.drawerItem} onPress={() => handleNavigate('HistoryList')}>
              <Text style={styles.drawerItemText}>歷史問診紀錄</Text>
            </TouchableOpacity>
            <TouchableOpacity style={styles.drawerItem} onPress={() => handleNavigate('Profile')}>
              <Text style={styles.drawerItemText}>個人化健康資料</Text>
            </TouchableOpacity>
          </Animated.View>
          {/* ponytail: 側邊欄以外的區域＝一塊可點的遮罩，點了就收起來 */}
          <Pressable style={styles.drawerBackdrop} onPress={() => toggleDrawer(false)} />
        </View>
      </Modal>

      {/* 載入歷史紀錄提示
          用 Modal 而非一般 View：載入由 route.params.sessionId 的 useEffect 觸發，
          此時畫面轉場動畫還在跑，絕對定位的浮層會跟著整個畫面位移。

          padding 用 safe area insets 補償：app.json 開了 edgeToEdgeEnabled，
          Modal 容器會延伸到狀態列與底部導覽列後方，那塊高度看不見卻算進容器，
          直接 justifyContent:'center' 會讓盒子的幾何中心低於視覺中心（偏下）。
          扣掉兩端 inset 之後，置中才是使用者看到的正中央。 */}
      <Modal
        visible={loadingHistory}
        transparent
        animationType="fade"
        statusBarTranslucent
        onRequestClose={() => {}}
      >
        <View
          style={[
            styles.navigatingOverlay,
            { paddingTop: insets.top, paddingBottom: insets.bottom },
          ]}
        >
          <View style={styles.navigatingBox}>
            <ActivityIndicator size="large" color="#FFFFFF" />
            <Text style={styles.navigatingText}>載入紀錄中...</Text>
          </View>
        </View>
      </Modal>

      {/* 🎯 AI 就醫摘要 Modal */}
      <Modal
        animationType="slide"
        transparent={false}
        visible={summaryModalVisible}
        onRequestClose={() => setSummaryModalVisible(false)}
      >
        <View style={{ flex: 1, backgroundColor: t.page, paddingTop: Platform.OS === 'ios' ? 44 : 20 }}>
          <View style={styles.modalHeader}>
            <Text style={styles.modalHeaderTitle}>AI 就醫摘要</Text>
            <TouchableOpacity style={styles.modalCloseBtn} onPress={() => setSummaryModalVisible(false)}>
              <Text style={styles.modalCloseBtnText}>關閉</Text>
            </TouchableOpacity>
          </View>
          
          <View style={{ flex: 1 }}>
            {/* 🎯 核心修復：如果 tempSummaryData 存在，優先在 VisitSummaryPanel 中直接渲染暫存資料；否則正常拉取 API */}
            <VisitSummaryPanel sessionId={sessionId} tempSummaryData={tempSummaryData} />
          </View>
        </View>
      </Modal>

      <Modal
        visible={cityPickerVisible}
        animationType="slide"
        transparent
        onRequestClose={() => setCityPickerVisible(false)}
      >
        <View style={styles.cityModalBackdrop}>
          <View style={[styles.cityModal, { maxHeight: '82%' }]}>
            <View style={styles.modalHeader}>
              <Text style={styles.modalHeaderTitle}>選擇問診地區</Text>
              <TouchableOpacity
                onPress={() => setCityPickerVisible(false)}
                style={styles.modalCloseBtn}
                accessibilityRole="button"
                accessibilityLabel="關閉縣市選擇"
              >
                <Text style={styles.modalCloseBtnText}>關閉</Text>
              </TouchableOpacity>
            </View>
            <Text style={styles.cityModalHint}>
              選擇縣市後以該地區搜尋；清除選擇則使用已取得的定位，未定位時不推測距離。
            </Text>
            <ScrollView>
              <TouchableOpacity
                onPress={() => {
                  setSelectedCity('');
                  setCityPickerVisible(false);
                }}
                style={styles.cityOption}
                accessibilityRole="button"
              >
                <Text style={[styles.cityOptionText, !selectedCity && { fontWeight: '800' }]}>
                  使用定位／未定位不計距離
                </Text>
              </TouchableOpacity>
              {CITIES.map((city) => (
                <TouchableOpacity
                  key={city}
                  onPress={() => {
                    setSelectedCity(city);
                    setCityPickerVisible(false);
                  }}
                  style={styles.cityOption}
                  accessibilityRole="button"
                  accessibilityState={{ selected: selectedCity === city }}
                >
                  <Text style={[styles.cityOptionText, selectedCity === city && { color: t.userBubble, fontWeight: '800' }]}>
                    {city}{selectedCity === city ? '　✓' : ''}
                  </Text>
                </TouchableOpacity>
              ))}
            </ScrollView>
          </View>
        </View>
      </Modal>

    </View>
  );
}

// 樣式改為級距的函式：高齡模式切換時整組跟著變，
// 原本 23 個 *Elder 變體與散落的 inline 條件式因此不再需要。
const makeStyles = (s) => StyleSheet.create({
  container: { flex: 1, backgroundColor: s.pageBg },
  edgeTouchZone: { position: 'absolute', left: 0, top: 0, bottom: 0, width: 25, zIndex: 99 },
  header: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingHorizontal: s.pad, paddingBottom: s.gapLg, backgroundColor: t.panel, borderBottomWidth: s.dividerWidth, borderBottomColor: s.dividerColor, boxShadow: s.dividerShadow, zIndex: 100 },
  userSection: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  // 原本只有 4px padding，實際觸控區遠小於可靠點擊所需，長輩只能靠邊緣滑動。
  // 補到 s.touch 並加淡底色，讓它是一個看得出來、按得到的目標。
  menuButton: { width: s.touch, height: s.touch, marginLeft: -6, borderRadius: s.radius, backgroundColor: t.subtle, alignItems: 'center', justifyContent: 'center' },
  menuIcon: { fontSize: s.title, color: t.text, fontWeight: '900' },
  avatar: { width: s.touch - 14, height: s.touch - 14, borderRadius: (s.touch - 14) / 2, backgroundColor: t.userBubble, alignItems: 'center', justifyContent: 'center' },
  avatarText: { color: '#fff', fontSize: s.caption, fontWeight: 'bold' },
  headerUser: { fontSize: s.input, fontWeight: '700', color: t.text },
  resetButton: { paddingHorizontal: 14, paddingVertical: 8, borderRadius: 16, backgroundColor: '#FFFFFF', borderWidth: 1, borderColor: t.border },
  resetButtonText: { fontSize: s.caption, color: t.text, fontWeight: 'bold' },
  
  // 🎯 恢復登入登出按鈕樣式
  authButton: { paddingHorizontal: 14, paddingVertical: 8, borderRadius: 16, backgroundColor: t.subtle, borderWidth: 1, borderColor: t.border },
  authButtonText: { fontSize: s.caption, color: t.text, fontWeight: 'bold' },
  authButtonPrimary: { paddingHorizontal: 14, paddingVertical: 8, borderRadius: 16, backgroundColor: '#1A1A1A' },
  authButtonTextPrimary: { fontSize: s.caption, color: '#ffffff', fontWeight: 'bold' },

  // 🎯 高齡友善按鈕樣式
  elderToggleBtn: { paddingHorizontal: 12, paddingVertical: 6, borderRadius: 16, backgroundColor: '#EFF6FF', borderWidth: 1, borderColor: '#BFDBFE' },
  elderToggleBtnActive: { backgroundColor: '#1E293B', borderColor: '#1E293B' },
  elderToggleText: { fontSize: s.caption, color: '#2563EB', fontWeight: 'bold' },
  elderToggleTextActive: { color: '#FFFFFF' },

  keyboardView: { flex: 1 },
  scrollContent: { flexGrow: 1, paddingHorizontal: s.pad, paddingBottom: 30, paddingTop: s.padLg },
  welcomeSection: { alignItems: 'center', marginTop: 40 },
  // 首頁開場放圖示 + 產品名的直式組合，框比例對齊原圖 798x900，contain 才不會留多餘空白
  wordmarkImage: { width: s.touch * 2.3, height: s.touch * 2.6, marginBottom: s.pad },
  mainTitle: { fontSize: s.title, fontWeight: '900', color: s.textStrong, marginBottom: 8, textAlign: 'center', lineHeight: s.lineTitle },
  subTitle: { fontSize: s.body, color: t.muted, textAlign: 'center', lineHeight: s.lineBody, paddingHorizontal: s.padLg, marginTop: s.gap },
  
  messageRow: { flexDirection: 'row', marginBottom: 16, alignItems: 'flex-start' },
  messageRowUser: { justifyContent: 'flex-end' },
  messageRowModel: { justifyContent: 'flex-start' },
  // 頭像原本是固定 32px、固定 marginTop: 4，不隨級距變動，
  // 因此氣泡的 padding 與行高一放大，頭像就對不到第一行文字。
  // 改為由級距推算：
  //   頭像中心 = marginTop + 頭像高/2
  //   文字中心 = 氣泡上緣 padding + 行高/2
  // 兩者相等即對齊，一般與高齡模式都成立。
  avatarImage: {
    width: s.touch - 12,
    height: s.touch - 12,
    borderRadius: (s.touch - 12) / 2,
    marginRight: s.gap,
    marginTop: s.gapLg + s.lineSubtitle / 2 - (s.touch - 12) / 2,
  },
  bubble: { maxWidth: '82%', paddingHorizontal: s.pad, paddingVertical: s.gapLg, borderRadius: s.radiusLg },
  bubbleUser: { backgroundColor: '#1E293B', borderBottomRightRadius: 4 },
  bubbleModel: { backgroundColor: '#ffffff', borderBottomLeftRadius: 4, borderWidth: 1, borderColor: t.border },
  bubbleTextUser: { color: '#ffffff', fontSize: s.body, lineHeight: s.lineSubtitle },
  bubbleTextModel: { color: t.text, fontSize: s.body, lineHeight: s.lineSubtitle },
  
  // 高齡模式大字樣式
  bubbleLatestModelElder: { backgroundColor: '#EFF6FF', borderWidth: 2, borderColor: '#2563EB' },
  bubbleTextLatestModelElder: { fontWeight: 'bold', color: '#1E293B' },

  // 打字動畫樣式
  // 高度對齊一行文字，讓「思考中」與「已回覆」的氣泡等高，頭像不會上下跳
  typingContainer: { flexDirection: 'row', alignItems: 'center', height: s.lineSubtitle, paddingHorizontal: 4, gap: 6 },
  typingDot: { width: 8, height: 8, borderRadius: 4, backgroundColor: '#94A3B8' },
  wakeHintText: { fontSize: s.caption, color: t.muted, lineHeight: s.lineBody, marginTop: s.gap, paddingHorizontal: 4 },

  resultSection: { gap: 12 },
  modernCard: { backgroundColor: t.panel, borderRadius: s.radiusLg, padding: s.pad, shadowColor: '#000', shadowOffset: { width: 0, height: 2 }, shadowOpacity: 0.05, shadowRadius: 8, elevation: 2, borderWidth: 1, borderColor: 'rgba(0,0,0,0.03)' },
  cardHeaderRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  cardIcon: { fontSize: s.title, marginRight: 8 },
  resultTitle: { fontSize: s.subtitle, fontWeight: '800', color: t.text },
  expandBox: { paddingHorizontal: 10, paddingVertical: 6, borderWidth: 1, borderColor: '#E2E8F0', borderRadius: 6, backgroundColor: '#FAFAFA' },
  expandBoxText: { fontSize: s.caption, fontWeight: '700', color: '#64748B' },
  divider: { height: 1, backgroundColor: t.border, marginVertical: 14 },
  infoRow: { flexDirection: 'row', alignItems: 'flex-start', marginBottom: 12 },
  infoLabel: { fontSize: s.body, fontWeight: 'bold', color: t.muted, width: s.touch + 26, marginTop: 4 },
  infoValue: { flex: 1, fontSize: s.body, color: t.text, lineHeight: s.lineSubtitle, fontWeight: '600' },
  badge: { backgroundColor: '#1A1A1A', paddingHorizontal: 12, paddingVertical: 4, borderRadius: 8 },
  badgeText: { color: '#FFFFFF', fontSize: s.caption, fontWeight: '700' },

  // 🎯 AI 就醫摘要觸發按鈕
  summaryTriggerBtn: { backgroundColor: '#2563EB', borderRadius: s.radius, paddingVertical: s.gapLg, paddingHorizontal: s.pad, marginTop: 14, alignItems: 'center', minHeight: s.touch, justifyContent: 'center' },
  summaryTriggerText: { color: '#FFFFFF', fontSize: s.body, fontWeight: 'bold' },

  topRecommendCard: { backgroundColor: '#FFFFFF', borderRadius: 16, borderWidth: 2, borderColor: '#1E293B', padding: 16, marginBottom: 16 },
  topRecommendHeader: { flexDirection: 'row', alignItems: 'flex-start', marginBottom: 16 },
  topRecommendMascot: { width: s.touch, height: s.touch, marginRight: s.gapLg },
  topRecommendBadgeRow: { flexDirection: 'row', alignItems: 'center', marginBottom: 6 },
  topBadge: { backgroundColor: '#1E293B', paddingHorizontal: 6, paddingVertical: 3, borderRadius: 4, marginRight: 6 },
  topBadgeText: { color: '#FFFFFF', fontSize: s.micro, fontWeight: 'bold' },
  topBadgeSub: { fontSize: s.micro, color: t.muted, fontWeight: '600' },
  topHospitalName: { fontSize: s.subtitle, fontWeight: '900', color: t.text, marginBottom: 4 },
  topHospitalInfo: { fontSize: s.caption, color: t.muted },
  topRecommendActions: { flexDirection: 'row', gap: 12 },
  topActionBtnPrimary: { flex: 1, backgroundColor: '#1E293B', paddingVertical: 10, borderRadius: 8, alignItems: 'center' },
  topActionBtnTextPrimary: { color: '#FFFFFF', fontSize: s.body, fontWeight: 'bold' },
  topActionBtn: { flex: 1, backgroundColor: '#FFFFFF', borderWidth: 1, borderColor: t.border, paddingVertical: 10, borderRadius: 8, alignItems: 'center' },
  topActionBtnText: { color: t.text, fontSize: s.body, fontWeight: 'bold' },

  mapCard: { height: 200, borderRadius: 16, overflow: 'hidden', marginBottom: 16, borderWidth: 1, borderColor: t.border },
  map: { width: '100%', height: '100%' },
  hospitalHeaderRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 16 },
  hospitalName: { fontSize: s.subtitle, fontWeight: '900', color: t.text, marginBottom: 6 },
  hospitalInfo: { fontSize: s.body, color: t.muted, lineHeight: 20 },
  hospitalHours: { fontSize: s.body, color: t.muted, lineHeight: 20, marginTop: 4 },
  bookingBtn: { backgroundColor: '#1A1A1A', paddingHorizontal: 14, paddingVertical: 8, borderRadius: 8 },
  bookingBtnText: { color: '#ffffff', fontSize: s.caption, fontWeight: 'bold' },
  bookingNote: { color: t.muted, fontSize: s.caption, maxWidth: 96, textAlign: 'right' },
  hospitalActions: { flexDirection: 'row', gap: 12 },
  actionBtn: { flex: 1, paddingVertical: 10, borderRadius: 10, borderWidth: 1, borderColor: t.border, alignItems: 'center', backgroundColor: '#FAFAFA' },
  actionBtnText: { fontSize: s.body, color: t.text, fontWeight: '700' },
  actionBtnPrimary: { backgroundColor: t.userBubble, borderColor: t.userBubble },
  actionBtnTextPrimary: { fontSize: s.body, color: '#fff', fontWeight: '700' },
  doctorSection: { marginTop: 16, paddingTop: 14, borderTopWidth: 1, borderTopColor: t.subtle },
  doctorSectionTitle: { fontSize: s.caption, fontWeight: '800', color: t.muted, marginBottom: 10 },
  doctorRow: { backgroundColor: '#FAFAFA', padding: 12, borderRadius: 10, marginBottom: 8, borderWidth: 1, borderColor: t.border },
  doctorName: { fontSize: s.body, fontWeight: '800', color: t.text, marginBottom: 4 },
  doctorSpecialty: { fontSize: s.body, color: t.muted, lineHeight: 20 },
  doctorEmptyNote: { fontSize: s.body, color: t.muted, lineHeight: 20 },

  bottomSection: { padding: s.pad, backgroundColor: t.panel, borderTopWidth: s.dividerWidth, borderTopColor: s.dividerColor, boxShadow: s.dividerShadowUp },
  // 讓標籤列滿版可滑：向外抵銷 bottomSection 的左右 padding，再由 contentContainer 補回
  quickTagsScroll: { marginHorizontal: -s.pad, marginBottom: s.pad },
  quickTags: { flexDirection: 'row', gap: s.gap, paddingHorizontal: s.pad },
  tag: { backgroundColor: t.subtle, paddingHorizontal: s.pad, paddingVertical: s.gap, borderRadius: s.radiusLg, minHeight: s.touch, justifyContent: 'center', borderWidth: s.border, borderColor: 'transparent' },
  tagInner: { flexDirection: 'row', alignItems: 'center', gap: s.gap / 2 },
  tagText: { fontSize: s.body, color: t.text, fontWeight: '600' },
  // 常問症狀：淡藍底 + 同色框線，與預設標籤的灰底區隔。
  // 高齡模式框線隨 s.border 加粗，不另外寫條件式。
  tagPersonalized: { backgroundColor: '#EFF6FF', borderColor: '#BFDBFE' },
  tagTextPersonalized: { color: t.userBubble },
  
  inputBox: { flexDirection: 'row', alignItems: 'center', backgroundColor: '#FAFAFA', borderRadius: s.radiusLg + 4, paddingHorizontal: s.pad, paddingVertical: 6, borderWidth: s.border, borderColor: s.borderStrong, marginBottom: s.gapLg },
  textInput: { flex: 1, fontSize: s.input, paddingVertical: 10, color: t.text },
  speechButton: { width: s.touch, height: s.touch, borderRadius: s.touch / 2, alignItems: 'center', justifyContent: 'center', marginLeft: s.gap, backgroundColor: t.subtle },
  speechButtonActive: { backgroundColor: t.danger },
  speechButtonDisabled: { opacity: 0.55 },
  speechStatus: { marginHorizontal: s.pad, marginBottom: s.gap, fontSize: s.caption, lineHeight: s.lineBody },
  speechStatusError: { color: '#b3261e', fontSize: s.caption, lineHeight: s.lineBody },
  voiceModeRow: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', marginHorizontal: s.pad, marginBottom: s.gap },
  voiceModeButton: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: s.pad, minHeight: s.touch * 0.8, borderRadius: 999, borderWidth: 1, borderColor: t.border },
  voiceModeButtonActive: { backgroundColor: t.userBubble, borderColor: t.userBubble },
  voiceModeText: { marginLeft: 6, fontSize: s.caption, color: t.text },
  voiceModeHint: { marginLeft: s.gap, fontSize: s.caption, color: t.muted, flexShrink: 1 },
  inputCounter: { alignSelf: 'flex-end', marginHorizontal: s.padLg, marginBottom: s.gap, color: t.muted, fontSize: s.caption },
  inputCounterWarning: { color: '#c2410c', fontWeight: '700' },
  sendButton: { backgroundColor: '#1A1A1A', borderRadius: s.touch / 2, width: s.touch - 8, height: s.touch - 8, alignItems: 'center', justifyContent: 'center', marginLeft: 8 },
  sendIcon: { fontSize: s.subtitle, color: '#fff', fontWeight: 'bold' },
  controlsRow: { flexDirection: 'row', justifyContent: 'center', gap: 10 },
  // 不適度 slider：標籤與數值固定寬度，滑軌吃掉剩下的空間，
  // 這樣數值從 1 變到 5 時滑軌不會左右跳動。
  painRow: { flexDirection: 'row', alignItems: 'center', gap: s.gap, paddingHorizontal: s.gap, marginBottom: s.gap },
  painLabel: { fontSize: s.caption, color: t.muted, fontWeight: '600' },
  painSlider: { flex: 1, height: s.touch },
  painValue: { fontSize: s.caption, color: t.text, fontWeight: '700', minWidth: s.caption * 3, textAlign: 'right' },
  controlBadge: { fontSize: s.caption, color: t.muted, backgroundColor: '#FAFAFA', paddingHorizontal: s.gapLg, paddingVertical: s.gap, borderRadius: s.radius, overflow: 'hidden', borderWidth: s.border, borderColor: t.border },
  // 定位徽章改為 icon + 文字，容器要橫向排列，字體樣式獨立出來
  controlBadgeRow: { flexDirection: 'row', alignItems: 'center', gap: 5 },
  controlBadgeText: { fontSize: s.caption, color: t.muted },

  drawerOverlay: { flex: 1, flexDirection: 'row', backgroundColor: 'rgba(0,0,0,0.5)' },
  drawerBackdrop: { flex: 1 },
  navigatingOverlay: { flex: 1, justifyContent: 'center', alignItems: 'center', backgroundColor: 'rgba(0,0,0,0.15)' },
  navigatingBox: { backgroundColor: '#1A1A1A', paddingHorizontal: 30, paddingVertical: 20, borderRadius: 16, alignItems: 'center', elevation: 5 },
  navigatingText: { color: '#FFFFFF', fontSize: s.input, fontWeight: 'bold', marginTop: 12 },
  drawerContent: { width: s.drawerWidth, height: '100%', backgroundColor: '#FFFFFF', shadowColor: '#000', shadowOffset: { width: 4, height: 0 }, shadowOpacity: 0.1, shadowRadius: 15, elevation: 10, padding: 24 },
  drawerHeader: { marginTop: 40, paddingBottom: 20, borderBottomWidth: 1, borderBottomColor: t.border, marginBottom: 12 },
  drawerTitle: { fontSize: s.title, fontWeight: '900', color: t.text },
  drawerItem: { paddingVertical: 18, borderBottomWidth: 1, borderBottomColor: 'rgba(0,0,0,0.03)' },
  drawerItemText: { fontSize: s.input, fontWeight: '700', color: t.text },

  // 🎯 AI 就醫摘要 Modal 樣式
  modalHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingHorizontal: 16, paddingBottom: 14, borderBottomWidth: 1, borderBottomColor: t.border, backgroundColor: '#FFFFFF' },
  modalHeaderTitle: { fontSize: s.subtitle, fontWeight: '900', color: t.text },
  modalCloseBtn: { padding: 8 },
  modalCloseBtnText: { fontSize: s.body, color: '#2563EB', fontWeight: 'bold' },
  cityModalBackdrop: { flex: 1, justifyContent: 'center', padding: s.pad, backgroundColor: 'rgba(15, 23, 42, 0.45)' },
  cityModal: { backgroundColor: t.panel, borderRadius: s.radiusLg, padding: s.pad },
  cityModalHint: { color: t.muted, fontSize: s.caption, lineHeight: s.lineBody, marginBottom: s.gap },
  cityOption: { minHeight: s.touch, justifyContent: 'center', paddingHorizontal: s.gap, borderBottomWidth: 1, borderBottomColor: t.border },
  cityOptionText: { color: t.text, fontSize: s.body, lineHeight: s.lineBody },

  // 🎯 安全優先設計：警報看板樣式
  safetyAlertContainer: { backgroundColor: '#FEF2F2', borderStyle: 'solid', borderWidth: 2, borderColor: '#EF4444', borderRadius: 20, padding: 18, marginVertical: 12, shadowColor: '#991B1B', shadowOffset: { width: 0, height: 4 }, shadowOpacity: 0.1, shadowRadius: 12, elevation: 3 },
  safetyHeaderRow: { flexDirection: 'row', alignItems: 'center', gap: 10, marginBottom: 12 },
  safetyAlertIcon: { width: s.touch - 10, height: s.touch - 10, borderRadius: (s.touch - 10) / 2, backgroundColor: '#EF4444', alignItems: 'center', justifyContent: 'center' },
  safetyAlertTitle: { fontSize: s.subtitle, fontWeight: '950', color: '#991B1B', flex: 1 },
  safetyBadge: { backgroundColor: '#EF4444', paddingHorizontal: 10, paddingVertical: 4, borderRadius: 6 },
  safetyBadgeText: { color: '#FFFFFF', fontSize: s.micro, fontWeight: 'bold' },
  safetyMessage: { fontSize: s.body, color: '#7F1D1D', lineHeight: 22, fontWeight: '600', marginBottom: 14 },
  redFlagHeader: { fontSize: s.caption, fontWeight: 'bold', color: '#991B1B', marginBottom: 6 },
  redFlagItem: { backgroundColor: '#FFFFFF', padding: 10, borderRadius: 10, borderWidth: 1, borderColor: '#FCA5A5', marginBottom: 8 },
  redFlagTitle: { fontSize: s.caption, fontWeight: '800', color: '#B91C1C' },
  redFlagDesc: { fontSize: s.micro, color: '#7F1D1D', marginTop: 2 },
  safetyActionsRow: { flexDirection: 'row', gap: 10, marginTop: 16 },
  safetyActionBtnPrimary: { flex: 1, backgroundColor: '#1E293B', paddingVertical: 12, borderRadius: 10, alignItems: 'center', flexDirection: 'row', justifyContent: 'center', gap: 6 },
  safetyActionBtnDanger: { flex: 1, backgroundColor: '#EF4444', paddingVertical: 12, borderRadius: 10, alignItems: 'center', flexDirection: 'row', justifyContent: 'center', gap: 6 },
  safetyActionTextPrimary: { color: '#FFFFFF', fontSize: s.caption, fontWeight: 'bold' },
  safetyResetBtn: { alignSelf: 'center', marginTop: 14, paddingVertical: 8, paddingHorizontal: 16 },
  safetyResetBtnText: { color: '#475569', fontSize: s.caption, fontWeight: 'bold', textDecorationLine: 'underline' },
});