import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import './styles/fonts.css';
import './styles/tokens.css';
import './styles/reset.css';
import './styles/globals.css';

if (typeof window !== 'undefined') {
  const check = () => {
    console.log('[WCO] displayMode:', getDisplayMode());
    console.log('[WCO] titlebar-area-height:', getComputedStyle(document.documentElement).getPropertyValue('') || 'N/A');
    const el = document.getElementById('root');
    if (el) {
      const pt = getComputedStyle(el).paddingTop;
      console.log('[WCO] #root padding-top:', pt);
    }
  };
  function getDisplayMode() {
    if (document.fullscreenElement) return 'fullscreen';
    if (window.matchMedia('(display-mode: window-controls-overlay)').matches) return 'window-controls-overlay';
    if (window.matchMedia('(display-mode: standalone)').matches) return 'standalone';
    if (window.matchMedia('(display-mode: minimal-ui)').matches) return 'minimal-ui';
    return 'browser';
  }
  window.addEventListener('DOMContentLoaded', check);
  window.addEventListener('resize', check);
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
