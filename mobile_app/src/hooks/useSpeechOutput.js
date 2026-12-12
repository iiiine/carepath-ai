// 語音朗讀：expo-speech（裝置內建的 TTS），不經過我們的後端。
//
// 只負責「把文字念出來」，念什麼由呼叫端決定 ——
// 念的一律是後端已經跑過 Safety Pipeline 的回覆，這裡不產生任何內容。
//
// 舊版 APK 沒有這個原生模組，用 require 包起來，載不到就回 supported = false，
// 呼叫端隱藏語音對話開關，其餘功能照常。
//
// ponytail: 不做語速、音色設定，長輩模式只放慢一點；需要再加。

import { useCallback, useEffect, useRef, useState } from 'react';

let Speech = null;
try {
  Speech = require('expo-speech');
} catch (error) {
  console.warn('語音朗讀原生模組未載入；請使用包含原生模組的應用程式版本。', error);
}


// 念出來沒有意義、還會被逐字念出的符號：emoji、markdown 記號、網址
export function toSpeakableText(text) {
  const cleaned = String(text ?? '')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/\p{Extended_Pictographic}️?/gu, '')
    .replace(/[*_#>`|~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  // Android 的 TTS 有長度上限，超過會直接失敗
  const limit = Speech?.maxSpeechInputLength || 4000;

  return cleaned.slice(0, Math.min(limit, 4000));
}


export function useSpeechOutput({ language = 'zh-TW', rate = 1 } = {}) {

  const [speaking, setSpeaking] = useState(false);

  // 每段念誦一個編號；被新段落或 cancel 取代的舊段落結束時不觸發 onEnd
  const tokenRef = useRef(0);
  const mountedRef = useRef(true);


  const cancel = useCallback(() => {
    tokenRef.current += 1;
    Speech?.stop();
    if (mountedRef.current) setSpeaking(false);
  }, []);


  const speak = useCallback((text, { onEnd } = {}) => {

    const speakable = toSpeakableText(text);

    if (!Speech || !speakable) {
      onEnd?.();
      return;
    }

    tokenRef.current += 1;
    const token = tokenRef.current;

    Speech.stop();

    const finish = () => {
      if (tokenRef.current !== token || !mountedRef.current) return;
      setSpeaking(false);
      onEnd?.();
    };

    setSpeaking(true);

    Speech.speak(speakable, {
      language,
      rate,
      onDone: finish,
      onError: finish,
      // stop() 是我們自己取消的，不算念完，不接著聽
      onStopped: () => {
        if (tokenRef.current === token && mountedRef.current) setSpeaking(false);
      },
    });
  }, [language, rate]);


  // 離開畫面時停止，避免換頁後還在念
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      tokenRef.current += 1;
      Speech?.stop();
    };
  }, []);


  return {
    supported: Boolean(Speech),
    speaking,
    speak,
    cancel,
  };
}
