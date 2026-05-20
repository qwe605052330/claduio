uniform float uTime;
uniform float uBassEnergy;
uniform float uMidEnergy;
uniform float uTrebleEnergy;
uniform vec3 uColor1;
uniform vec3 uColor2;

varying vec2 vUv;
varying float vIntensity;

void main() {
  // 音乐能量驱动雾气彩带上下跳动
  float energy = uBassEnergy * 0.5 + uMidEnergy * 0.35 + uTrebleEnergy * 0.15;
  float bandCenter = 0.70 + energy * 0.15; // 页面上半部分，音乐响时微上移

  // 以 bandCenter 为中心做镜像渐隐 —— 雾气彩带
  float mirrorFade = 1.0 - smoothstep(0.0, 1.0, abs(vUv.y - bandCenter) * 1.0);

  // 雾气浓淡由律动强度驱动
  float g = clamp(vIntensity * 2.8, 0.0, 1.0);
  vec3 color = mix(uColor1, uColor2, g);

  float alpha = mirrorFade * (0.10 + g * 0.65);

  gl_FragColor = vec4(color, alpha);
}
