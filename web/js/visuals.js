import {
  Scene, PerspectiveCamera, WebGLRenderer, Group, Shape, ExtrudeGeometry,
  Mesh, MeshStandardMaterial, MeshBasicMaterial, PlaneGeometry,
  AmbientLight, DirectionalLight, TextureLoader, SRGBColorSpace,
  LinearMipmapLinearFilter, LinearFilter, ACESFilmicToneMapping,
} from 'three';
import { createElement, ArrowUpRight, ArrowRight, ArrowDown, RotateCcw, Terminal, Pause, Play, Plus } from 'lucide';
import { createPixelWorld } from './pixel-world.js';

const icons = { 'arrow-up-right': ArrowUpRight, 'arrow-right': ArrowRight, 'arrow-down': ArrowDown, 'rotate-ccw': RotateCcw, terminal: Terminal, pause: Pause, plus: Plus };
document.querySelectorAll('[data-icon]').forEach((element) => {
  const icon = icons[element.dataset.icon];
  if (icon) element.replaceWith(createElement(icon, { 'aria-hidden': 'true', class: 'lucide' }));
});

const stage = document.getElementById('seal-stage');
const hero = document.getElementById('hero');
const canvas = document.getElementById('seal-canvas');
const motionButton = document.getElementById('motion-toggle');
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
let paused = reducedMotion.matches;
const world = createPixelWorld({ hero, image: hero.querySelector('.hero-landscape'), paused });
let syncSealMotion = () => {};

// The pause control was removed from the header. Reduced motion is still
// honoured through the media query below, which is the accessible part.
function updateMotionButton() {
  if (!motionButton) return;
  const label = paused ? 'Play artwork animation' : 'Pause artwork animation';
  motionButton.setAttribute('aria-label', label);
  motionButton.setAttribute('aria-pressed', String(paused));
  motionButton.title = label;
  motionButton.replaceChildren(createElement(paused ? Play : Pause, { 'aria-hidden': 'true', class: 'lucide' }));
}
updateMotionButton();
function setMotion(value) {
  paused = value;
  world.setPaused(paused);
  updateMotionButton();
  syncSealMotion();
}
motionButton?.addEventListener('click', () => setMotion(!paused));
reducedMotion.addEventListener('change', (event) => setMotion(event.matches));

// The stepped perimeter is geometry, so its thickness and notches catch the light.
function stampOutline() {
  const shape = new Shape();
  const half = 1.4;
  const pitch = 2 * half / 18;
  const point = (x, y, edge) => {
    const angle = -edge * Math.PI / 2;
    return [x * Math.cos(angle) - y * Math.sin(angle), x * Math.sin(angle) + y * Math.cos(angle)];
  };
  shape.moveTo(-half, half);
  for (let edge = 0; edge < 4; edge++) {
    for (let i = 0; i < 18; i++) {
      const x = -half + i * pitch;
      for (const [px, py] of [[x + pitch * .25, half], [x + pitch * .25, half - .065], [x + pitch * .7, half - .065], [x + pitch * .7, half], [x + pitch, half]]) {
        shape.lineTo(...point(px, py, edge));
      }
    }
  }
  shape.closePath();
  return shape;
}

