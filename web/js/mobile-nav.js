import { createElement, Compass, Rows3, Plus, BookOpen, FlaskConical } from 'lucide';

export const destinations = [
  { id: 'explore', label: 'Explore', href: './', icon: Compass },
  { id: 'ledger', label: 'Ledger', href: 'protocol.html#ledger', icon: Rows3 },
  { id: 'launch', label: 'Launch', href: './#launch', icon: Plus },
  { id: 'learn', label: 'Learn', href: 'protocol.html#top', icon: BookOpen },
  { id: 'lab', label: 'Lab', href: 'protocol.html#forgery', icon: FlaskConical },
];

export const protocolSections = [
  ['top', 'Overview'], ['ledger', 'Claim ledger'], ['what', 'What it is'],
  ['different', 'Why it differs'], ['holder', 'Holder proof'], ['mechanism', 'Mechanism'],
  ['anatomy', 'Record bytes'], ['rules', 'The rules'], ['forgery', 'Attack lab'], ['spec', 'Specification'],
];

export function activeDestination(page, section = '') {
  if (page === 'explore') return section === 'launch' ? 'launch' : 'explore';
  if (page === 'asset') return 'explore';
  if (page !== 'protocol') return null;
  if (section === 'forgery') return 'lab';
  return ['ledger', 'holder'].includes(section) ? 'ledger' : 'learn';
}

function mount() {
  const page = document.body.dataset.page;
  const base = new URL('../', import.meta.url);
  const nav = document.createElement('nav');
  nav.className = 'mobile-nav';
  nav.id = 'mobile-nav';
  nav.setAttribute('aria-label', 'Mobile navigation');
  const links = destinations.map(item => {
    const link = document.createElement('a');
    link.href = new URL(item.href, base).href;
    link.dataset.destination = item.id;
    link.className = 'mobile-nav-item' + (item.id === 'launch' ? ' mobile-nav-launch' : '');
    link.title = item.label === 'Launch' ? 'Launch a token' : item.label;
    const icon = document.createElement('span');
    icon.className = 'mobile-nav-icon';
    icon.append(createElement(item.icon, { 'aria-hidden': 'true', class: 'lucide' }));
    const label = document.createElement('span');
    label.textContent = item.label;
    link.append(icon, label);
    nav.append(link);
    return link;
  });
  document.body.append(nav);
  nav.inert = document.body.classList.contains('modal-open');
  document.documentElement.dataset.mobileNav = 'ready';

  const mobile = matchMedia('(max-width: 760px)');
  let select;
  let pickingSection = false;
  const sections = page === 'protocol' ? protocolSections
    .map(([id]) => document.getElementById(id)).filter(Boolean) : [];
  if (sections.length) {
    select = document.createElement('select');
    select.className = 'mobile-section-select';
    select.setAttribute('aria-label', 'Protocol section');
    for (const [id, name] of protocolSections) {
      const option = document.createElement('option');
      option.value = id;
      option.textContent = name;
      select.append(option);
    }
    select.addEventListener('pointerdown', () => { pickingSection = true; });
    select.addEventListener('blur', () => { pickingSection = false; });
    select.addEventListener('keydown', event => { if (event.key === 'Escape') pickingSection = false; });
    select.addEventListener('change', () => { pickingSection = false; location.hash = select.value; });
    document.querySelector('.hud-nav').after(select);
  }

  function update() {
    let section = location.hash.slice(1);
    if (sections.length) {
      section = 'top';
      for (const target of sections) {
        if (target.getBoundingClientRect().top <= 120) section = target.id;
      }
      // Leave the native picker alone while its menu is open.
      if (!pickingSection) select.value = section;
    }
    const active = activeDestination(page, section);
    for (const link of links) {
      if (link.dataset.destination === active) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    }
  }
  let frame = 0;
  function schedule() {
    if (frame || !mobile.matches) return;
    frame = requestAnimationFrame(() => { frame = 0; update(); });
  }
  addEventListener('scroll', schedule, { passive: true });
  addEventListener('resize', schedule, { passive: true });
  addEventListener('hashchange', update);
  document.addEventListener('ziron:navigation', update);
  addEventListener('pageshow', update);
  addEventListener('load', update);
  mobile.addEventListener('change', update);

  // A software keyboard should not leave navigation floating above the form.
  function keyboardState() {
    const viewport = window.visualViewport;
    const editing = document.activeElement?.matches('input, textarea, [contenteditable="true"]');
    const open = mobile.matches && editing && viewport && innerHeight - viewport.height > 150;
    document.documentElement.classList.toggle('mobile-keyboard-open', Boolean(open));
  }
  window.visualViewport?.addEventListener('resize', keyboardState);
  document.addEventListener('focusin', keyboardState);
  document.addEventListener('focusout', () => requestAnimationFrame(keyboardState));
  update();
}

if (typeof document !== 'undefined') mount();
