/* Small integration boundary: successful runs enter the studio; scenarios never auto-run. */
(() => {
  let storage; try { storage = localStorage; } catch { /* Keep learning without storage. */ }
  const store = new StudyStore({ topics: EXPERIMENTS_CONFIG, quizzes: QUEST_QUIZZES, storage });
  const feedback = document.createElement('p'); feedback.id = 'studio-capture-feedback'; feedback.className = 'path-description'; feedback.setAttribute('role','status');
  document.getElementById('controls-container').after(feedback);
  window.addEventListener('backend-lab:success', event => {
    const { topic, params, response } = event.detail;
    try { store.capture(topic, params, response); } catch (error) { feedback.textContent = `Experiment succeeded, but history was not saved: ${error.message}`; return; }
    feedback.textContent = store.storageError || (store.state.settings.capture ? 'Saved to Study studio → Experiment history.' : 'Studio history capture is disabled.');
  });
  try {
    const raw = storage?.getItem('backend-lab-pending-scenario');
    if (!raw || location.hash.includes('?')) return;
    storage.removeItem('backend-lab-pending-scenario');
    if (raw.length > 10000) throw new Error('Scenario is too large.');
    const pending = JSON.parse(raw);
    if (!store.known(pending.topic) || !pending.params || typeof pending.params !== 'object' || Array.isArray(pending.params)) throw new Error('Scenario format is invalid.');
    selectExperiment(pending.topic);
    const entries = Object.entries(pending.params);
    if (entries.some(([, value]) => !Number.isFinite(value))) throw new Error('Invalid numeric parameter.');
    applySettings(entries);
    resetRunDisplay('Saved settings loaded. Review your prediction, then run the experiment.');
    updateScenarioSelection();
    feedback.textContent = 'Studio scenario loaded. Review the parameters and select Run when ready.';
  } catch(error) {
    // Discard the entire invalid preset, including any values applied before validation failed.
    selectExperiment(currentExpKey,false);
    feedback.textContent = `Scenario could not be loaded: ${error.message} Defaults restored.`;
  }
})();
