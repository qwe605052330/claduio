import { useEffect, useState } from 'react';

const WK_ZH = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const;

export interface ClockTick {
  hh: string; // "20"
  mm: string; // "00"
  /** 冒号是否亮（每秒切换） */
  colonOn: boolean;
  /** 例：Mon · 04 · 27 */
  dateLabel: string;
  /** 例：周一 · 4月27日 */
  dateLabelZh: string;
}

function read(now: Date): ClockTick {
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  const colonOn = now.getSeconds() % 2 === 0;
  const wkEn = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'][now.getDay()];
  const dd = String(now.getDate()).padStart(2, '0');
  const month = String(now.getMonth() + 1).padStart(2, '0');
  return {
    hh,
    mm,
    colonOn,
    dateLabel: `${wkEn} · ${month} · ${dd}`,
    dateLabelZh: `${WK_ZH[now.getDay()]} · ${now.getMonth() + 1}月${now.getDate()}日`,
  };
}

export function useClock(): ClockTick {
  const [tick, setTick] = useState<ClockTick>(() => read(new Date()));
  useEffect(() => {
    let timer = 0;
    const loop = () => {
      setTick(read(new Date()));
      const ms = 1000 - (Date.now() % 1000);
      timer = window.setTimeout(loop, ms);
    };
    loop();
    return () => window.clearTimeout(timer);
  }, []);
  return tick;
}
