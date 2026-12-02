'use client';

import { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { Icon } from './ui';
import type { Unit } from '../lib/api';

const ratios: Record<Unit, number> = {
  auto: 1, micron: 0.001, millimeter: 1, centimeter: 10, inch: 25.4, foot: 304.8, meter: 1000,
};

async function parse(file: File) {
  const extension = file.name.split('.').at(-1)?.toLowerCase();
  const material = new THREE.MeshStandardMaterial({ color: 0x8393c7, roughness: 0.72 });
  if (extension === 'stl') {
    const { STLLoader } = await import('three/addons/loaders/STLLoader.js');
    return new THREE.Mesh(new STLLoader().parse(await file.arrayBuffer()), material);
  }
  material.dispose();
  if (extension === 'obj') {
    const { OBJLoader } = await import('three/addons/loaders/OBJLoader.js');
    return new OBJLoader().parse(await file.text());
  }
  if (extension === '3mf') {
    const { ThreeMFLoader } = await import('three/addons/loaders/3MFLoader.js');
    return new ThreeMFLoader().parse(await file.arrayBuffer());
  }
  throw new Error('Формат предпросмотра недоступен.');
}

function disposeObject(object: THREE.Object3D) {
  object.traverse(child => {
    if (!(child instanceof THREE.Mesh || child instanceof THREE.Line || child instanceof THREE.Points)) return;
    child.geometry.dispose();
    const materials = Array.isArray(child.material) ? child.material : [child.material];
    for (const material of materials) {
      for (const value of Object.values(material)) if (value instanceof THREE.Texture) value.dispose();
      material.dispose();
    }
  });
}

export default function Viewer({ file, unit = 'auto', sizeMm, onInvalid }: { file: File; unit?: Unit; sizeMm?: number[] | null; onInvalid?: () => void }) {
  const reportInvalid = useRef(onInvalid);
  reportInvalid.current = onInvalid;
  const host = useRef<HTMLDivElement>(null);
  const controls = useRef<{ reset: () => void; turn: (radians: number) => void; zoom: (factor: number) => void } | null>(null);
  const [size, setSize] = useState<number[]>();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const target = host.current;
    if (!target) return;
    let stopped = false;
    let cleanup: (() => void) | undefined;
    setLoading(true);
    setSize(undefined);
    setError('');
    void (async () => {
      let object: THREE.Object3D | undefined;
      let renderer: THREE.WebGLRenderer | undefined;
      let scene: THREE.Scene | undefined;
      let parsed = false;
      try {
        if (file.size > 12 * 1024 * 1024) {
          setError('Файл слишком большой для предпросмотра. Студия сможет проверить его после загрузки.');
          return;
        }
        object = await parse(file);
        if (stopped) { disposeObject(object); return; }
        const box = new THREE.Box3().setFromObject(object);
        const dimensions = box.getSize(new THREE.Vector3());
        if (box.isEmpty() || !dimensions.toArray().every(Number.isFinite)) throw new Error('В модели нет геометрии для отображения.');
        parsed = true;
        setSize(dimensions.toArray());
        object.position.sub(box.getCenter(new THREE.Vector3()));
        const group = new THREE.Group();
        group.add(object);
        if (!file.name.toLowerCase().endsWith('.obj')) group.rotation.x = -Math.PI / 2;

        const extent = Math.max(...dimensions.toArray()) || 1;
        scene = new THREE.Scene();
        scene.background = new THREE.Color(0xe9ebf8);
        renderer = new THREE.WebGLRenderer({ antialias: true });
        renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
        renderer.domElement.setAttribute('aria-hidden', 'true');
        target.prepend(renderer.domElement);
        const camera = new THREE.PerspectiveCamera(43, 1, extent / 100, extent * 100);
        camera.position.set(extent * 1.8, extent * 1.25, extent * 1.8);
        const orbit = new OrbitControls(camera, renderer.domElement);
        orbit.enableDamping = false;
        orbit.minDistance = extent * 0.35;
        orbit.maxDistance = extent * 12;
        orbit.saveState();
        const grid = new THREE.GridHelper(extent * 3.5, 18, 0xb8c4de, 0xcbd3e8);
        grid.position.y = -new THREE.Box3().setFromObject(group).getSize(new THREE.Vector3()).y / 2;
        const key = new THREE.DirectionalLight(0xffffff, 2.4);
        key.position.set(extent, extent * 2, extent);
        scene.add(group, grid, key, new THREE.HemisphereLight(0xffffff, 0x7780a2, 2));
        const render = () => renderer!.render(scene!, camera);
        orbit.addEventListener('change', render);
        const resize = new ResizeObserver(() => {
          const { clientWidth, clientHeight } = target;
          if (!clientWidth || !clientHeight) return;
          renderer!.setSize(clientWidth, clientHeight, false);
          camera.aspect = clientWidth / clientHeight;
          camera.updateProjectionMatrix();
          render();
        });
        resize.observe(target);
        controls.current = {
          reset: () => orbit.reset(),
          turn: radians => {
            camera.position.sub(orbit.target).applyAxisAngle(new THREE.Vector3(0, 1, 0), radians).add(orbit.target);
            orbit.update();
          },
          zoom: factor => {
            const offset = camera.position.clone().sub(orbit.target);
            const distance = THREE.MathUtils.clamp(offset.length() * factor, orbit.minDistance, orbit.maxDistance);
            camera.position.copy(orbit.target).add(offset.setLength(distance));
            orbit.update();
          },
        };
        cleanup = () => {
          resize.disconnect();
          orbit.dispose();
          grid.dispose();
          disposeObject(group);
          renderer!.dispose();
          renderer!.domElement.remove();
          controls.current = null;
        };
      } catch (failure) {
        if (object) disposeObject(object);
        renderer?.dispose();
        renderer?.domElement.remove();
        if (!stopped && !parsed) reportInvalid.current?.();
        if (!stopped) setError(failure instanceof Error && !failure.message.includes('WebGL') ?
          'Предпросмотр не открылся. Можно отправить файл на проверку.' : '3D-просмотр недоступен в этом браузере.');
      } finally {
        if (!stopped) setLoading(false);
      }
    })();
    return () => { stopped = true; cleanup?.(); };
  }, [file]);

  const measured = sizeMm ?? size?.map(value => value * ratios[unit]);
  const confirmed = !!sizeMm || unit !== 'auto';

  return <section aria-label="3D-просмотр">
    <div className="platform-canvas" ref={host} tabIndex={0} aria-label="Стрелки поворачивают модель, плюс и минус меняют масштаб"
      onKeyDown={event => {
        if (event.target !== event.currentTarget) return;
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') controls.current?.turn(event.key === 'ArrowLeft' ? -0.25 : 0.25);
        else if (event.key === '+' || event.key === '=' || event.key === '-') controls.current?.zoom(event.key === '-' ? 1.25 : 0.8);
        else if (event.key === 'Home') controls.current?.reset();
        else return;
        event.preventDefault();
      }}>
      {loading || error ? <div className="model-placeholder"><Icon name="cube" size={42} /><strong role="status">{error || 'Открываем модель…'}</strong></div> :
        <div className="model-tools">
          <button type="button" className="icon-button" aria-label="Исходный ракурс" onClick={() => controls.current?.reset()}><Icon name="cube" /></button>
          <button type="button" className="icon-button" aria-label="Повернуть модель" onClick={() => controls.current?.turn(Math.PI / 4)}><Icon name="orbit" /></button>
          <button type="button" className="icon-button" aria-label="Приблизить модель" onClick={() => controls.current?.zoom(0.8)}><Icon name="zoom" /></button>
          <button type="button" className="icon-button" aria-label="Отдалить модель" onClick={() => controls.current?.zoom(1.25)}><Icon name="minus" /></button>
        </div>}
    </div>
    {measured && <p className="notice"><Icon name="ruler" />{measured.map(value => value.toLocaleString('ru-RU', { maximumFractionDigits: 2 })).join(' × ')}
      {confirmed ? ' мм' : ' в исходных единицах'}</p>}
  </section>;
}
