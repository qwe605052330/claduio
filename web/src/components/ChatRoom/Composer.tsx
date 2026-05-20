import { useState } from 'react';
import { useStore } from '../../store';
import styles from './styles.module.css';

interface Props {
  onSend: (text: string) => void;
}

export function Composer({ onSend }: Props) {
  const [text, setText] = useState('');
  // DJ 念稿/思考时锁输入：避免一边 TTS 在念、一边用户问下一句把上下文搞乱。
  // 三种状态都视为「Claudio 占着麦」：
  //   - thinking  brain 在生成回答
  //   - speaking  TTS 正在念（包含 segue / slot-open / track-intro / 用户问答的回答）
  // djState='speaking' 期间用户也不该开口——一个礼貌的电台守序设定
  const thinking = useStore((s) => s.thinking);
  const djState = useStore((s) => s.djState);
  const locked = thinking || djState === 'speaking' || djState === 'announcing';

  function submit() {
    const v = text.trim();
    if (!v || locked) return;
    onSend(v);
    setText('');
  }

  function handleKey(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      submit();
    }
  }

  const placeholder = thinking
    ? 'Claudio 在想…'
    : djState === 'announcing'
      ? 'Claudio 在报幕…'
      : djState === 'speaking'
        ? 'Claudio 在说话…'
        : '听点什么...';

  return (
    <form
      className={styles.composer}
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <input
        className={styles.composerInput}
        type="text"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={handleKey}
        placeholder={placeholder}
        disabled={locked}
        autoComplete="off"
      />
      <button
        className={styles.composerSend}
        type="submit"
        disabled={locked || !text.trim()}
        aria-label="发送"
      >
        <svg viewBox="0 0 24 24" width="14" height="14">
          <path fill="currentColor" d="M3 11l18-8-8 18-2-7z" />
        </svg>
      </button>
    </form>
  );
}
