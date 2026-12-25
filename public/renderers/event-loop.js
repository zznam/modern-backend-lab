import { html } from './html.js';

export function render({ data, durationMs }) {
  const trace = data.trace ?? [];
  const metrics = html`
    <div class="metric-card">
      <div class="metric-label">Execution Time</div>
      <div class="metric-value">${durationMs} ms</div>
      <div class="metric-sub">✓ Observed Phase Order</div>
    </div>
    <div class="metric-card">
      <div class="metric-label">Trace Steps</div>
      <div class="metric-value">${trace.length}</div>
      <div class="metric-sub">Call Stack -&gt; Microtasks -&gt; Timers</div>
    </div>
  `;
  const stage = html`<div class="sequence-flow">${trace.map(step => html`
    <div class="flow-step">
      <div class="step-num">${step.step}</div>
      <div class="step-content">
        <div class="step-phase">${step.phase} [${step.type}]</div>
        <div class="step-title">${step.label}</div>
        <div class="step-desc">${step.explanation}</div>
      </div>
    </div>
  `)}</div>`;
  return { metrics, stage };
}
