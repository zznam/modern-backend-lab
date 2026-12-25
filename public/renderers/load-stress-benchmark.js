import { html } from './html.js';

export function render({ data }) {
  const metrics = html`
    <div class="metric-card">
      <div class="metric-label">Throughput (RPS)</div>
      <div class="metric-value tone-good">${data.rps} req/sec</div>
      <div class="metric-sub">Total Requests: ${data.totalRequests}</div>
    </div>
    <div class="metric-card">
      <div class="metric-label">p95 Latency</div>
      <div class="metric-value">${data.latencyMs?.p95} ms</div>
      <div class="metric-sub">95% of requests faster than this</div>
    </div>
    <div class="metric-card">
      <div class="metric-label">p99 Latency</div>
      <div class="metric-value tone-warn">${data.latencyMs?.p99} ms</div>
      <div class="metric-sub">Tail latency metric for SLOs</div>
    </div>
  `;

  const stage = html`
    <div class="grid-responsive-5">
      <div class="flow-step flow-stack"><span class="metric-label">Min</span><strong>${data.latencyMs?.min} ms</strong></div>
      <div class="flow-step flow-stack"><span class="metric-label">Average</span><strong>${data.latencyMs?.avg} ms</strong></div>
      <div class="flow-step flow-stack"><span class="metric-label">p95</span><strong>${data.latencyMs?.p95} ms</strong></div>
      <div class="flow-step flow-stack"><span class="metric-label">p99</span><strong>${data.latencyMs?.p99} ms</strong></div>
      <div class="flow-step flow-stack"><span class="metric-label">Max</span><strong>${data.latencyMs?.max} ms</strong></div>
    </div>
  `;
  return { metrics, stage };
}
