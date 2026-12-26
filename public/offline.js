/**
 * Registers the service worker, and offers a new version when one is ready.
 *
 * Only a built copy is registered: from source, a saved copy would hide the changes being made.
 * A page never reloads by itself. A page with unsaved work cancels `backend-lab:before-update`.
 */
(() => {
  if (!('serviceWorker' in navigator) || !(document.currentScript instanceof HTMLScriptElement) || !/\.[0-9a-f]{10}\.js$/.test(document.currentScript.src)) return;
  const button = (text, action) => {
    const node = document.createElement('button');
    node.type = 'button';
    node.textContent = text;
    node.addEventListener('click', action);
    return node;
  };

  function offer(waiting) {
    if (document.getElementById('update-notice')) return;
    const notice = document.createElement('div');
    notice.id = 'update-notice';
    const text = document.createElement('p');
    text.setAttribute('role', 'status');
    const reload = () => {
      navigator.serviceWorker.addEventListener('controllerchange', () => location.reload(), { once: true });
      waiting.postMessage('use-new-version');
    };
    const actions = document.createElement('div');
    actions.append(button('Reload', () => {
      if (window.dispatchEvent(new Event('backend-lab:before-update', { cancelable: true }))) return reload();
      text.textContent = 'This page has work that is not saved. Save it first, or reload and lose it.';
      const confirm = button('Reload and lose it', reload);
      actions.firstChild.replaceWith(confirm);
      confirm.focus();
    }), button('Later', () => notice.remove()));
    notice.append(text, actions);
    document.body.append(notice);
    // Set after the element is on the page, so screen readers announce it.
    text.textContent = 'A new version of Backend Lab is ready.';
  }

  window.addEventListener('load', async () => {
    let registration;
    try { registration = await navigator.serviceWorker.register('/sw.js'); }
    catch { return; /* The pages work without it, except offline. */ }
    if (!registration) return; // Some browsers and extensions block service workers this way.
    const watch = worker => worker?.addEventListener('statechange', () => {
      // Without a controller this is the first visit, so there is no old version to replace.
      if (worker.state === 'installed' && navigator.serviceWorker.controller) offer(worker);
    });
    if (registration.waiting && navigator.serviceWorker.controller) offer(registration.waiting);
    watch(registration.installing);
    registration.addEventListener('updatefound', () => watch(registration.installing));
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) registration.update().catch(() => { /* Offline: check again next time. */ });
    });
  });
})();
