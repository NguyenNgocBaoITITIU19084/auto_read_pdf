import React, { useEffect, useRef, useState } from 'react';
import { Mic, Pause, Play, Send, Square, Trash2 } from 'lucide-react';

/** Zalo only plays AAC voice clips; Chromium's plain `audio/mp4` would pick Opus. */
export const ZALO_VOICE_MIME = 'audio/mp4;codecs=mp4a.40.2';
/** Zalo caps a voice clip at five minutes. */
export const MAX_VOICE_SECONDS = 300;

export function formatVoiceTime(seconds: number): string {
  const s = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

type Stage = 'idle' | 'recording' | 'preview';

/** Most bars ever shown; the meter shows as many as fit (one per 5px). */
const LEVEL_BARS = 200;
const BAR_STEP_PX = 5;

/**
 * Live waveform of the microphone while recording: each bar is the loudness of a short slice, newest on the
 * right, so speech scrolls left like Zalo's own recorder. Silence stays a row of thin dots.
 */
export const VoiceLevelMeter: React.FC<{ stream: MediaStream | null }> = ({ stream }) => {
  const [levels, setLevels] = useState<number[]>(() => Array<number>(LEVEL_BARS).fill(0));
  const [barCount, setBarCount] = useState(40);
  const boxRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const box = boxRef.current;
    if (!box || typeof ResizeObserver === 'undefined') return;
    const measure = () => setBarCount(Math.max(8, Math.min(LEVEL_BARS, Math.floor(box.clientWidth / BAR_STEP_PX))));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!stream || typeof AudioContext === 'undefined') return;
    const context = new AudioContext();
    const source = context.createMediaStreamSource(stream);
    const analyser = context.createAnalyser();
    analyser.fftSize = 1024;
    source.connect(analyser);
    const samples = new Uint8Array(analyser.fftSize);
    const timer = window.setInterval(() => {
      analyser.getByteTimeDomainData(samples);
      let sum = 0;
      for (const sample of samples) {
        const centered = (sample - 128) / 128;
        sum += centered * centered;
      }
      // Speech RMS sits around 0.02-0.2; the double square root keeps quiet voices visible.
      const level = Math.min(1, Math.sqrt(Math.sqrt(sum / samples.length)) * 1.6);
      setLevels((prev) => [...prev.slice(1), level]);
    }, 70);
    return () => {
      window.clearInterval(timer);
      source.disconnect();
      void context.close();
    };
  }, [stream]);

  return (
    <span ref={boxRef} className="flex-1 min-w-0 h-7 flex items-center justify-end gap-[2px] overflow-hidden" aria-hidden="true">
      {levels.slice(-barCount).map((level, i) => (
        <i
          key={i}
          className="block w-[3px] h-full shrink-0 rounded-full bg-rose-500 origin-center transition-transform duration-75"
          style={{ transform: `scaleY(${Math.max(0.1, level)})`, opacity: level > 0.05 ? 1 : 0.45 }}
        />
      ))}
    </span>
  );
};

interface Props {
  disabled?: boolean;
  /** Sends the finished clip; rejects with a message to show when it fails. */
  onSend: (blob: Blob) => Promise<void>;
  onError: (message: string) => void;
  /** Asks the OS for the microphone first (macOS); resolves false when refused. */
  askMicrophone?: () => Promise<boolean>;
}

/**
 * Mic button of the Zalo composer. Click to record, click stop to listen back, then send or delete.
 * While recording or previewing it covers the composer row (the row must be `relative`).
 */
