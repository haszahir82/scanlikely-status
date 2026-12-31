// Builds the status.scanlikely.com page from the data Upptime commits to this
// repo. Upptime still runs the checks (uptime.yml) and keeps history/; this
// replaces only Upptime's generated website.
//
// Inputs (all in this repo, read at build time so visitors never call any API):
//   history/<slug>.yml      current status per service (written on change)
//   history/summary.json    names, uptime, daily minutes down (written daily)
//   git log of history/     one commit per recorded check, with response time
//
// Output: _site/ (index.html, styles.css, logo, favicon), deployed by
// .github/workflows/status-page.yml.
//
// Usage: node status-page/build.mjs [--now 2026-12-30T12:00:00Z]
// Copy rules: ASCII only, no em dashes, no vendor names in visitor text.

import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, '_site');
const DAYS = 90;
const CHART_DAYS = 30;
const CHART_POINTS = 60; // most recent checks drawn in the chart
const DAY_MS = 86400000;

const nowArg = process.argv.indexOf('--now');
const now = nowArg > -1 ? new Date(process.argv[nowArg + 1]) : new Date();

const esc = (s) => String(s).replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const dayKey = (d) => d.toISOString().slice(0, 10);
const fmtDay = (key) => new Date(`${key}T00:00:00Z`).toLocaleDateString('en-US',
  { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });

// history/<slug>.yml is flat "key: value" lines.
function readHistory(slug) {
  const file = join(root, 'history', `${slug}.yml`);
  if (!existsSync(file)) return {};
  return Object.fromEntries(readFileSync(file, 'utf8').split('\n')
    .map((l) => l.match(/^(\w+):\s*(.*)$/)).filter(Boolean).map((m) => [m[1], m[2].trim()]));
}

// Each Upptime check commit reads like "🟩 Website is up (200 in 367 ms) [skip ci]".
function responseSeries(slug, since) {
  let log = '';
  try {
    log = execFileSync('git', ['log', `--since=${since.toISOString()}`, '--format=%cI%x09%s',
      '--', `history/${slug}.yml`], { cwd: root, encoding: 'utf8' });
  } catch { return []; }
  return log.trim().split('\n').map((line) => {
    const [when, subject = ''] = line.split('\t');
    const m = subject.match(/\((\d{3}) in (\d+) ms\)/);
    return m ? { t: new Date(when), ms: Number(m[2]) } : null;
  }).filter(Boolean).reverse();
}

const STATUS_TEXT = { up: 'Operational', degraded: 'Slow', down: 'Down' };

function dayBars(start, minutesDown) {
  const bars = [];
  let monitored = 0, down = 0;
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const startDay = start ? Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate()) : today;
  for (let i = DAYS - 1; i >= 0; i--) {
    const t = today - i * DAY_MS;
    const key = dayKey(new Date(t));
    if (t < startDay) { bars.push({ key, state: 'none', label: `${fmtDay(key)}: no data yet` }); continue; }
    // Minutes this day was watched (first and current day are partial).
    const from = Math.max(t, start ? start.getTime() : t);
    const to = Math.min(t + DAY_MS, now.getTime());
    const watched = Math.max(1, Math.round((to - from) / 60000));
    const mins = Number(minutesDown?.[key] ?? 0);
    monitored += watched; down += Math.min(mins, watched);
    const state = mins === 0 ? 'up' : mins >= 60 ? 'down' : 'partial';
    const label = mins === 0 ? `${fmtDay(key)}: no downtime`
      : `${fmtDay(key)}: down for ${mins} minute${mins === 1 ? '' : 's'}`;
    bars.push({ key, state, label });
  }
  const pct = monitored ? (100 * (monitored - down)) / monitored : null;
  return { bars, pct };
}

