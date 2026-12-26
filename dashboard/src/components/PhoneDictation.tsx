import { Mic, Square, X } from 'lucide-react';
import { useCallback, useLayoutEffect, useRef, useState } from 'react';

interface SpeechInput {
  lang: string;
  interimResults: boolean;
  onresult: (event: { results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }> }) => void;
  onend: () => void;
  onerror: (event: { error: string }) => void;
  start(): void;
  stop(): void;
  abort(): void;
}

type SpeechWindow = Window & {
  SpeechRecognition?: new () => SpeechInput;
  webkitSpeechRecognition?: new () => SpeechInput;
};

export function PhoneDictation({ insert }: { insert: (text: string) => void }) {
  const [listening, setListening] = useState(false);
  const [hint, setHint] = useState('');
  const current = useRef<SpeechInput | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const abort = useCallback(() => {
    const input = current.current;
    current.current = null;
    window.clearTimeout(timer.current);
    try {
      input?.abort();
    } catch {
      // WebKit may have already ended the recognition session.
    }
  }, []);
  const cancel = useCallback(() => {
    abort();
    setListening(false);
    setHint('');
  }, [abort]);
  useLayoutEffect(() => {
    const background = () => {
      if (document.hidden) cancel();
    };
    document.addEventListener('visibilitychange', background);
    window.addEventListener('pagehide', cancel);
    return () => {
      abort();
      document.removeEventListener('visibilitychange', background);
      window.removeEventListener('pagehide', cancel);
    };
  }, [abort, cancel]);
  function finish() {
    const input = current.current;
    if (!input) return;
    setHint('正在识别…');
    window.clearTimeout(timer.current);
    const failed = () => {
      cancel();
      setHint('未能完成识别，请重试或使用键盘听写');
    };
    timer.current = window.setTimeout(failed, 5000);
    try {
      input.stop();
    } catch {
      failed();
    }
  }
  function toggle() {
    if (current.current) return finish();
    const host = window as SpeechWindow;
    const Recognizer = host.SpeechRecognition ?? host.webkitSpeechRecognition;
    if (!Recognizer) {
      insert('');
      setHint('此页面无法直接识别，请点键盘上的麦克风听写');
      return;
    }
    try {
      const input = new Recognizer();
      current.current = input;
      let finalText = '';
      input.lang = 'zh-CN';
      input.interimResults = true;
      input.onresult = ({ results }) => {
        if (current.current !== input) return;
        const parts = Array.from(results);
        finalText = parts
          .filter((part) => part.isFinal)
          .map((part) => part[0].transcript)
          .join('');
        setHint(parts.map((part) => part[0].transcript).join('') || '正在听…');
      };
      input.onend = () => {
        if (current.current !== input) return;
        current.current = null;
        window.clearTimeout(timer.current);
        setListening(false);
        setHint(finalText ? '' : '没听清，请重试');
        if (finalText) insert(finalText);
      };
      input.onerror = ({ error }) => {
        if (current.current !== input) return;
        cancel();
        setHint(
          error === 'not-allowed' || error === 'service-not-allowed'
            ? '请允许麦克风及听写权限，或使用键盘听写'
            : '语音识别不可用，请重试或使用键盘听写',
        );
      };
      setListening(true);
      setHint('正在听…');
      timer.current = window.setTimeout(finish, 60000);
      input.start();
    } catch {
      cancel();
      setHint('无法启动语音识别，请使用键盘听写');
    }
  }
  return (
    <>
      {hint && (
        <div className="phone-voice-hint" role="status">
          <span>{hint}</span>
          <button type="button" aria-label={listening ? '取消语音输入' : '关闭语音提示'} onClick={cancel}>
            <X size={16} />
          </button>
        </div>
      )}
      <button
        type="button"
        className="phone-mic"
        aria-pressed={listening}
        aria-label={listening ? '结束语音输入' : '语音输入'}
        onClick={toggle}
      >
        {listening ? <Square size={17} fill="currentColor" /> : <Mic size={21} />}
      </button>
    </>
  );
}
