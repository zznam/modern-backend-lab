import { html } from './html.js';

const card = (label, value, note, className = '') => html`
  <div class="metric-card">
    <div class="metric-label">${label}</div>
    <div class="metric-value ${className}">${value}</div>
    <div class="metric-sub">${note}</div>
  </div>
`;
const words = name => name.replace(/([A-Z])/g, ' $1').trim();

function cardFor(name, value) {
  if (typeof value === 'number') return card(words(name), value, 'Metric value');
  if (typeof value === 'string' && value.length > 0 && value.length < 30) return card(words(name), value, 'Property', 'metric-text');
  if (Array.isArray(value)) return card(words(name), `${value.length} items`, 'Array count');
}
function summaryOf(data) {
  const text = [data.summary, data.explanation, data.verdict].find(value => typeof value === 'string');
  if (text !== undefined) return text;
  if (!data.analysis || typeof data.analysis !== 'object') return '';
  return Object.entries(data.analysis).map(([name, value], index) => html`${index ? html`<br>` : ''}<strong>${name}:</strong> ${String(value)}`);
}
function preview(value) {
  if (typeof value !== 'object' || value === null) return String(value);
  return Array.isArray(value) ? `[Array: ${value.length} items]` : `{Object: ${Object.keys(value).join(', ')}}`;
}

/** Shows any object: its first few simple properties as cards, then an outline of the rest. */
export function render({ data, durationMs }) {
  const entries = Object.entries(data ?? {});
  const cards = entries.map(([name, value]) => cardFor(name, value)).filter(Boolean).slice(0, 3);
  const metrics = html`${card('Execution Time', `${durationMs} ms`, 'Completed successfully')}${cards.length ? cards : card('Status', '200 OK', 'Payload rendered below', 'tone-good')}`;
  const summary = summaryOf(data ?? {});
  const stage = html`
    <div class="default-stage-box">
      <div class="stage-summary-header">
        <h4>Experiment Execution Overview</h4>
        <span class="badge badge-done">Success (${durationMs}ms)</span>
      </div>
      ${summary.length ? html`<div class="stage-summary-text">${summary}</div>` : ''}
      <div class="stage-payload-preview">
        <p class="journey-fine stage-payload-note">Structured data returned from backend runtime. Full raw JSON is available in the <em>JSON Result Payload</em> tab.</p>
        <div class="data-preview-grid">
          ${entries.map(([name, value]) => html`
            <div class="data-preview-item">
              <span class="data-key">${name}</span>
              <span class="data-val">${preview(value)}</span>
            </div>
          `)}
        </div>
      </div>
    </div>
  `;
  return { metrics, stage };
}
