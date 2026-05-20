import { useEffect, useRef, type MutableRefObject } from 'react';
import * as THREE from 'three';
import terrainVertRaw from '../BackgroundScene/terrain.vert.glsl?raw';
import noiseRaw from '../BackgroundScene/noise.glsl?raw';
import roomAuroraFragRaw from './room-aurora.frag.glsl?raw';
import type { TtsFreqData } from '../../hooks/useTtsAnalyser';
import styles from './styles.module.css';

const terrainVertSrc = noiseRaw + '\n' + terrainVertRaw;

const COLOR1 = new THREE.Color('#0d4a3e');
const COLOR2 = new THREE.Color('#54d6c0');

interface Props {
  freqRef: MutableRefObject<TtsFreqData>;
  active: boolean;
}

export function RoomAurora({ freqRef, active }: Props) {
  const mountRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const reducedMotion = mq.matches;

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

    const scene = new THREE.Scene();
    const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
    camera.position.z = 1;

    // Frequency texture (512x1 DataTexture)
    const freqTexData = new Uint8Array(512);
    const freqTex = new THREE.DataTexture(
      freqTexData, 512, 1,
      THREE.RedFormat, THREE.UnsignedByteType,
    );
    freqTex.needsUpdate = true;

    const terrainUniforms = {
      uTime: { value: 0 },
      uBassEnergy: { value: 0 },
      uMidEnergy: { value: 0 },
      uTrebleEnergy: { value: 0 },
      uFreqTexture: { value: freqTex },
      uColor1: { value: COLOR1 },
      uColor2: { value: COLOR2 },
    };

    const terrainMat = new THREE.ShaderMaterial({
      vertexShader: terrainVertSrc,
      fragmentShader: roomAuroraFragRaw,
      uniforms: terrainUniforms,
      glslVersion: THREE.GLSL1,
      transparent: true,
      depthWrite: false,
      depthTest: false,
    });
    const terrainGeo = new THREE.PlaneGeometry(2, 2, 80, 80);
    const terrainPlane = new THREE.Mesh(terrainGeo, terrainMat);
    terrainPlane.position.z = -0.45;
    scene.add(terrainPlane);

    function resize() {
      const rect = mount!.getBoundingClientRect();
      const w = rect.width;
      const h = rect.height;
      if (w <= 0 || h <= 0) return;
      renderer.setSize(w, h, false);
    }
    resize();
    const ro = new ResizeObserver(() => resize());
    ro.observe(mount);

    if (reducedMotion) {
      renderer.render(scene, camera);
      return () => {
        ro.disconnect();
        renderer.dispose();
        terrainGeo.dispose();
        terrainMat.dispose();
        if (mount!.contains(renderer.domElement)) {
          mount!.removeChild(renderer.domElement);
        }
      };
    }

    // Smooth active for fade control (drives overall opacity)
    const smoothActive = { v: 0 };

    renderer.setAnimationLoop((ms: number) => {
      const t = ms * 0.001;

      const fd = freqRef.current;
      const targetActive = active ? 1 : 0;
      smoothActive.v += (targetActive - smoothActive.v) * (active ? 0.15 : 0.03);

      if (smoothActive.v < 0.002 && fd.bassEnergy < 0.01) {
        renderer.render(scene, camera);
        return;
      }

      freqTexData.set(fd.smoothData.subarray(0, 512));
      freqTex.needsUpdate = true;

      terrainUniforms.uTime.value = t;
      terrainUniforms.uBassEnergy.value = fd.bassEnergy;
      terrainUniforms.uMidEnergy.value = fd.midEnergy;
      terrainUniforms.uTrebleEnergy.value = fd.trebleEnergy;

      // Fade aurora alpha via a uniform-like trick: scale down energies when inactive
      const fade = smoothActive.v;
      terrainUniforms.uBassEnergy.value = fd.bassEnergy * fade;
      terrainUniforms.uMidEnergy.value = fd.midEnergy * fade;
      terrainUniforms.uTrebleEnergy.value = fd.trebleEnergy * fade;

      renderer.render(scene, camera);
    });

    return () => {
      ro.disconnect();
      renderer.setAnimationLoop(null);
      renderer.dispose();
      terrainGeo.dispose();
      terrainMat.dispose();
      if (mount!.contains(renderer.domElement)) {
        mount!.removeChild(renderer.domElement);
      }
    };
  }, [freqRef, active]);

  return <div ref={mountRef} className={styles.mount} />;
}
