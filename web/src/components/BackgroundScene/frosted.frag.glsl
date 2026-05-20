uniform float uTime;
uniform vec3 uTint;
uniform float uOpacity;

varying vec2 vUv;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

float smoothNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float a = hash(i);
  float b = hash(i + vec2(1.0, 0.0));
  float c = hash(i + vec2(0.0, 1.0));
  float d = hash(i + vec2(1.0, 1.0));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}

void main() {
  // 多尺度噪点营造磨砂玻璃质感
  float n1 = smoothNoise(vUv * 14.0 + uTime * 0.002);
  float n2 = smoothNoise(vUv * 28.0 + uTime * 0.004 + 100.0);
  float n3 = smoothNoise(vUv * 60.0 + uTime * 0.006 + 200.0);

  // 微妙的垂直渐变：底部稍亮（配合地形）
  float gradient = vUv.y * 0.04;

  // 颗粒感
  float grain = hash(vUv * 600.0 + uTime * 0.05) * 0.02;

  float alpha = (n1 * 0.025 + n2 * 0.012 + n3 * 0.006 + gradient + grain) * uOpacity;
  vec3 color = uTint * (gradient + grain + n1 * 0.008);

  gl_FragColor = vec4(color, clamp(alpha, 0.0, 0.10));
}
