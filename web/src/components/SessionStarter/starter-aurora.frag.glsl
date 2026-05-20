uniform float uTime;
uniform float uBassEnergy;
uniform float uMidEnergy;
uniform float uTrebleEnergy;
uniform vec3 uColor1;
uniform vec3 uColor2;

varying vec2 vUv;
varying float vIntensity;

void main() {
  float energy = uBassEnergy * 0.5 + uMidEnergy * 0.35 + uTrebleEnergy * 0.15;

  // 彩带中心偏上（天穹区域），微微随能量跳动
  float bandCenter = 0.1 + energy * 0.10;
  float mirrorFade = 1.0 - smoothstep(0.0, 1.0, abs(vUv.y - bandCenter) * 0.9);

  // 横向渐隐 —— 模拟树冠遮挡两侧
  float sideFade = 1.0 - smoothstep(0.25, 0.85, abs(vUv.x - 0.5) * 2.0);

  // 径向渐隐 —— 从天顶中心向外扩散衰减，模拟透过树冠缝隙
  vec2 center = vec2(0.5, 0.6);
  float dist = length((vUv - center) * vec2(1.2, 1.8));
  float radialFade = 1.0 - smoothstep(0.15, 0.75, dist);

  float g = clamp(vIntensity * 3.2, 0.0, 1.0);
  vec3 color = mix(uColor1, uColor2, g);

  float alpha = mirrorFade * sideFade * radialFade * (0.30 + g * 0.70);

  gl_FragColor = vec4(color, alpha);
}