async function mountSeal() {
  let renderer;
  try {
    renderer = new WebGLRenderer({ canvas, alpha: true, antialias: true, powerPreference: 'low-power', preserveDrawingBuffer: true });
    renderer.setPixelRatio(Math.min(devicePixelRatio, 1.75));
    renderer.outputColorSpace = SRGBColorSpace;
    renderer.toneMapping = ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.45;
    const scene = new Scene();
    const camera = new PerspectiveCamera(38, 1, .1, 30);
    camera.position.z = 5.7;
    const seal = new Group();
    scene.add(seal);
    const geometry = new ExtrudeGeometry(stampOutline(), {
      depth: .11, bevelEnabled: true, bevelThickness: .008,
      bevelSize: .008, bevelSegments: 1, steps: 1, curveSegments: 1,
    });
    const paper = new MeshStandardMaterial({ color: '#f2f1dc', metalness: .15, roughness: .64 });
    const edge = new MeshStandardMaterial({ color: '#bc9065', metalness: .65, roughness: .28 });
    seal.add(new Mesh(geometry, [paper, edge]));
    const foil = new Mesh(new PlaneGeometry(2.56, 2.56), new MeshStandardMaterial({ color: '#e6b87a', metalness: .7, roughness: .27 }));
    foil.position.z = .123;
    seal.add(foil);
    const texture = await new TextureLoader().loadAsync('assets/ziron-note.png');
    texture.colorSpace = SRGBColorSpace;
    texture.minFilter = LinearMipmapLinearFilter;
    texture.magFilter = LinearFilter;
    texture.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
    const print = new Mesh(new PlaneGeometry(2.49, 2.49), new MeshBasicMaterial({ map: texture, toneMapped: false }));
    print.position.z = .128;
    seal.add(print);
    scene.add(new AmbientLight('#ffffff', 2));
    const key = new DirectionalLight('#fff6dc', 3);
    key.position.set(-3, 5, 6);
    scene.add(key);
    const rim = new DirectionalLight('#ff6c28', 3);
    rim.position.set(4, -2, 2);
    scene.add(rim);

    let visible = true;
    let failed = false;
    let clock = 0;
    let previous = 0;
    let px = 0, py = 0;
    const draw = (now = 0) => {
      if (failed) return;
      const delta = previous ? Math.min((now - previous) / 1000, .05) : 0;
      previous = now;
      if (!paused) {
        clock += delta;
        const drift = Math.sin(clock * .6) * .055;
        const targetX = .08 + py * .17;
        const targetY = -.22 + px * .32 + drift;
        seal.rotation.x += (targetX - seal.rotation.x) * .055;
        seal.rotation.y += (targetY - seal.rotation.y) * .055;
        seal.rotation.z = -.12 + Math.sin(clock * .42) * .035;
        seal.position.y = Math.sin(clock * .8) * .075;
      }
      renderer.render(scene, camera);
    };
    const sync = () => {
      previous = 0;
      renderer.setAnimationLoop(!failed && visible && !document.hidden && !paused ? draw : null);
      if (!failed && visible && !document.hidden) draw();
    };
    syncSealMotion = sync;
    const resize = () => {
      const width = stage.clientWidth, height = stage.clientHeight;
      if (!width || !height) return;
      camera.aspect = width / height;
      // Fit the entire tilted stamp to both the portrait and landscape stage.
      camera.position.z = camera.aspect < 1 ? 5.7 / camera.aspect : 5.7;
      camera.updateProjectionMatrix();
      renderer.setSize(width, height, false);
      draw();
    };
    seal.rotation.set(.08, -.22, -.12);
    new ResizeObserver(resize).observe(stage);
    new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; sync(); }).observe(hero);
    document.addEventListener('visibilitychange', sync);
    hero.addEventListener('pointermove', (event) => {
      if (paused || event.pointerType === 'touch') return;
      const rect = hero.getBoundingClientRect();
      px = (event.clientX - rect.left) / rect.width * 2 - 1;
      py = (event.clientY - rect.top) / rect.height * 2 - 1;
    }, { passive: true });
    hero.addEventListener('pointerleave', () => { px = 0; py = 0; });
    canvas.addEventListener('webglcontextlost', (event) => {
      event.preventDefault();
      failed = true;
      renderer.setAnimationLoop(null);
      stage.classList.remove('ready');
      stage.querySelector('.seal-fallback').removeAttribute('aria-hidden');
    });
    canvas.addEventListener('webglcontextrestored', () => {
      failed = false;
      resize();
      stage.classList.add('ready');
      stage.querySelector('.seal-fallback').setAttribute('aria-hidden', 'true');
      sync();
    });
    addEventListener('pagehide', () => renderer.setAnimationLoop(null));
    addEventListener('pageshow', sync);
    resize();
    stage.classList.add('ready');
    stage.querySelector('.seal-fallback').setAttribute('aria-hidden', 'true');
    sync();
  } catch (error) {
    renderer?.dispose();
    stage.classList.remove('ready');
    canvas.hidden = true;
    console.warn('$ZIRON artwork is using its static fallback.', error.message);
  }
}

mountSeal();
