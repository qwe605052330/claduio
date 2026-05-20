import styles from './styles.module.css';

interface Props {
  isPlaying: boolean;
  canPrev: boolean;
  canNext: boolean;
  onToggle: () => void;
  onPrev: () => void;
  onNext: () => void;
  onToggleQueue: () => void;
}

export function Controls({
  isPlaying,
  canPrev,
  canNext,
  onToggle,
  onPrev,
  onNext,
  onToggleQueue,
}: Props) {
  return (
    <div className={styles.controls}>
      <IconBtn label="上一首" onClick={onPrev} disabled={!canPrev}>
        <svg viewBox="0 0 24 24" width="14" height="14">
          <path
            fill="currentColor"
            d="M7 6h2v12H7zM10 12l9-6v12z"
          />
        </svg>
      </IconBtn>

      <IconBtn label={isPlaying ? '暂停' : '播放'} primary onClick={onToggle}>
        {isPlaying ? (
          <svg viewBox="0 0 24 24" width="14" height="14">
            <path fill="currentColor" d="M6 5h4v14H6zM14 5h4v14h-4z" />
          </svg>
        ) : (
          <svg viewBox="0 0 24 24" width="14" height="14">
            <path fill="currentColor" d="M7 5l13 7-13 7z" />
          </svg>
        )}
      </IconBtn>

      <IconBtn label="下一首" onClick={onNext} disabled={!canNext}>
        <svg viewBox="0 0 24 24" width="14" height="14">
          <path
            fill="currentColor"
            d="M15 6h2v12h-2zM5 6l9 6-9 6z"
          />
        </svg>
      </IconBtn>

      <IconBtn label="队列" onClick={onToggleQueue}>
        <svg viewBox="0 0 24 24" width="14" height="14">
          <path fill="currentColor" d="M3 6h18v2H3zM3 11h18v2H3zM3 16h12v2H3z" />
        </svg>
      </IconBtn>
    </div>
  );
}

function IconBtn({
  children,
  label,
  primary = false,
  disabled = false,
  onClick,
}: {
  children: React.ReactNode;
  label: string;
  primary?: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      className={`${styles.iconBtn} ${primary ? styles.iconBtnPrimary : ''}`}
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      type="button"
    >
      {children}
    </button>
  );
}
