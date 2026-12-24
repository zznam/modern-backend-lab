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
})();
