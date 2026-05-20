import { useEffect, useRef } from 'react';
import * as THREE from 'three';
import { useStore } from '../../store';

const BOX = 1;
const HEAD_W = 4, HEAD_H = 4, HEAD_D = 3;
const BODY_W = 3.6, BODY_H = 3, BODY_D = 2;
const ARM_W = 0.9, ARM_H = 2.8, ARM_D = 0.9;

const COLOR_SKIN = 0xf5c5a3;
const COLOR_HAIR = 0x2a2a2a;
const COLOR_TOP = 0x1a3a3a;      // dark teal / ink green
const COLOR_SKIRT = 0x1a3a3a;
const COLOR_TQ = 0x5eead4;       // teal headphones
const COLOR_EYE = 0x1a1a2e;
const COLOR_LASH = 0x111111;
const COLOR_LIP = 0xe07070;

function box(w: number, h: number, d: number, color: number): THREE.Mesh {
  const g = new THREE.BoxGeometry(w * BOX, h * BOX, d * BOX);
  const m = new THREE.MeshToonMaterial({ color });
  return new THREE.Mesh(g, m);
}

export function VoxelDj() {
  const mountRef = useRef<HTMLDivElement | null>(null);
  const headRef = useRef<THREE.Group | null>(null);
  const lArmRef = useRef<THREE.Group | null>(null);
  const rArmRef = useRef<THREE.Group | null>(null);
  const rForearmRef = useRef<THREE.Group | null>(null);
  const rendererRef = useRef<THREE.WebGLRenderer | null>(null);
  const rafRef = useRef(0);
  const timeRef = useRef(0);

  useEffect(() => {
    const mount = mountRef.current;
    if (!mount) return;

    const size = mount.clientWidth;
    const scene = new THREE.Scene();

    const camera = new THREE.PerspectiveCamera(35, 1, 0.1, 50);
    camera.position.set(5, 0.5, 18);
    camera.lookAt(0, 0, 0);

    const renderer = new THREE.WebGLRenderer({ alpha: true, antialias: false });
    renderer.setSize(size, size, false);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.setClearColor(0x000000, 0);
    mount.appendChild(renderer.domElement);
    rendererRef.current = renderer;

    const ambient = new THREE.AmbientLight(0xffffff, 0.7);
    scene.add(ambient);
    const dir = new THREE.DirectionalLight(0xffffff, 0.6);
    dir.position.set(5, 8, 5);
    scene.add(dir);

    // --- Build figure ---
    const root = new THREE.Group();
    scene.add(root);

    // Head
    const headGroup = new THREE.Group();
    headGroup.position.y = 0;
    root.add(headGroup);
    headRef.current = headGroup;

    const head = box(HEAD_W, HEAD_H, HEAD_D, COLOR_SKIN);
    head.position.y = 0;
    headGroup.add(head);

    // Hair top
    const hairTop = box(HEAD_W + 0.4, 1.2, HEAD_D + 0.6, COLOR_HAIR);
    hairTop.position.y = HEAD_H / 2 + 0.2;
    headGroup.add(hairTop);

    // Hair sides (long, draping past head)
    for (const side of [-1, 1]) {
      const hairSide = box(1.0, HEAD_H + 2, HEAD_D + 0.2, COLOR_HAIR);
      hairSide.position.set(side * (HEAD_W / 2 + 0.2), -1.0, -0.2);
      headGroup.add(hairSide);
    }

    // Hair back
    const hairBack = box(HEAD_W + 0.4, HEAD_H + 1.5, 1.0, COLOR_HAIR);
    hairBack.position.set(0, -0.5, -(HEAD_D / 2 + 0.3));
    headGroup.add(hairBack);

    // Eyes (slightly larger, rounder feel)
    const eyes: THREE.Mesh[] = [];
    for (const side of [-1, 1]) {
      const eye = box(0.9, 0.9, 0.3, COLOR_EYE);
      eye.position.set(side * 0.9, 0.8, HEAD_D / 2);
      headGroup.add(eye);
      eyes.push(eye);
    }

    // Eyelashes
    for (const side of [-1, 1]) {
      const lash = box(1.1, 0.25, 0.3, COLOR_LASH);
      lash.position.set(side * 0.9, 1.35, HEAD_D / 2);
      headGroup.add(lash);
    }

    // Lip
    const lip = box(1.0, 0.3, 0.3, COLOR_LIP);
    lip.position.set(0, -0.7, HEAD_D / 2);
    headGroup.add(lip);

    // Cheeks (blush, visible when happy)
    const cheeks: THREE.Mesh[] = [];
    for (const side of [-1, 1]) {
      const cheek = box(0.7, 0.5, 0.2, 0xf0a0a0);
      cheek.position.set(side * 1.4, 0.1, HEAD_D / 2);
      cheek.scale.set(0, 0, 0);
      headGroup.add(cheek);
      cheeks.push(cheek);
    }

    // Headphone band
    const band = box(HEAD_W + 1, 0.5, 0.5, COLOR_TQ);
    band.position.y = 1.6;
    headGroup.add(band);

    // Headphone earcups
    for (const side of [-1, 1]) {
      const cup = box(1.4, 1.4, 0.5, COLOR_TQ);
      cup.position.set(side * (HEAD_W / 2 + 0.4), 0, 0);
      headGroup.add(cup);
    }

    // Neck
    const neck = box(1.0, 0.5, 1.0, COLOR_SKIN);
    neck.position.y = -(HEAD_H / 2 + 0.25);
    root.add(neck);

    // Body (top)
    const body = box(BODY_W, BODY_H, BODY_D, COLOR_TOP);
    body.position.y = -(HEAD_H / 2 + BODY_H / 2 + 0.4);
    root.add(body);

    // Skirt
    const skirt = box(BODY_W + 0.8, 1.6, BODY_D + 0.4, COLOR_SKIRT);
    skirt.position.y = -(HEAD_H / 2 + BODY_H + 0.4 + 0.6);
    root.add(skirt);

    // Left arm
    const lArmGroup = new THREE.Group();
    lArmGroup.position.set(-(BODY_W / 2 + 0.2), -(HEAD_H / 2 + 0.2), 0);
    root.add(lArmGroup);
    lArmRef.current = lArmGroup;

    const lArm = box(ARM_W, ARM_H, ARM_D, COLOR_TOP);
    lArm.position.y = -ARM_H / 2;
    lArmGroup.add(lArm);

    const lHand = box(1.0, 0.7, 1.0, COLOR_SKIN);
    lHand.position.y = -ARM_H;
    lArmGroup.add(lHand);

    // Right arm (two segments with elbow)
    const rArmGroup = new THREE.Group();
    rArmGroup.position.set(BODY_W / 2 + 0.2, -(HEAD_H / 2 + 0.2), 0);
    root.add(rArmGroup);
    rArmRef.current = rArmGroup;

    const rUpperArm = box(ARM_W, ARM_H / 2, ARM_D, COLOR_TOP);
    rUpperArm.position.y = -ARM_H / 4;
    rArmGroup.add(rUpperArm);

    const rForearmGroup = new THREE.Group();
    rForearmGroup.position.y = -ARM_H / 2;
    rArmGroup.add(rForearmGroup);
    rForearmRef.current = rForearmGroup;

    const rForearm = box(ARM_W, ARM_H / 2, ARM_D, COLOR_TOP);
    rForearm.position.y = -ARM_H / 4;
    rForearmGroup.add(rForearm);

    const rHand = box(1.0, 0.7, 1.0, COLOR_SKIN);
    rHand.position.y = -ARM_H / 2;
    rForearmGroup.add(rHand);

    // Animation targets
    let targetHeadY = 0;
    let targetLArmZ = 0;
    let targetRArmZ = 0;
    let targetRForearmZ = 0;
    let targetRForearmPosZ = 0;

    function animate() {
      rafRef.current = requestAnimationFrame(animate);
      timeRef.current += 0.016;

      const s = useStore.getState();
      const isPlaying = s.audioState === 'playing';
      const t = timeRef.current;

      // Expression: happy squint + blush when playing, neutral when not
      const targetEyeScaleY = isPlaying ? 0.35 : 1;
      const targetCheekShow = isPlaying ? 1 : 0;
      for (const eye of eyes) {
        eye.scale.y += (targetEyeScaleY - eye.scale.y) * 0.1;
      }
      for (const cheek of cheeks) {
        cheek.scale.x += (targetCheekShow - cheek.scale.x) * 0.1;
        cheek.scale.y += (targetCheekShow - cheek.scale.y) * 0.1;
        cheek.scale.z += (targetCheekShow - cheek.scale.z) * 0.1;
      }

      // Body sway
      const bodySwayZ = isPlaying ? Math.sin(t * 2.5) * 0.06 : 0;
      const bodyBounceY = isPlaying ? Math.abs(Math.sin(t * 3)) * 0.3 : 0;
      root.rotation.z += (bodySwayZ - root.rotation.z) * 0.08;
      root.position.y += (bodyBounceY - root.position.y) * 0.1;

      // Targets
      targetHeadY = isPlaying ? Math.sin(t * 2) * 0.2 : 0;
      targetLArmZ = isPlaying ? -0.6 + Math.sin(t * 2.5) * 0.15 : 0;
      targetRArmZ = isPlaying ? 2.0 : 0;
      targetRForearmZ = isPlaying ? 1.4 : 0;
      targetRForearmPosZ = isPlaying ? 1.0 : 0;

      // Lerp
      if (headRef.current) {
        headRef.current.rotation.y += (targetHeadY - headRef.current.rotation.y) * 0.08;
        headRef.current.rotation.z += (Math.sin(t * 2.3) * 0.03 * (isPlaying ? 1 : 0) - headRef.current.rotation.z) * 0.08;
      }
      if (lArmRef.current) {
        lArmRef.current.rotation.z += (targetLArmZ - lArmRef.current.rotation.z) * 0.08;
      }
      if (rArmRef.current) {
        rArmRef.current.rotation.z += (targetRArmZ - rArmRef.current.rotation.z) * 0.08;
      }
      if (rForearmRef.current) {
        rForearmRef.current.rotation.z += (targetRForearmZ - rForearmRef.current.rotation.z) * 0.08;
        rForearmRef.current.position.z += (targetRForearmPosZ - rForearmRef.current.position.z) * 0.08;
      }

      renderer.render(scene, camera);
    }
    animate();

    return () => {
      cancelAnimationFrame(rafRef.current);
      renderer.dispose();
      scene.traverse((o) => {
        if (o instanceof THREE.Mesh) {
          o.geometry.dispose();
          if (Array.isArray(o.material)) o.material.forEach((m) => m.dispose());
          else o.material.dispose();
        }
      });
      if (mount.contains(renderer.domElement)) {
        mount.removeChild(renderer.domElement);
      }
      rendererRef.current = null;
    };
  }, []);

  return (
    <div
      ref={mountRef}
      style={{ width: '100%', aspectRatio: '1', overflow: 'hidden', borderRadius: 4 }}
    />
  );
}
