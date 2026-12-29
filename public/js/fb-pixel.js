(function () {
  try {
    var scriptEl = document.currentScript;
    var pixelId = scriptEl && scriptEl.getAttribute('data-pixel-id');
    if (!pixelId || !/^[0-9A-Za-z_-]{4,40}$/.test(pixelId)) {
      return;
    }
    if (!window.fbq) {
      var n = function () {
        if (n.callMethod) {
          n.callMethod.apply(n, arguments);
        } else {
          n.queue.push(arguments);
        }
      };
      if (!window._fbq) window._fbq = n;
      n.push = n;
      n.loaded = true;
      n.version = '2.0';
      n.queue = [];
      window.fbq = n;
      var t = document.createElement('script');
      t.async = true;
      t.src = 'https://connect.facebook.net/en_US/fbevents.js';
      var s = document.getElementsByTagName('script')[0];
      if (s && s.parentNode) s.parentNode.insertBefore(t, s);
    }
    window.fbq('init', pixelId);
    window.fbq('track', 'PageView');
  } catch {
    // Gracefully ignore pixel failures caused by ad blockers
  }
})();
