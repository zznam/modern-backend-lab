import { html } from './html.js';

export function render({ data }) {
  const metrics = html`
    <div class="metric-card">
      <div class="metric-label">Modulo Reshuffled Keys</div>
      <div class="metric-value tone-bad">${data.moduloRelocationPercent}%</div>
      <div class="metric-sub">Disastrous cache invalidation</div>
    </div>
    <div class="metric-card">
      <div class="metric-label">Consistent Hash Relocated</div>
      <div class="metric-value tone-good">${data.consistentHashingRelocationPercent}%</div>
      <div class="metric-sub">Minimal key migration (~1/N)</div>
    </div>
  `;

  const stage = html`
    <div class="stage-center stage-padded">
      <div class="stage-note">
        ${data.explanation}
      </div>
      <div class="stage-fact">
        Hash Ring Space: [0, 2^32 - 1] • Virtual Nodes per Node: 60
      </div>
    </div>
  `;
  return { metrics, stage };
}
