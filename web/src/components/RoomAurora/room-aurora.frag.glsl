uniform float uTime;
uniform float uBassEnergy;
uniform float uMidEnergy;
uniform float uTrebleEnergy;
uniform vec3 uColor1;
uniform vec3 uColor2;

varying vec2 vUv;
varying float vIntensity;

void main() {
  // 音乐/语音能量
  float energy = uBassEnergy * 0.5 + uMidEnergy * 0.35 + uTrebleEnergy * 0.15;

  // 从底部 (vUv.y=0) 最亮，向上渐隐，覆盖约 65% 房间高度
  float fadeTop = 0.8 + energy * 0.12;
  float fade = 1.0 - smoothstep(0.0, fadeTop, vUv.y);

  // 雾气浓淡
  float g = clamp(vIntensity * 2.8, 0.0, 1.0);
  vec3 color = mix(uColor1, uColor2, g);

  float alpha = fade * (0.12 + g * 0.60);

  gl_FragColor = vec4(color, alpha);
}
