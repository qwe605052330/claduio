import { useEffect, useRef } from 'react';
import { useStore, nextChatId, currentTrack, currentQueue, currentCursor } from '../../store';
import { postChat } from '../../lib/api';
import { normalizeTracks, buildChatEnv } from '../../lib/types';
import { speak, cancel as cancelTts } from '../../lib/tts';
import { useTtsAnalyser } from '../../hooks/useTtsAnalyser';
import { usePlayerCtx } from '../../hooks/PlayerContext';
import { ChatBubble } from './ChatBubble';
import { Composer } from './Composer';
import { VoiceAura } from '../VoiceAura';
import { RoomAurora } from '../RoomAurora';
import styles from './styles.module.css';

export function ChatRoom() {
  const chat = useStore((s) => s.chat);
  const pushChat = useStore((s) => s.pushChat);
  const patchChat = useStore((s) => s.patchChat);
  const thinking = useStore((s) => s.thinking);
  const setThinking = useStore((s) => s.setThinking);
  const setDjState = useStore((s) => s.setDjState);

  const player = usePlayerCtx();
  const djState = useStore((s) => s.djState);
  const voice = useTtsAnalyser(djState === 'speaking');

  const scrollRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [chat]);

  async function handleSend(text: string) {
    const userMsgId = nextChatId();
    pushChat({
      id: userMsgId,
      role: 'user',
      text,
      timestamp: Date.now(),
    });
    const djMsgId = nextChatId();
    pushChat({
      id: djMsgId,
      role: 'dj',
      text: '',
      timestamp: Date.now(),
      pending: true,
    });

    setThinking(true);
    setDjState('thinking');

    try {
      const store = useStore.getState();
      const cur = currentTrack();
      const env = buildChatEnv({
        cur,
        chat: store.chat,
        queue: currentQueue(store),
        cursor: currentCursor(store),
      });

      const data = await postChat({ message: text, env });
      const tracks = normalizeTracks(data.tracks);
      const say = data.say || '';

      patchChat(djMsgId, {
        text: say || '（安静翻找CD唱片...）',
        pending: false,
        picks: tracks,
        noTts: !say,
      });

      if (say) {
        setDjState('speaking');
        player.duckTo(0.25, 600);
        await speak(say, {
          rate: 1.0,
          onEnd: () => {
            player.duckTo(1.0, 600);
          },
        });
      }
      setDjState('live');
    } catch (err) {
      console.error('[chat] failed', err);
      patchChat(djMsgId, {
        text: '断线了，待会儿再聊…',
        pending: false,
      });
      setDjState('error');
    } finally {
      setThinking(false);
    }
  }

  useEffect(() => () => cancelTts(), []);

  return (
    <section className={styles.room}>
      <VoiceAura
        volume={voice.volume}
        cadence={voice.cadence}
        active={voice.isActive}
      />
      <RoomAurora freqRef={voice.freqRef} active={voice.isActive} />
      <div className={styles.roomBody} ref={scrollRef}>
        {chat.length === 0 && (
          <div className={styles.empty}>
            今日聊点什么…
          </div>
        )}
        {chat.map((m) => (
          <ChatBubble key={m.id} msg={m} />
        ))}
        {thinking && chat[chat.length - 1]?.role !== 'dj' && (
          <div className={styles.thinkingHint}>Claudio 在听…</div>
        )}
      </div>

      <Composer onSend={handleSend} />
    </section>
  );
}
