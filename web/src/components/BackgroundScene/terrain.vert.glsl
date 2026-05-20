uniform float uTime;
uniform float uBassEnergy;
uniform float uMidEnergy;
uniform float uTrebleEnergy;
uniform sampler2D uFreqTexture;

varying vec2 vUv;
varying float vIntensity;

// noise.glsl (snoise) prepended by BackgroundScene/index.tsx

void main() {
  vUv = uv;

  // ---- 音乐律动数据（不位移顶点，只传给片元做雾气亮度）----
  float nx = uv.x * 1.6;
  float nz = uTime * 0.025;
  float noiseVal = fbm(vec3(nx, 0.0, nz)) * 0.5 + 0.5;

  float detail = snoise(vec3(uv.x * 4.0, 0.0, uTime * 0.04 + 10.0)) * 0.3;

  float freqX = uv.x * 0.85 + 0.075;
  float freq = texture2D(uFreqTexture, vec2(freqX, 0.0)).r;
  float freq2 = texture2D(uFreqTexture, vec2(freqX * 0.6 + 0.2, 0.0)).r;

  // 均衡响应：不只依赖低音打击感，中高频人声/乐器也能驱动
  float energy = uBassEnergy * 0.35 + uMidEnergy * 0.40 + uTrebleEnergy * 0.25;

  float amplitude = 0.18 + energy * 0.55;
  float value = amplitude * (
    noiseVal * 0.55 +
    detail * 0.15 +
    freq * 0.20 +
    freq2 * 0.10
  );

  vIntensity = value;

  // 不位移顶点 —— 平面保持平整，雾气彩带效果
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
