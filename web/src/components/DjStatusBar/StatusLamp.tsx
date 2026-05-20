import type { DjState } from '../../lib/types';
import { PixelText } from '../PixelText';
import styles from './styles.module.css';

const LABEL: Record<DjState, string> = {
  boot: 'OFF AIR',
  thinking: 'THINKING',
  speaking: 'SPEAKING',
  announcing: 'INTRO',
  live: 'ON AIR',
  error: 'OFFLINE',
};

export function StatusLamp({ state }: { state: DjState }) {
  return (
    <div className={`${styles.lamp} ${styles[`lamp_${state}`]}`}>
      <span className={styles.dot} aria-hidden />
      <PixelText text={LABEL[state]} size="micro" />
    </div>
  );
}