export const ZaloVoiceRecorder: React.FC<Props> = ({ disabled, onSend, onError, askMicrophone }) => {
  const [stage, setStage] = useState<Stage>('idle');
  const [seconds, setSeconds] = useState(0);
  const [clip, setClip] = useState<{ blob: Blob; url: string; seconds: number } | null>(null);
  const [playing, setPlaying] = useState(false);
  const [position, setPosition] = useState(0);
  const [sending, setSending] = useState(false);
  const [stream, setStream] = useState<MediaStream | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const startedAtRef = useRef(0);
  const discardRef = useRef(false);
  const audioRef = useRef<HTMLAudioElement>(null);

  // Stop the mic and free the preview when the composer goes away (conversation switched, window closed).
  useEffect(
    () => () => {
      discardRef.current = true;
      const rec = recorderRef.current;
      if (rec && rec.state !== 'inactive') rec.stop();
    },
    []
  );
  useEffect(() => () => {
    if (clip) URL.revokeObjectURL(clip.url);
  }, [clip]);

  useEffect(() => {
    if (stage !== 'recording') return;
    const timer = window.setInterval(() => {
      const s = (Date.now() - startedAtRef.current) / 1000;
      setSeconds(s);
      if (s >= MAX_VOICE_SECONDS) recorderRef.current?.stop();
    }, 250);
    return () => window.clearInterval(timer);
  }, [stage]);

  const start = async () => {
    if (typeof MediaRecorder === 'undefined' || !MediaRecorder.isTypeSupported(ZALO_VOICE_MIME)) {
      onError('Máy này không ghi được âm thanh AAC nên chưa gửi được tin nhắn thoại Zalo.');
      return;
    }
    try {
      if (askMicrophone && !(await askMicrophone())) {
        onError('Chưa cho phép dùng micro. Mở Cài đặt hệ thống → Quyền riêng tư → Micro để bật cho app.');
        return;
      }
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const recorder = new MediaRecorder(stream, { mimeType: ZALO_VOICE_MIME });
      if (!recorder.mimeType.includes('mp4a')) {
        stream.getTracks().forEach((t) => t.stop());
        onError('Máy này không ghi được âm thanh AAC nên chưa gửi được tin nhắn thoại Zalo.');
        return;
      }
      chunksRef.current = [];
      discardRef.current = false;
      recorder.ondataavailable = (e) => {
        if (e.data.size > 0) chunksRef.current.push(e.data);
      };
      recorder.onstop = () => {
        stream.getTracks().forEach((t) => t.stop());
        setStream(null);
        recorderRef.current = null;
        const took = (Date.now() - startedAtRef.current) / 1000;
        const blob = new Blob(chunksRef.current, { type: recorder.mimeType || 'audio/mp4' });
        chunksRef.current = [];
        if (discardRef.current || blob.size === 0) {
          setStage('idle');
          return;
        }
        setClip({ blob, url: URL.createObjectURL(blob), seconds: Math.min(took, MAX_VOICE_SECONDS) });
        setPosition(0);
        setPlaying(false);
        setStage('preview');
      };
      startedAtRef.current = Date.now();
      setSeconds(0);
      recorder.start();
      recorderRef.current = recorder;
      setStream(stream);
      setStage('recording');
    } catch {
      onError('Không mở được micro. Kiểm tra micro đã cắm và đã cho phép app dùng micro.');
    }
  };

  const stop = () => recorderRef.current?.stop();

  const discard = () => {
    if (stage === 'recording') {
      discardRef.current = true;
      recorderRef.current?.stop();
      return;
    }
    audioRef.current?.pause();
    setClip(null);
    setStage('idle');
  };

  const send = async () => {
    if (!clip || sending) return;
    audioRef.current?.pause();
    setSending(true);
    try {
      await onSend(clip.blob);
      setClip(null);
      setStage('idle');
    } catch (e: any) {
      onError(e?.message || 'Gửi tin nhắn thoại thất bại');
    } finally {
      setSending(false);
    }
  };

  const togglePlay = () => {
    const a = audioRef.current;
    if (!a) return;
    if (a.paused) void a.play();
    else a.pause();
  };

  if (stage === 'idle') {
    return (
      <button
        type="button"
        onClick={start}
        disabled={disabled}
        className="p-2.5 rounded-lg border border-slate-200 dark:border-slate-700 text-slate-500 hover:text-blue-600 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50 cursor-pointer shrink-0"
        title="Ghi tin nhắn thoại (tối đa 5 phút)"
        aria-label="Ghi tin nhắn thoại"
      >
        <Mic className="w-4 h-4" />
      </button>
    );
  }

  const total = stage === 'preview' && clip ? clip.seconds : seconds;
  const progress = stage === 'preview' && clip && clip.seconds > 0 ? Math.min(1, position / clip.seconds) : 0;

  return (
    <div className="absolute inset-0 z-10 flex items-center gap-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2">
      <button
        type="button"
        onClick={discard}
        disabled={sending}
        className="p-2 rounded-lg text-slate-500 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/40 disabled:opacity-50 cursor-pointer shrink-0"
        title="Xóa bản ghi"
        aria-label="Xóa bản ghi"
      >
        <Trash2 className="w-4 h-4" />
      </button>

      {stage === 'recording' ? (
        <div className="flex-1 flex items-center gap-2 min-w-0" role="status" aria-live="polite">
          <span className="relative flex w-2.5 h-2.5 shrink-0">
            <span className="absolute inline-flex h-full w-full rounded-full bg-rose-400 opacity-75 animate-ping" />
            <span className="relative inline-flex w-2.5 h-2.5 rounded-full bg-rose-500" />
          </span>
          <span className="text-xs font-semibold text-slate-700 dark:text-slate-200 tabular-nums shrink-0">{formatVoiceTime(seconds)}</span>
          <VoiceLevelMeter stream={stream} />
          <span className="sr-only">Đang ghi âm, bấm nút dừng để nghe lại trước khi gửi</span>
        </div>
      ) : (
        <div className="flex-1 flex items-center gap-2 min-w-0">
          <button
            type="button"
            onClick={togglePlay}
            className="w-8 h-8 rounded-full bg-blue-600 hover:bg-blue-700 text-white flex items-center justify-center cursor-pointer shrink-0"
            aria-label={playing ? 'Tạm dừng' : 'Nghe lại'}
            title={playing ? 'Tạm dừng' : 'Nghe lại'}
          >
            {playing ? <Pause className="w-3.5 h-3.5" fill="currentColor" /> : <Play className="w-3.5 h-3.5" fill="currentColor" />}
          </button>
          <div className="flex-1 h-1.5 rounded-full bg-slate-200 dark:bg-slate-700 overflow-hidden">
            <div className="h-full bg-blue-600" style={{ width: `${progress * 100}%` }} />
          </div>
          <span className="text-xs font-semibold text-slate-600 dark:text-slate-300 tabular-nums shrink-0">
            {formatVoiceTime(playing || position > 0 ? position : total)}
          </span>
          {clip && (
            <audio
              ref={audioRef}
              src={clip.url}
              preload="metadata"
              onPlay={() => setPlaying(true)}
              onPause={() => setPlaying(false)}
              onEnded={() => {
                setPlaying(false);
                setPosition(0);
              }}
              onTimeUpdate={(e) => setPosition(e.currentTarget.currentTime)}
            />
          )}
        </div>
      )}

      {stage === 'recording' ? (
        <button
          type="button"
          onClick={stop}
          className="p-2 rounded-lg bg-rose-600 hover:bg-rose-700 text-white cursor-pointer shrink-0"
          title="Dừng ghi"
          aria-label="Dừng ghi"
        >
          <Square className="w-3.5 h-3.5" fill="currentColor" />
        </button>
      ) : (
        <button
          type="button"
          onClick={send}
          disabled={sending || disabled}
          className="px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer shrink-0"
        >
          <Send className="w-3.5 h-3.5" />
          {sending ? 'Đang gửi...' : 'Gửi'}
        </button>
      )}
    </div>
  );
};

