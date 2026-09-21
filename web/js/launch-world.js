import { createElement, Pause, Play } from 'lucide';
import { createPixelWorld } from './pixel-world.js';

export function mountLaunchWorld() {
  const hero = document.getElementById('launch-world');
  if (!hero) return;
  const button = document.getElementById('motion-toggle');
  const preference = matchMedia('(prefers-reduced-motion: reduce)');
  let paused = preference.matches;
  const world = createPixelWorld({
    hero, image: hero.querySelector('.launch-landscape'), paused, scene: true, horizon: .648, desktopHorizon: .67,
  });
  const update = () => {
    const label = paused ? 'Play artwork animation' : 'Pause artwork animation';
    button.setAttribute('aria-label', label);
    button.setAttribute('aria-pressed', String(paused));
    button.title = label;
    button.replaceChildren(createElement(paused ? Play : Pause, { class: 'lucide', 'aria-hidden': 'true' }));
    world.setPaused(paused);
  };
  button.addEventListener('click', () => { paused = !paused; update(); });
  preference.addEventListener('change', event => { paused = event.matches; update(); });
  update();
}