function sparkline(points) {
  if (points.length < 2) {
    return `<p class="chart-empty">Not enough checks yet to draw a chart.</p>`;
  }
  // Evenly spaced by check, not by clock: checks minutes apart would otherwise
  // stack into a vertical spike on a 30-day axis.
  const W = 600, H = 64, P = 4;
  const max = Math.max(...points.map((p) => p.ms)) * 1.1;
  const x = (i) => P + (i / (points.length - 1)) * (W - 2 * P);
  const y = (ms) => H - P - (ms / max) * (H - 2 * P);
  const d = points.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p.ms).toFixed(1)}`).join(' ');
  const dots = points.map((p, i) =>
    `<circle cx="${x(i).toFixed(1)}" cy="${y(p.ms).toFixed(1)}" r="3"><title>${esc(
      p.t.toISOString().slice(0, 16).replace('T', ' '))} UTC: ${p.ms} ms</title></circle>`).join('');
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img"
    aria-label="Response time for the last ${points.length} checks">
    <path d="${d}" /><g>${dots}</g></svg>`;
}

const summary = JSON.parse(readFileSync(join(root, 'history', 'summary.json'), 'utf8'));
const services = summary.map((s) => {
  const h = readHistory(s.slug);
  const status = (h.status || s.status || 'up').toLowerCase();
  const start = h.startTime ? new Date(h.startTime) : null;
  const { bars, pct } = dayBars(start, s.dailyMinutesDown);
  const allRecent = responseSeries(s.slug, new Date(now.getTime() - CHART_DAYS * DAY_MS));
  const series = allRecent.slice(-CHART_POINTS);
  const recent = allRecent.filter((p) => p.t.getTime() > now.getTime() - 7 * DAY_MS);
  const avg = recent.length ? Math.round(recent.reduce((a, p) => a + p.ms, 0) / recent.length)
    : Number(s.timeWeek || s.time) || null;
  return { name: s.name, status, bars, pct, series, avg };
});

const worst = services.some((s) => s.status === 'down') ? 'down'
  : services.some((s) => s.status === 'degraded') ? 'degraded' : 'up';
// Same artwork as the scanlikely.com icon set (images/icons check, warning,
// alert), taken from the app's vector copy in src/components/icons/glyphs.ts:
// navy outline plus one accent detail, the accent in the status color.
const icon = (ink, accent) => `<svg viewBox="0 0 24 24" fill="none" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.3">${ink}${accent}</svg>`;
const dot = (x, y) => `<path class="ac" d="M${x} ${y}h.01" stroke-width="2.08"/>`;
const BANNER_ICON = {
  up: icon('<circle class="ink" cx="12" cy="12" r="9"/>', '<path class="ac" d="M8 12.5l2.8 2.8 5.7-5.8"/>'),
  degraded: icon('<path class="ink" d="M12 3.5L21.5 20h-19Z"/>', `<path class="ac" d="M12 9.5V14"/>${dot(12, 17)}`),
  down: icon('<circle class="ink" cx="12" cy="12" r="9"/>', `<path class="ac" d="M12 7.5V13"/>${dot(12, 16.3)}`),
};

const BANNER = {
  up: 'All systems operational',
  degraded: 'Some services are slower than usual',
  down: 'Some services are having problems',
};

const serviceCards = services.map((s) => `
      <article class="service">
        <div class="service-head">
          <h3>${esc(s.name)}</h3>
          <span class="pill pill-${esc(s.status)}">${esc(STATUS_TEXT[s.status] || 'Unknown')}</span>
        </div>
        <div class="bars" role="img" aria-label="${esc(s.name)}: daily uptime for the last ${DAYS} days">
          ${s.bars.map((b) => `<span class="bar bar-${b.state}" title="${esc(b.label)}"></span>`).join('')}
        </div>
        <div class="bars-legend">
          <span>${DAYS} days ago</span>
          <span>${s.pct == null ? 'No data yet' : `${s.pct.toFixed(2)}% uptime`}</span>
          <span>Today</span>
        </div>
        <div class="rt">
          <div class="rt-head">
            <span>Response time, last ${s.series.length} check${s.series.length === 1 ? '' : 's'}</span>
            <strong>${s.avg == null ? 'n/a' : `${s.avg.toLocaleString('en-US')} ms average this week`}</strong>
          </div>
          ${sparkline(s.series)}
        </div>
      </article>`).join('');

