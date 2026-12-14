import {
  TIER_POLICIES,
  computeQuotaUtilization,
  filterAndGroupCalendarEntries,
  type CalendarScheduleEntry,
  type ChannelConnectionCard,
  type CsvBatchProgressState,
  type DashboardRoute,
  type DashboardViewState,
  type SubscriptionPlanView,
  type SubscriptionTier
} from './models.js';

export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "connect-src 'self'",
  "img-src 'self' data:",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'none'",
  "form-action 'self'"
].join('; ');

export function escapeHtml(input: string): string {
  return String(input)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sanitizeHref(raw: string | undefined, allowSgnl = false): string {
  if (!raw) return '#';
  const trimmed = raw.trim();
  if (trimmed.startsWith('/')) return escapeHtml(trimmed);
  if (trimmed.startsWith('https://') || trimmed.startsWith('http://')) {
    return escapeHtml(trimmed);
  }
  if (allowSgnl && trimmed.startsWith('sgnl://')) {
    return escapeHtml(trimmed);
  }
  return '#';
}

function statusBadgeClass(status: string): string {
  switch (status.toUpperCase()) {
    case 'ACTIVE':
    case 'SENT_VIA_PERSONAL':
    case 'SENT_VIA_BOT':
    case 'COMPLETED':
      return 'badge badge-ok';
    case 'PENDING_PAIRING':
    case 'PENDING':
    case 'NOTIFIED':
    case 'FAST_TRACK':
    case 'AWAITING_CONFIRMATION':
    case 'STREAMING':
    case 'UPLOADING':
      return 'badge badge-warn';
    case 'BANNED':
    case 'FAILED':
      return 'badge badge-danger';
    default:
      return 'badge badge-muted';
  }
}

function renderChannelMatrixSection(
  channels: readonly ChannelConnectionCard[],
  signalPairingUri?: string
): string {
  const signalCard = channels.find((c) => c.channelId === 'signal');
  const effectivePairingUri =
    signalPairingUri ??
    signalCard?.pairingUri ??
    'sgnl://linkdevice?uuid=chronosend-secondary-device&pub_key=pending';

  const cardsHtml = channels
    .map(
      (channel) => `
      <article class="card channel-card" data-channel-id="${escapeHtml(channel.channelId)}">
        <div class="card-header">
          <h3>${escapeHtml(channel.displayName)}</h3>
          <span class="${statusBadgeClass(channel.status)}">${escapeHtml(channel.status)}</span>
        </div>
        <dl class="meta-list">
          <div><dt>Channel</dt><dd><code>${escapeHtml(channel.channelId)}</code></dd></div>
          <div><dt>Account</dt><dd>${escapeHtml(channel.accountIdentifier)}</dd></div>
          <div><dt>Last Health</dt><dd>${escapeHtml(channel.lastHealthAt)}</dd></div>
        </dl>
        ${
          channel.requiresQrPairing
            ? `<div class="card-actions">
                 <button type="button" class="btn btn-primary" data-open-signal-modal="true">Pair Signal Secondary Device</button>
               </div>`
            : ''
        }
      </article>`
    )
    .join('\n');

  return `
  <section id="channels" class="module-section" data-module="channels" aria-labelledby="heading-channels">
    <div class="section-header">
      <h2 id="heading-channels">Multi-Channel Connection Matrix</h2>
      <p class="section-subtitle">Manage connected WhatsApp, Viber, Discord, Signal, LINE, and iMessage transports.</p>
    </div>
    <div class="grid-3">
      ${cardsHtml}
    </div>
    <div id="signal-qr-modal" class="qr-modal" role="dialog" aria-modal="false" aria-labelledby="heading-signal-qr" data-signal-qr-modal="true">
      <div class="qr-modal-content">
        <h3 id="heading-signal-qr">Signal Secondary-Device QR Pairing</h3>
        <p>Scan this provisioning link with Signal Mobile (Settings &rarr; Linked Devices) to transition status from <code>PENDING_PAIRING</code> to <code>ACTIVE</code>.</p>
        <div class="qr-placeholder" aria-label="Signal device pairing QR code placeholder">
          <span>QR Provisioning Card</span>
          <code class="pairing-uri">${escapeHtml(effectivePairingUri)}</code>
        </div>
        <p class="hint">
          <a href="${sanitizeHref(effectivePairingUri, true)}">Open pairing URI on linked device</a>
        </p>
      </div>
    </div>
  </section>`;
}

function renderCalendarSection(
  entries: readonly CalendarScheduleEntry[],
  state: DashboardViewState
): string {
  const filters = state.calendarFilters ?? {};
  const effectiveTz = filters.timeZone ?? state.timeZone ?? 'UTC';
  const groups = filterAndGroupCalendarEntries(entries, {
    ...filters,
    timeZone: effectiveTz
  });

  const channelOptions = ['all', 'whatsapp-cloud-api', 'viber', 'discord', 'signal', 'line', 'imessage']
    .map(
      (ch) =>
        `<option value="${escapeHtml(ch)}"${(filters.channelId ?? 'all') === ch ? ' selected' : ''}>${escapeHtml(ch === 'all' ? 'All channels' : ch)}</option>`
    )
    .join('');

  const statusOptions = [
    'ALL',
    'PENDING',
    'NOTIFIED',
    'FAST_TRACK',
    'AWAITING_CONFIRMATION',
    'DISPATCHING',
    'SENT_VIA_PERSONAL',
    'SENT_VIA_BOT',
    'FAILED',
    'CANCELLED',
    'EXPIRED'
  ]
    .map(
      (st) =>
        `<option value="${escapeHtml(st)}"${(filters.status ?? 'ALL') === st ? ' selected' : ''}>${escapeHtml(st)}</option>`
    )
    .join('');

  const groupsHtml =
    groups.length === 0
      ? `<div class="empty-state">No scheduled messages match the active filters.</div>`
      : groups
          .map(
            (group) => `
          <div class="calendar-day-group" data-date-key="${escapeHtml(group.dateKey)}">
            <h3 class="day-heading">${escapeHtml(group.dateLabel)} <span class="tz-pill">${escapeHtml(group.timeZone)}</span></h3>
            <ul class="schedule-list">
              ${group.entries
                .map(
                  (entry) => `
                <li class="schedule-item" data-schedule-id="${escapeHtml(entry.id)}">
                  <div class="schedule-main">
                    <strong>${escapeHtml(entry.recipientLabel)}</strong>
                    <span class="meta-chip">${escapeHtml(entry.channelId)}</span>
                    ${
                      entry.recurrenceRule
                        ? `<span class="meta-chip chip-recur" data-recurrence-badge="true">Recurring: ${escapeHtml(entry.recurrenceRule)}</span>`
                        : ''
                    }
                    ${
                      entry.autoFallback
                        ? `<span class="meta-chip">Auto-Fallback</span>`
                        : ''
                    }
                  </div>
                  <div class="schedule-meta">
                    <time datetime="${escapeHtml(entry.scheduledAtUtc)}">${escapeHtml(entry.localFormattedTime)}</time>
                    <span class="${statusBadgeClass(String(entry.status))}">${escapeHtml(String(entry.status))}</span>
                  </div>
                </li>`
                )
                .join('\n')}
            </ul>
          </div>`
          )
          .join('\n');

  return `
  <section id="calendar" class="module-section" data-module="calendar" aria-labelledby="heading-calendar">
    <div class="section-header">
      <h2 id="heading-calendar">Visual Calendar &amp; Dispatch Queue Inspector</h2>
      <p class="section-subtitle">Timezone-aware queue rendered in IANA zone <code>${escapeHtml(effectiveTz)}</code>.</p>
    </div>
    <form class="filter-bar" method="get" action="/calendar" aria-label="Filter calendar schedules">
      <label>Channel
        <select name="channelId">${channelOptions}</select>
      </label>
      <label>Status
        <select name="status">${statusOptions}</select>
      </label>
      <label>Search
        <input type="search" name="q" value="${escapeHtml(filters.searchQuery ?? '')}" placeholder="Recipient or ID" />
      </label>
      <label>IANA Timezone
        <input type="text" name="tz" value="${escapeHtml(effectiveTz)}" placeholder="America/New_York" />
      </label>
      <button type="submit" class="btn btn-primary">Apply Filters</button>
    </form>
    <div class="calendar-groups">
      ${groupsHtml}
    </div>
  </section>`;
}

function renderBulkCsvSection(
  csvBatch: CsvBatchProgressState,
  state: DashboardViewState
): string {
  const preview = state.csvPreview;
  const formulaWarningHtml =
    preview && preview.hasFormulaWarning
      ? `<div class="alert alert-warn" role="alert" data-formula-warning="true">
           <strong>CSV Formula Injection Protection Active:</strong>
           Neutralized ${escapeHtml(String(preview.sanitizedFormulaCount))} potentially unsafe formula cell(s).
         </div>`
      : '';

  const previewSummaryHtml = preview
    ? `<p class="hint">Preview: ${escapeHtml(String(preview.totalRows))} total rows, ${escapeHtml(String(preview.validRows))} valid, ${escapeHtml(String(preview.rejectedRows))} rejected, ${escapeHtml(String(preview.sanitizedFormulaCount))} sanitized.</p>`
    : '';

  const progressPct =
    csvBatch.totalRows > 0
      ? Math.min(
          100,
          Math.round(
            ((csvBatch.acceptedRows + csvBatch.rejectedRows) / csvBatch.totalRows) * 100
          )
        )
      : 0;

  return `
  <section id="bulk-csv" class="module-section" data-module="bulk-csv" aria-labelledby="heading-bulk-csv">
    <div class="section-header">
      <h2 id="heading-bulk-csv">Bulk CSV Upload Studio</h2>
      <p class="section-subtitle">Streaming validation (max 2 MB / 1,000 rows), formula neutralization, and live SSE batch status.</p>
    </div>
    ${formulaWarningHtml}
    <div class="card csv-card">
      <div class="dropzone" tabindex="0" aria-label="CSV file upload dropzone">
        <p><strong>Drop CSV here</strong> or select a file (<code>recipient,channel_id,scheduled_at,message</code>)</p>
        <input id="csv-file-input" type="file" accept=".csv,text/csv" aria-label="Choose CSV file" />
        ${previewSummaryHtml}
      </div>
      <div class="batch-status" data-batch-id="${escapeHtml(csvBatch.batchId)}" data-sse-endpoint="/api/v1/events/stream">
        <div class="batch-header">
          <span>Batch <code>${escapeHtml(csvBatch.batchId)}</code></span>
          <span class="${statusBadgeClass(csvBatch.status)}" id="csv-batch-status">${escapeHtml(csvBatch.status)}</span>
        </div>
        <div class="progress-track" role="progressbar" aria-valuenow="${progressPct}" aria-valuemin="0" aria-valuemax="100">
          <div class="progress-fill" id="csv-progress-fill" style="width: ${progressPct}%"></div>
        </div>
        <dl class="stats-row">
          <div><dt>Total</dt><dd id="csv-total-rows">${escapeHtml(String(csvBatch.totalRows))}</dd></div>
          <div><dt>Accepted</dt><dd id="csv-accepted-rows">${escapeHtml(String(csvBatch.acceptedRows))}</dd></div>
          <div><dt>Rejected</dt><dd id="csv-rejected-rows">${escapeHtml(String(csvBatch.rejectedRows))}</dd></div>
          <div><dt>Sanitized Formulas</dt><dd id="csv-sanitized-count">${escapeHtml(String(csvBatch.sanitizedFormulaCount))}</dd></div>
        </dl>
      </div>
    </div>
  </section>`;
}

function renderBillingSection(subscription: SubscriptionPlanView): string {
  const pct24h = computeQuotaUtilization(subscription.used24h, subscription.limit24h);
  const pctMonthly = computeQuotaUtilization(
    subscription.usedMonthly,
    subscription.limitMonthly
  );
  const portalHref = sanitizeHref(subscription.stripeCustomerPortalUrl ?? '/billing');
  const tiers: SubscriptionTier[] = ['FREE', 'PRO', 'BUSINESS'];

  const tierCardsHtml = tiers
    .map((tier) => {
      const policy = TIER_POLICIES[tier];
      const isCurrent = subscription.tier === tier;
      return `
      <article class="card tier-card${isCurrent ? ' tier-current' : ''}" data-tier="${escapeHtml(tier)}">
        <div class="card-header">
          <h3>${escapeHtml(policy.tier)}</h3>
          ${isCurrent ? '<span class="badge badge-ok">Current Plan</span>' : ''}
        </div>
        <p class="price">$${escapeHtml(String(policy.priceMonthlyUsd))}<span>/mo</span></p>
        <ul class="tier-limits">
          <li>${escapeHtml(String(policy.limit24h))} schedules / 24h</li>
          <li>${escapeHtml(String(policy.limitMonthly))} schedules / month</li>
        </ul>
        <a class="btn ${isCurrent ? 'btn-secondary' : 'btn-primary'}" href="${portalHref}">
          ${isCurrent ? 'Manage in Stripe Portal' : `Upgrade to ${escapeHtml(policy.label)}`}
        </a>
      </article>`;
    })
    .join('\n');

  return `
  <section id="billing" class="module-section" data-module="billing" aria-labelledby="heading-billing">
    <div class="section-header">
      <h2 id="heading-billing">SaaS Subscription &amp; Tier Quota Dashboard</h2>
      <p class="section-subtitle">Active tier: <strong>${escapeHtml(subscription.tier)}</strong>. Manage plan upgrades and invoices via Stripe.</p>
    </div>
    <div class="grid-2 quota-meters">
      <div class="card">
        <div class="card-header">
          <h3>24-Hour Dispatch Quota</h3>
          <span>${escapeHtml(String(subscription.used24h))} / ${escapeHtml(String(subscription.limit24h))} (${pct24h}%)</span>
        </div>
        <div class="progress-track" role="progressbar" aria-valuenow="${pct24h}" aria-valuemin="0" aria-valuemax="100">
          <div class="progress-fill" style="width: ${pct24h}%"></div>
        </div>
      </div>
      <div class="card">
        <div class="card-header">
          <h3>Monthly Dispatch Quota</h3>
          <span>${escapeHtml(String(subscription.usedMonthly))} / ${escapeHtml(String(subscription.limitMonthly))} (${pctMonthly}%)</span>
        </div>
        <div class="progress-track" role="progressbar" aria-valuenow="${pctMonthly}" aria-valuemin="0" aria-valuemax="100">
          <div class="progress-fill" style="width: ${pctMonthly}%"></div>
        </div>
      </div>
    </div>
    <div class="grid-3 tier-grid">
      ${tierCardsHtml}
    </div>
  </section>`;
}

function renderNavLink(
  href: string,
  label: string,
  route: DashboardRoute,
  activeRoute: DashboardRoute
): string {
  const activeAttr = route === activeRoute ? ' class="nav-link active" aria-current="page"' : ' class="nav-link"';
  return `<a href="${escapeHtml(href)}"${activeAttr}>${escapeHtml(label)}</a>`;
}

export function renderDashboardAppHtml(state: DashboardViewState): string {
  const activeRoute = state.activeRoute ?? 'overview';

  const inlineClientScript = `
    (function () {
      if (typeof window === 'undefined' || typeof EventSource === 'undefined') return;
      try {
        var source = new EventSource('/api/v1/events/stream');
        source.addEventListener('csv_progress', function (ev) {
          var payload = JSON.parse(ev.data || '{}');
          var setText = function (id, val) {
            var el = document.getElementById(id);
            if (el && val !== undefined) el.textContent = String(val);
          };
          setText('csv-batch-status', payload.status);
          setText('csv-total-rows', payload.totalRows);
          setText('csv-accepted-rows', payload.acceptedRows);
          setText('csv-rejected-rows', payload.rejectedRows);
          setText('csv-sanitized-count', payload.sanitizedFormulaCount);
          var fill = document.getElementById('csv-progress-fill');
          if (fill && payload.totalRows > 0) {
            var pct = Math.min(100, Math.round(((payload.acceptedRows + payload.rejectedRows) / payload.totalRows) * 100));
            fill.style.width = pct + '%';
          }
        });
      } catch (_err) {
        // Ignore SSE connection errors in offline/SSR preview mode.
      }
    })();
  `;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Chronosend Universal Control Plane</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #0f172a;
      --surface: #1e293b;
      --surface-alt: #0b1220;
      --border: #334155;
      --text: #f8fafc;
      --muted: #94a3b8;
      --primary: #38bdf8;
      --ok: #22c55e;
      --warn: #f59e0b;
      --danger: #ef4444;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.5;
    }
    .skip-link { position: absolute; left: -9999px; }
    .skip-link:focus { left: 1rem; top: 1rem; background: var(--primary); color: #000; padding: 0.5rem 0.75rem; z-index: 100; }
    .topbar {
      display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
      gap: 1rem; padding: 1rem 1.5rem; border-bottom: 1px solid var(--border); background: var(--surface-alt);
    }
    .brand { font-weight: 700; font-size: 1.125rem; color: var(--text); text-decoration: none; }
    .nav { display: flex; flex-wrap: wrap; gap: 0.5rem; }
    .nav-link { color: var(--muted); text-decoration: none; padding: 0.4rem 0.75rem; border-radius: 0.5rem; font-size: 0.9rem; }
    .nav-link.active, .nav-link:hover { color: var(--text); background: var(--surface); }
    main { max-width: 1200px; margin: 0 auto; padding: 1.5rem; display: flex; flex-direction: column; gap: 2rem; }
    .module-section { background: var(--surface-alt); border: 1px solid var(--border); border-radius: 0.75rem; padding: 1.25rem; }
    .section-header h2 { margin: 0 0 0.25rem; font-size: 1.25rem; }
    .section-subtitle { margin: 0 0 1rem; color: var(--muted); font-size: 0.9rem; }
    .grid-3 { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 1rem; }
    .grid-2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 1rem; margin-bottom: 1rem; }
    .card { background: var(--surface); border: 1px solid var(--border); border-radius: 0.65rem; padding: 1rem; }
    .card-header { display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; margin-bottom: 0.5rem; }
    .card-header h3 { margin: 0; font-size: 1rem; }
    .badge { padding: 0.15rem 0.5rem; border-radius: 999px; font-size: 0.72rem; font-weight: 600; letter-spacing: 0.02em; }
    .badge-ok { background: rgba(34, 197, 94, 0.2); color: #86efac; }
    .badge-warn { background: rgba(245, 158, 11, 0.2); color: #fcd34d; }
    .badge-danger { background: rgba(239, 68, 68, 0.2); color: #fca5a5; }
    .badge-muted { background: rgba(148, 163, 184, 0.2); color: var(--muted); }
    .meta-list { margin: 0; display: grid; gap: 0.25rem; font-size: 0.85rem; }
    .meta-list div { display: flex; justify-content: space-between; gap: 0.5rem; }
    .meta-list dt { color: var(--muted); }
    .meta-list dd { margin: 0; }
    .qr-modal { margin-top: 1rem; background: var(--surface); border: 1px dashed var(--primary); border-radius: 0.65rem; padding: 1rem; }
    .qr-placeholder { display: flex; flex-direction: column; gap: 0.35rem; padding: 0.75rem; background: var(--surface-alt); border-radius: 0.5rem; font-size: 0.85rem; overflow-wrap: anywhere; }
    .filter-bar { display: flex; flex-wrap: wrap; gap: 0.75rem; align-items: end; margin-bottom: 1rem; }
    .filter-bar label { display: flex; flex-direction: column; gap: 0.25rem; font-size: 0.8rem; color: var(--muted); }
    .filter-bar select, .filter-bar input { padding: 0.45rem 0.6rem; border-radius: 0.4rem; border: 1px solid var(--border); background: var(--surface); color: var(--text); }
    .btn { display: inline-block; padding: 0.45rem 0.85rem; border-radius: 0.45rem; border: none; font-weight: 600; font-size: 0.85rem; text-decoration: none; cursor: pointer; }
    .btn-primary { background: var(--primary); color: #082f49; }
    .btn-secondary { background: var(--surface-alt); color: var(--text); border: 1px solid var(--border); }
    .schedule-list { list-style: none; margin: 0.5rem 0 1rem; padding: 0; display: grid; gap: 0.5rem; }
    .schedule-item { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 0.75rem; background: var(--surface); border: 1px solid var(--border); border-radius: 0.5rem; padding: 0.75rem; }
    .meta-chip { font-size: 0.75rem; padding: 0.1rem 0.45rem; border-radius: 0.35rem; background: var(--surface-alt); color: var(--muted); margin-left: 0.4rem; }
    .chip-recur { color: #7dd3fc; border: 1px solid rgba(56, 189, 248, 0.35); }
    .progress-track { width: 100%; height: 0.6rem; border-radius: 999px; background: var(--surface-alt); overflow: hidden; margin: 0.5rem 0; }
    .progress-fill { height: 100%; background: var(--primary); }
    .stats-row { display: grid; grid-template-columns: repeat(auto-fit, minmax(120px, 1fr)); gap: 0.5rem; margin: 0.5rem 0 0; }
    .stats-row dt { font-size: 0.75rem; color: var(--muted); }
    .stats-row dd { margin: 0; font-weight: 700; }
    .alert { padding: 0.75rem 1rem; border-radius: 0.5rem; margin-bottom: 1rem; font-size: 0.9rem; }
    .alert-warn { background: rgba(245, 158, 11, 0.15); border: 1px solid var(--warn); color: #fde68a; }
    .tier-current { border-color: var(--primary); }
    .price { font-size: 1.5rem; font-weight: 700; margin: 0.25rem 0 0.75rem; }
    .price span { font-size: 0.85rem; color: var(--muted); font-weight: 400; }
    .tier-limits { padding-left: 1.1rem; margin: 0 0 1rem; color: var(--muted); font-size: 0.9rem; }
    .hint, .empty-state { color: var(--muted); font-size: 0.85rem; }
    .dropzone { border: 1px dashed var(--border); border-radius: 0.5rem; padding: 1rem; margin-bottom: 1rem; text-align: center; }
    .tz-pill { font-size: 0.75rem; color: var(--muted); font-weight: 400; }
  </style>
</head>
<body>
  <a class="skip-link" href="#main-content">Skip to main content</a>
  <header class="topbar">
    <a class="brand" href="/">Chronosend Control Plane</a>
    <nav class="nav" aria-label="Primary">
      ${renderNavLink('/', 'Overview', 'overview', activeRoute)}
      ${renderNavLink('/channels', 'Channels', 'channels', activeRoute)}
      ${renderNavLink('/calendar', 'Calendar', 'calendar', activeRoute)}
      ${renderNavLink('/bulk-csv', 'Bulk CSV', 'bulk-csv', activeRoute)}
      ${renderNavLink('/billing', 'Billing', 'billing', activeRoute)}
    </nav>
  </header>
  <main id="main-content">
    ${renderChannelMatrixSection(state.channels, state.signalPairingUri)}
    ${renderCalendarSection(state.calendarEntries, state)}
    ${renderBulkCsvSection(state.csvBatch, state)}
    ${renderBillingSection(state.subscription)}
  </main>
  <script>${inlineClientScript}</script>
</body>
</html>`;
}
