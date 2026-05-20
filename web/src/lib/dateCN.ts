/** 与 server/lib/chat-transcript.js `todayCN` 一致的中国日字符串（用于 localStorage key） */
export function todayCN(): string {
  const d = new Date();
  const tz = d.getTimezoneOffset();
  const cn = new Date(d.getTime() + (tz + 480) * 60000);
  return `${cn.getFullYear()}-${String(cn.getMonth() + 1).padStart(2, '0')}-${String(cn.getDate()).padStart(2, '0')}`;
}
