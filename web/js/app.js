import { createDemo, refreshModel, simulateBurn, claimNext } from './model.js';
import { createTerm } from './term.js';
import { registerCommands } from './commands.js';
import { render, renderAnatomy, initAnatomy, initAttacks, initHolder, initPipeline } from './ui.js';

const $ = id => document.getElementById(id);
if ('scrollRestoration' in history) history.scrollRestoration = 'manual';
try {
  const saved = localStorage.getItem('ziron.theme') ?? localStorage.getItem('ash.theme') ?? localStorage.getItem('wax.theme');
  if (['gold', 'phosphor', 'ice', 'amber'].includes(saved)) document.documentElement.dataset.theme = saved;
} catch {}

async function start() {
  const app = Object.assign(await createDemo(), { attackHistory: [], busy: false, attacking: false });
  app.action = async name => {
    if (app.busy) throw new Error('Another ledger action is running');
    app.busy = true;
    const buttons = [...document.querySelectorAll('[data-action]')];
    buttons.forEach(b => { b.disabled = true; });
    $('explorer-status').textContent = 'Replaying $ZIRON records...';
    try {
      if (name === 'burn') await simulateBurn(app);
      else if (name === 'claim') await claimNext(app);
      else await refreshModel(app);
      renderAnatomy(app);
      $('explorer-status').textContent = 'Seeded simulation / no transactions broadcast';
    } catch (e) {
      $('explorer-status').textContent = e.message;
      throw e;
    } finally {
      app.busy = false;
      buttons.forEach(b => { b.disabled = false; });
      render(app);
    }
  };
  const term = createTerm({
    out: $('term-out'), input: $('term-input'), form: $('term-form'),
    ghost: $('term-ghost'), drawer: $('drawer'), tab: $('drawer-tab'),
  });
  registerCommands(term, app);
  term.head('$ZIRON//1');
  term.print('Public claim ledger and private lineage verifier. Simulated chains; shared protocol modules.', 't-dim');
  initAnatomy(app);
  initAttacks(app);
  await initHolder(app);
  initPipeline();
  render(app);
  $('explorer-status').textContent = 'Seeded simulation / no transactions broadcast';

  document.querySelectorAll('[data-action]').forEach(el => {
    el.addEventListener('click', () => app.action(el.dataset.action).catch(() => {}));
  });
  document.querySelectorAll('[data-cmd]').forEach(el => {
    el.addEventListener('click', async () => { term.open(); await term.run(el.dataset.cmd); });
  });
  $('state-root').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(app.root.root);
      $('root-note').textContent = 'Claim root copied';
    } catch { $('root-note').textContent = 'Clipboard unavailable. The root remains selectable.'; }
  });
}
start().catch(e => {
  $('explorer-status').textContent = 'Unable to initialize $ZIRON: ' + e.message;
  console.error(e);
});

document.querySelectorAll('[data-scroll]').forEach(el => {
  el.addEventListener('click', () => document.querySelector(el.dataset.scroll)?.scrollIntoView({ behavior: 'smooth' }));
});
const tickClock = () => { $('stat-clock').textContent = new Date().toISOString().slice(11, 19); };
tickClock();
setInterval(tickClock, 1000);
// Only in-page anchors take part in scroll-spy. The nav also carries links to
// other pages now, and treating those as selectors throws.
const navLinks = [...document.querySelectorAll('.hud-nav a')]
  .filter(link => (link.getAttribute('href') || '').startsWith('#'));
const navSections = navLinks.map(link => document.querySelector(link.getAttribute('href')));
function updateNavigation() {
  if (!navLinks.length) return;
  let active = 0;
  navSections.forEach((section, index) => {
    if (section && section.getBoundingClientRect().top <= innerHeight * .35) active = index;
  });
  navLinks.forEach((link, index) => {
    link.classList.toggle('active', index === active);
    if (index === active) link.setAttribute('aria-current', 'location');
    else link.removeAttribute('aria-current');
  });
}
addEventListener('scroll', updateNavigation, { passive: true });
addEventListener('resize', updateNavigation, { passive: true });
updateNavigation();
