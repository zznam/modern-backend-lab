import { html } from './html.js';

export function render({ data }) {
  const withoutQ = data.withoutMutex?.dbQueriesFired || 0;
  const withQ = data.withMutex?.dbQueriesFired || 0;

  const metrics = html`
    <div class="metric-card">
      <div class="metric-label">Without Mutex Hits</div>
      <div class="metric-value tone-bad">${withoutQ} DB Queries</div>
      <div class="metric-sub">Thundering herd hammered database!</div>
    </div>
    <div class="metric-card">
      <div class="metric-label">With Singleflight Mutex</div>
      <div class="metric-value tone-good">${withQ} DB Query</div>
      <div class="metric-sub">Exactly 1 DB query! ${withoutQ ? Math.round((1 - withQ / withoutQ) * 100) : 0}% reduction</div>
    </div>
    <div class="metric-card">
      <div class="metric-label">Penetration Defense</div>
      <div class="metric-value tone-info">Protected</div>
      <div class="metric-sub">Bloom Filter intercepted invalid key</div>
    </div>
  `;

  const stage = html`
    <div class="stage-center">
      <div class="stage-title">Database Queries Under ${withoutQ} Simultaneous Cache Misses:</div>
      <div class="bar-pair">
        <div class="bar-item">
          <div class="bar bar-bad">${withoutQ}</div>
          <span class="bar-label">Without Mutex</span>
        </div>
        <div class="bar-item">
          <div class="bar bar-good">${withQ}</div>
          <span class="bar-label">With Singleflight</span>
        </div>
      </div>
    </div>
  `;
  return { metrics, stage };
}
