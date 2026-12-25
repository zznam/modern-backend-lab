import { html } from './html.js';

export function render({ data }) {
  const lost = data.noLock?.dataLostAmount || 0;
  const metrics = html`
    <div class="metric-card">
      <div class="metric-label">No-Lock Data Lost</div>
      <div class="metric-value tone-bad">$${lost}</div>
      <div class="metric-sub">Lost Update Race Condition!</div>
    </div>
    <div class="metric-card">
      <div class="metric-label">Pessimistic Final Balance</div>
      <div class="metric-value tone-good">$${data.pessimisticLock?.actualFinalBalance}</div>
      <div class="metric-sub">0 Lost Updates (Row Locked)</div>
    </div>
    <div class="metric-card">
      <div class="metric-label">Optimistic Final Balance</div>
      <div class="metric-value tone-good">$${data.optimisticLock?.actualFinalBalance}</div>
      <div class="metric-sub">${data.optimisticLock?.conflictedRetries} CAS Retries Handled</div>
    </div>
  `;

  const stage = html`
    <div class="grid-responsive-3">
      <div class="flow-step flow-card">
        <span class="badge badge-bad">No Lock</span>
        <p class="flow-verdict">${data.noLock?.verdict}</p>
        <div class="flow-fact flow-fact-bad">Data Lost: $${lost}</div>
      </div>
      <div class="flow-step flow-card">
        <span class="badge badge-good">Pessimistic Lock</span>
        <p class="flow-verdict">${data.pessimisticLock?.verdict}</p>
        <div class="flow-fact flow-fact-good">100% Integrity (${data.pessimisticLock?.durationMs}ms)</div>
      </div>
      <div class="flow-step flow-card">
        <span class="badge badge-info">Optimistic Lock</span>
        <p class="flow-verdict">${data.optimisticLock?.verdict}</p>
        <div class="flow-fact flow-fact-info">100% Integrity (${data.optimisticLock?.durationMs}ms)</div>
      </div>
    </div>
  `;
  return { metrics, stage };
}