/** A received or sent Zalo voice message: play/pause, progress and time. Only one plays at a time. */
export const ZaloVoiceNote: React.FC<{ src: string; isOut: boolean }> = ({ src, isOut }) => {
  const audioRef = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);
  const [position, setPosition] = useState(0);
  const [duration, setDuration] = useState(0);
  const [failed, setFailed] = useState(false);

  const toggle = () => {
    const a = audioRef.current;
    if (!a) return;
    if (a.paused) {
      document.querySelectorAll<HTMLAudioElement>('audio.zalo-voice-note').forEach((other) => {
        if (other !== a) other.pause();
      });
      void a.play().catch(() => setFailed(true));
    } else a.pause();
  };

  const progress = duration > 0 ? Math.min(1, position / duration) : 0;
  return (
    <div className={`flex items-center gap-2 w-56 max-w-full py-0.5 ${isOut ? 'text-white' : 'text-slate-700 dark:text-slate-200'}`}>
      <button
        type="button"
        onClick={toggle}
        disabled={failed}
        className={`w-8 h-8 rounded-full flex items-center justify-center shrink-0 cursor-pointer disabled:opacity-50 ${
          isOut ? 'bg-white/20 hover:bg-white/30' : 'bg-blue-600 hover:bg-blue-700 text-white'
        }`}
        aria-label={playing ? 'Tạm dừng' : 'Phát tin nhắn thoại'}
        title={failed ? 'Không phát được (link Zalo có thể đã hết hạn)' : playing ? 'Tạm dừng' : 'Phát tin nhắn thoại'}
      >
        {playing ? <Pause className="w-3.5 h-3.5" fill="currentColor" /> : <Play className="w-3.5 h-3.5" fill="currentColor" />}
      </button>
      <div className={`flex-1 h-1.5 rounded-full overflow-hidden ${isOut ? 'bg-white/25' : 'bg-slate-200 dark:bg-slate-600'}`}>
        <div className={`h-full ${isOut ? 'bg-white' : 'bg-blue-600'}`} style={{ width: `${progress * 100}%` }} />
      </div>
      <span className="text-[11px] tabular-nums shrink-0">
        {failed ? 'Lỗi' : formatVoiceTime(playing || position > 0 ? position : duration)}
      </span>
      <audio
        ref={audioRef}
        className="zalo-voice-note"
        src={src}
        preload="metadata"
        onLoadedMetadata={(e) => {
          const d = e.currentTarget.duration;
          if (Number.isFinite(d) && d > 0) setDuration(d);
        }}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => {
          setPlaying(false);
          setPosition(0);
        }}
        onTimeUpdate={(e) => setPosition(e.currentTarget.currentTime)}
        onError={() => setFailed(true)}
      />
    </div>
  );
};
