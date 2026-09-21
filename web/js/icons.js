// Icon rendering, on its own.
//
// The same replacement visuals.js does, minus the 3D scene — the pad pages want
// icons without pulling in three.js and the pixel world behind it.

import {
  createElement, ArrowUpRight, ArrowRight, ArrowDown, ArrowLeft,
  RotateCcw, Terminal, Pause, Play, Plus, Search, X,
} from 'lucide';

const icons = {
  'arrow-up-right': ArrowUpRight,
  'arrow-right': ArrowRight,
  'arrow-down': ArrowDown,
  'arrow-left': ArrowLeft,
  'rotate-ccw': RotateCcw,
  terminal: Terminal,
  pause: Pause,
  play: Play,
  plus: Plus,
  search: Search,
  x: X,
};

/** Replace every [data-icon] in `root`. Safe to call again after a render. */
export function paintIcons(root = document) {
  root.querySelectorAll('[data-icon]').forEach((element) => {
    const icon = icons[element.dataset.icon];
    if (icon) element.replaceWith(createElement(icon, { 'aria-hidden': 'true', class: 'lucide' }));
  });
}

paintIcons();
