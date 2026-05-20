import { PlayerProvider } from './hooks/PlayerContext';
import { DjStatusBar } from './components/DjStatusBar';
import { NowPlayingCard } from './components/NowPlayingCard';
import { UpNextList } from './components/UpNextList';
import { ChatRoom } from './components/ChatRoom';
import { SessionStarter } from './components/SessionStarter';
import { ScheduleDrawer } from './components/ScheduleDrawer';
import { ClaudioNamecard } from './components/ClaudioNamecard';
import { MeteorDotField } from './components/MeteorDotField';
import { BackgroundScene } from './components/BackgroundScene';
import { useSegueWatcher } from './hooks/useSegueWatcher';
import { useTrackIntro } from './hooks/useTrackIntro';
import { useKeyboardShortcuts } from './hooks/useKeyboardShortcuts';
import { useStore } from './store';
import styles from './App.module.css';

/** useSegueWatcher 必须在 PlayerProvider 内（要拿 audio 元素），所以单独抽个内层组件 */
function SegueGuardian() {
  useSegueWatcher();
  return null;
}

/** useTrackIntro 同样需要在 PlayerProvider 内 */
function TrackIntroGuardian() {
  useTrackIntro();
  return null;
}

function KeyboardGuardian() {
  useKeyboardShortcuts();
  return null;
}

export default function App() {
  const unlocked = useStore((s) => s.unlocked);

  return (
    <PlayerProvider>
      <SegueGuardian />
      <TrackIntroGuardian />
      <KeyboardGuardian />
      <BackgroundScene />
      <div className={styles.app}>
        <main className={`${styles.shell} ${unlocked ? styles.shellVisible : ''}`}>
          <DjStatusBar />
          <section className={styles.playerBlock}>
            <NowPlayingCard />
            <div className={styles.queueArea}>
              <MeteorDotField />
              <UpNextList />
            </div>
          </section>
          <ChatRoom />
        </main>
      </div>
      <SessionStarter />
      <ScheduleDrawer />
      <ClaudioNamecard />
    </PlayerProvider>
  );
}
