import { createContext, useContext, ReactNode } from 'react';
import { usePlayer, type PlayerControls } from './usePlayer';

const Ctx = createContext<PlayerControls | null>(null);

export function PlayerProvider({ children }: { children: ReactNode }) {
  const controls = usePlayer();
  return <Ctx.Provider value={controls}>{children}</Ctx.Provider>;
}

export function usePlayerCtx(): PlayerControls {
  const v = useContext(Ctx);
  if (!v) throw new Error('usePlayerCtx outside <PlayerProvider>');
  return v;
}
