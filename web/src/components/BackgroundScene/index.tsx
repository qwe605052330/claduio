import { useEffect, useRef } from 'react';
import * as THREE from 'three';
import { useMusicAnalyser } from '../../hooks/useMusicAnalyser';
import { usePlayerCtx } from '../../hooks/PlayerContext';
import terrainVertRaw from './terrain.vert.glsl?raw';
import terrainFragRaw from './terrain.frag.glsl?raw';
import noiseRaw from './noise.glsl?raw';
import frostedVertRaw from './frosted.vert.glsl?raw';
import frostedFragRaw from './frosted.frag.glsl?raw';
import styles from './styles.module.css';

// 地形顶点着色器：噪点函数 + 顶点位移
const terrainVertSrc = noiseRaw + '\n' + terrainVertRaw;

// 频段颜色：深青（山脚）→ 亮青（山峰）
const COLOR1 = new THREE.Color('#0d4a3e'); // 深青雾色
const COLOR2 = new THREE.Color('#54d6c0'); // 亮青峰顶
const TINT = new THREE.Color('#1a6e5c');   // 毛玻璃色调

export function BackgroundScene() {
  const { analyserRef } = useMusicAnalyser();
  const { audio } = usePlayerCtx();
  const mountRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const reducedMotion = mq.matches;

    // ---- Renderer ----
    const renderer = new THREE.WebGLRenderer({
      alpha: true,
      antialias: false,
      powerPreference: 'low-power',
    });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.setClearColor(0x000000, 0);
    renderer.domElement.className = styles.canvas;

    const mount = mountRef.current;
    if (!mount) return;
    mount.appendChild(renderer.domElement);

    // ---- Scene & Camera ----
    const scene = new THREE.Scene();
    const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
    camera.position.z = 1;

    // ---- 频率纹理（1D → 2D，512x1）----
    const freqTexData = new Uint8Array(512);
    const freqTex = new THREE.DataTexture(
      freqTexData, 512, 1,
      THREE.RedFormat, THREE.UnsignedByteType,
    );
    freqTex.needsUpdate = true;

    // ---- Uniforms ----
    const frostedUniforms = {
      uTime: { value: 0 },
      uTint: { value: TINT },
      uOpacity: { value: 1 },
    };

    const terrainUniforms = {
      uTime: { value: 0 },
      uBassEnergy: { value: 0 },
      uMidEnergy: { value: 0 },
      uTrebleEnergy: { value: 0 },
      uFreqTexture: { value: freqTex },
      uColor1: { value: COLOR1 },
      uColor2: { value: COLOR2 },
    };

    // ---- 毛玻璃层（全屏）----
    const frostedMat = new THREE.ShaderMaterial({
      vertexShader: frostedVertRaw,
      fragmentShader: frostedFragRaw,
      uniforms: frostedUniforms,
      glslVersion: THREE.GLSL1,
      transparent: true,
      depthWrite: false,
      depthTest: false,
    });
    const frostedPlane = new THREE.Mesh(
      new THREE.PlaneGeometry(2, 2),
      frostedMat,
    );
    frostedPlane.position.z = -0.5;
    scene.add(frostedPlane);

    // ---- 地形层（下半部分 50%）----
    const terrainMat = new THREE.ShaderMaterial({
      vertexShader: terrainVertSrc,
      fragmentShader: terrainFragRaw,
      uniforms: terrainUniforms,
      glslVersion: THREE.GLSL1,
      transparent: true,
      depthWrite: false,
      depthTest: false,
    });
    const terrainGeo = new THREE.PlaneGeometry(2, 2.0, 80, 80);
    const terrainPlane = new THREE.Mesh(terrainGeo, terrainMat);
    terrainPlane.position.y = 0.0; // 覆盖全屏，上下都有足够空间消散
    terrainPlane.position.z = -0.45;
    scene.add(terrainPlane);

    // ---- Resize ----
    function resize() {
      const w = window.innerWidth;
      const h = window.innerHeight;
      renderer.setSize(w, h, false);
    }
    resize();
    window.addEventListener('resize', resize);

    // ---- reduced motion：仅渲染一帧 ----
    if (reducedMotion) {
      renderer.render(scene, camera);
      return () => {
        window.removeEventListener('resize', resize);
        renderer.dispose();
        frostedGeo.dispose();
        terrainGeo.dispose();
        frostedMat.dispose();
        terrainMat.dispose();
        mount.removeChild(renderer.domElement);
      };
    }

    // ---- 动画循环 ----
    let peakBass = 0;
    let peakMid = 0;
    let peakTreb = 0;
    const frozenFreq = new Uint8Array(512);
    renderer.setAnimationLoop((ms: number) => {
      const t = ms * 0.001;
      const data = analyserRef.current;

      // 毛玻璃
      frostedUniforms.uTime.value = t;
      frostedUniforms.uOpacity.value = 0.85;

      // 地形 —— DJ 说话 ducking 时冻结所有数据，极光不减弱
      const vol = audio?.volume ?? 1;
      if (vol >= 0.95) {
        // 正常音量：追踪峰值 + 更新频率纹理
        peakBass = Math.max(peakBass * 0.995, data.bassEnergy);
        peakMid = Math.max(peakMid * 0.995, data.midEnergy);
        peakTreb = Math.max(peakTreb * 0.995, data.trebleEnergy);
        freqTexData.set(data.smoothData.subarray(0, 512));
        // 同时备份一份冻结用
        frozenFreq.set(data.smoothData.subarray(0, 512));
      } else {
        // ducking：用冻结的频率纹理
        freqTexData.set(frozenFreq);
      }
      freqTex.needsUpdate = true;

      const useBass = vol >= 0.95 ? data.bassEnergy : peakBass;
      const useMid = vol >= 0.95 ? data.midEnergy : peakMid;
      const useTreb = vol >= 0.95 ? data.trebleEnergy : peakTreb;
      terrainUniforms.uTime.value = t;
      terrainUniforms.uBassEnergy.value = useBass;
      terrainUniforms.uMidEnergy.value = useMid;
      terrainUniforms.uTrebleEnergy.value = useTreb;

      renderer.render(scene, camera);
    });

    const frostedGeo = frostedPlane.geometry;

    return () => {
      window.removeEventListener('resize', resize);
      renderer.setAnimationLoop(null);
      renderer.dispose();
      frostedGeo.dispose();
      terrainGeo.dispose();
      frostedMat.dispose();
      terrainMat.dispose();
      if (mount.contains(renderer.domElement)) {
        mount.removeChild(renderer.domElement);
      }
    };
  }, [analyserRef]);

  return <div ref={mountRef} />;
}
