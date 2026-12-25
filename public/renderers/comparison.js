import { html } from './html.js';

/** The table that compares this run with the previous run of the same lab. */
export function renderComparison(previous, current) {
  const row = (label, before, after) => html`<tr class="${previous && before !== after ? 'comparison-changed' : ''}"><th scope="row">${label}</th><td>${before ?? '—'}</td><td>${after}</td></tr>`;
  const settings = current.settings.map(setting => row(setting.label, previous?.settings.find(item => item.key === setting.key)?.value, setting.value));
  const metrics = current.metrics.map(metric => row(metric.label, previous?.metrics.find(item => item.label === metric.label)?.value, metric.value));
  return html`<h4>${previous ? 'Compare your runs' : 'Your first run'}</h4><p class="comparison-note">Successful runs of this topic only. Kept in this tab; cleared on reload.</p><table><caption>${previous ? 'Changed values are highlighted. Compare the parameters and outcomes.' : 'Run another scenario to compare its parameters and outcomes here.'}</caption><thead><tr><th scope="col">Parameter / metric</th><th scope="col">Previous</th><th scope="col">Current</th></tr></thead><tbody>${settings}</tbody><tbody>${metrics}</tbody></table>`;
}
