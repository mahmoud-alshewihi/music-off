/**
 * content.js - fullscreen helper.
 *
 * Chrome restricts an element's fullscreen request to "windowed" fullscreen while the tab is being
 * captured. When the page goes fullscreen we ask the service worker to put the browser window into
 * real OS fullscreen instead, and undo it on exit.
 */

(function () {
  'use strict';

  let last = false;

  function onChange() {
    if (!chrome.runtime || !chrome.runtime.id) return;
    const now = !!(document.fullscreenElement || document.webkitFullscreenElement);
    if (now === last) return;
    last = now;
    try {
      chrome.runtime.sendMessage({ type: now ? 'MO_FULLSCREEN_ON' : 'MO_FULLSCREEN_OFF' }).catch(() => {});
    } catch (_) {}
  }

  document.addEventListener('fullscreenchange', onChange);
  document.addEventListener('webkitfullscreenchange', onChange);
})();
