import { useCallback, useRef, useState } from 'react';
import type { ChatMessage } from '../../lib/types';
import { speak, cancel as cancelTts, ttsAvailable } from '../../lib/tts';
import { usePlayerCtx } from '../../hooks/PlayerContext';
import { useStore } from '../../store';
import { TrackPicks } from './TrackPicks';
import styles from './styles.module.css';

function fmtTimestamp(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function ChatBubble({ msg }: { msg: ChatMessage }) {
  const mine = msg.role === 'user';
  const player = usePlayerCtx();
  const djState = useStore((s) => s.djState);
  const setDjState = useStore((s) => s.setDjState);
  const toggleNamecard = useStore((s) => s.toggleNamecard);
  const [playing, setPlaying] = useState(false);
  const playGen = useRef(0);

  const showTts =
    !mine && !msg.pending && !msg.noTts && !!msg.text?.trim() && ttsAvailable();

  const ttsBusy = djState === 'speaking' || djState === 'thinking';

  const handleTts = useCallback(async () => {
    if (!msg.text?.trim() || ttsBusy) return;
    cancelTts();
    const gen = ++playGen.current;
    setPlaying(true);
    setDjState('speaking');
    player.duckTo(0.25, 600);
    await speak(msg.text, {
      rate: 1.0,
      onEnd: () => {
        if (gen === playGen.current) player.duckTo(1.0, 600);
      },
    });
    if (gen === playGen.current) {
      setPlaying(false);
      setDjState('live');
    }
  }, [msg.text, player, ttsBusy, setDjState]);

  return (
    <div className={`${styles.bubbleRow} ${mine ? styles.bubbleMine : styles.bubbleDj}`}>
      <div className={styles.bubbleHeader}>
        <span className={styles.bubbleAuthor}>
          {mine ? (
            '你'
          ) : (
            <button
              type="button"
              className={styles.bubbleAuthorBtn}
              onClick={toggleNamecard}
              title="查看 Claudio 名片"
            >
              Claudio
            </button>
          )}
        </span>
        <span className={styles.bubbleTime}>{fmtTimestamp(msg.timestamp)}</span>
      </div>
      <div className={styles.bubble}>
        {msg.pending ? (
          <span className={styles.typing} aria-label="思考中">
            <span /><span /><span />
          </span>
        ) : (
          <span className={styles.bubbleText}>{msg.text}</span>
        )}
      </div>
      {showTts && (
        <div className={styles.ttsRow}>
          <button
            type="button"
            className={styles.ttsBtn}
            onClick={handleTts}
            disabled={ttsBusy}
            title="朗读这条"
          >
            {playing ? '…' : '· REPLAY'}
          </button>
        </div>
      )}
      {!!msg.picks?.length && <TrackPicks tracks={msg.picks} />}
    </div>
  );
}
