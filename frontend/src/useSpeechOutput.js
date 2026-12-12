// src/useSpeechOutput.js
//
// 語音朗讀：瀏覽器內建的 speechSynthesis，不裝套件、不經過我們的後端。
//
// 只負責「把文字念出來」，念什麼由呼叫端決定 ——
// 念的一律是後端已經跑過 Safety Pipeline 的回覆，這裡不產生任何內容。
//
// ponytail: 不做語速、音色設定，長輩模式只放慢一點；需要再加。

import { useCallback, useEffect, useRef, useState } from 'react';

const synth =
  typeof window !== 'undefined' && 'speechSynthesis' in window
    ? window.speechSynthesis
    : undefined;


// 念出來沒有意義、還會被逐字念出的符號：emoji、markdown 記號、網址
export function toSpeakableText(text) {
  return String(text ?? '')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/\p{Extended_Pictographic}️?/gu, '')
    .replace(/[*_#>`|~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}


function pickVoice(lang) {
  const voices = synth?.getVoices() ?? [];

  return (
    voices.find((voice) => voice.lang === lang)
    || voices.find((voice) => voice.lang?.startsWith('zh'))
    || null
  );
}


export function useSpeechOutput({ lang = 'zh-TW', rate = 1 } = {}) {

  const [speaking, setSpeaking] = useState(false);

  // 目前這一段的 utterance；被 cancel 的舊段落觸發 onend 時要能認出來
  const currentRef = useRef(null);


  const cancel = useCallback(() => {
    currentRef.current = null;
    synth?.cancel();
    setSpeaking(false);
  }, []);


  const speak = useCallback((text, { onEnd } = {}) => {

    const speakable = toSpeakableText(text);

    if (!synth || !speakable) {
      onEnd?.();
      return;
    }

    synth.cancel();

    const utterance = new SpeechSynthesisUtterance(speakable);
    utterance.lang = lang;
    utterance.rate = rate;

    const voice = pickVoice(lang);

    if (voice) {
      utterance.voice = voice;
    }

    const finish = () => {
      // 被新的一段或 cancel 取代時，舊段落的結束不算數，不觸發 onEnd
      if (currentRef.current !== utterance) {
        return;
      }

      currentRef.current = null;
      setSpeaking(false);
      onEnd?.();
    };

    utterance.onend = finish;
    utterance.onerror = finish;

    currentRef.current = utterance;
    setSpeaking(true);
    synth.speak(utterance);
  }, [lang, rate]);


  // 元件卸載時停止，避免離開頁面後還在念
  useEffect(() => () => {
    currentRef.current = null;
    synth?.cancel();
  }, []);


  return {
    supported: Boolean(synth),
    speaking,
    speak,
    cancel,
  };
}