const site = 'https://scanlikely.com';
const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>ScanLikely Status</title>
  <meta name="description" content="Live status of the ScanLikely website, app link checker, and admin dashboard.">
  <link rel="icon" href="/favicon.ico">
  <link rel="stylesheet" href="/styles.css?v=${esc(dayKey(now))}">
</head>
<body>
  <nav class="navbar">
    <div class="container nav-inner">
      <a href="/" class="nav-brand">
        <img src="/logo-96.webp" alt="" width="40" height="40">
        <span class="brand-text">ScanLikely</span>
        <span class="brand-sub">Status</span>
      </a>
      <div class="nav-menu">
        <a href="${site}/" class="nav-link">ScanLikely.com</a>
        <a href="${site}/about-us#contact" class="nav-link cta-link">Contact support</a>
      </div>
    </div>
  </nav>

  <main class="container">
    <header class="intro">
      <h1>ScanLikely service status</h1>
      <p>Our services are checked automatically every 5 minutes. The link checker status also covers the ScanLikely app, which uses it for every scan. If something is not working for you, <a href="${site}/about-us#contact">contact us</a>.</p>
    </header>

    <section class="banner banner-${worst}" aria-live="polite">
      <span class="banner-icon" aria-hidden="true">${BANNER_ICON[worst]}</span>
      <div>
        <h2>${BANNER[worst]}</h2>
        <p>Last updated <time datetime="${now.toISOString()}">${esc(now.toISOString().slice(0, 16).replace('T', ' '))} UTC</time></p>
      </div>
    </section>

    <section class="services" aria-label="Services">${serviceCards}
    </section>

    <p class="legend" aria-hidden="true">
      <span><i class="bar bar-up"></i>No downtime</span>
      <span><i class="bar bar-partial"></i>Under an hour down</span>
      <span><i class="bar bar-down"></i>An hour or more down</span>
      <span><i class="bar bar-none"></i>No data</span>
    </p>
  </main>

  <footer class="footer">
    <div class="container">
      <div class="footer-content">
        <div class="footer-section">
          <p class="footer-heading">Legal</p>
          <ul>
            <li><a href="${site}/privacy-policy">Privacy Policy</a></li>
            <li><a href="${site}/terms">Terms of Service</a></li>
          </ul>
        </div>
        <div class="footer-section">
          <p class="footer-heading">Company</p>
          <ul>
            <li><a href="${site}/about-us">About Us</a></li>
            <li><a href="${site}/enterprise">Enterprise</a></li>
          </ul>
        </div>
        <div class="footer-section">
          <p class="footer-heading">Download</p>
          <ul>
            <li><a href="https://apps.apple.com/us/app/scanlikely/id6746423984" rel="noopener noreferrer">iOS App Store</a></li>
            <li><a href="https://play.google.com/store/apps/details?id=com.plainave.scanlikely" rel="noopener noreferrer">Google Play</a></li>
          </ul>
        </div>
      </div>
      <div class="footer-bottom">
        <p>&copy; ${now.getUTCFullYear()} ScanLikely. All rights reserved.</p>
      </div>
    </div>
  </footer>
  <script>
    // Show the update time in the visitor's own time zone.
    document.querySelectorAll('time[datetime]').forEach(function (el) {
      var d = new Date(el.getAttribute('datetime'));
      if (!isNaN(d)) el.textContent = d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
    });
  </script>
</body>
</html>
`;

mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'index.html'), html);
copyFileSync(join(root, 'status-page', 'styles.css'), join(out, 'styles.css'));
for (const f of ['logo-96.webp', 'favicon.ico']) copyFileSync(join(root, 'assets', f), join(out, f));
// Visitors type status.scanlikely.com; Pages serves 404.html for unknown paths.
writeFileSync(join(out, '404.html'), html);
console.log(`Built ${services.length} services, overall ${worst}, into ${out}`);
