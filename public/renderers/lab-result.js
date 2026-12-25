import { html } from './html.js';

/** The standard result: a summary, metrics, a trace of steps and the boundary of the model. */
export function render({ data }) {
  const metrics = html`${data.metrics.map(metric => html`<div class="metric-card"><div class="metric-label">${metric.label}</div><div class="metric-value">${metric.value}</div><div class="metric-sub">${metric.hint}</div></div>`)}`;
  const steps = data.steps.map((step, index) => {
    const tone = ['ok', 'warning', 'blocked'].includes(step.state) ? step.state : 'ok';
    return html`<li class="flow-step trace-${tone}"><span class="step-num">${index + 1}</span><div class="step-content"><div class="step-phase">${step.state}</div><div class="step-title">${step.title}</div><p class="step-desc">${step.detail}</p></div></li>`;
  });
  const stage = html`<div class="advanced-result"><p class="result-summary">${data.summary}</p><ol class="sequence-flow trace-list">${steps}</ol><p class="model-note"><strong>Model boundary:</strong> ${data.model}</p></div>`;
  return { metrics, stage };
}
