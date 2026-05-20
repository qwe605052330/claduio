/// <reference types="vite/client" />
/// <reference types="vite-plugin-pwa/client" />

declare module '*.module.css' {
  const classes: Record<string, string>;
  export default classes;
}

declare module '*.css';
declare module '*.glsl?raw' {
  const src: string;
  export default src;
}
declare module '*.glsl' {
  const src: string;
  export default src;
}
