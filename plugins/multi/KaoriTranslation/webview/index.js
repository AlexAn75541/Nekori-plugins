// Progressive low-res -> full high-res Blogger CDN image upgrader.
(function () {
  'use strict';
  if (window.__bloggerHdImages) return;
  window.__bloggerHdImages = true;

  var MAX_CONCURRENT = 3;
  var active = 0;
  var queue = [];
  var observer = null;

  function drain() {
    while (active < MAX_CONCURRENT && queue.length > 0) {
      var img = queue.shift();
      if (!img || !img.isConnected) continue;
      upgrade(img);
    }
  }

  function upgrade(img) {
    var hd = img.getAttribute('data-hd-src');
    var state = img.getAttribute('data-hd-state');
    if (!hd || state === 'loading' || state === 'done') return;

    img.setAttribute('data-hd-state', 'loading');
    active++;

    var pre = new Image();
    pre.decoding = 'async';
    var finish = function () {
      active--;
      drain();
    };
    pre.onload = function () {
      var apply = function () {
        if (img.isConnected) img.src = hd;
        img.setAttribute('data-hd-state', 'done');
        img.removeAttribute('data-hd-src');
        finish();
      };
      if (typeof pre.decode === 'function') {
        pre.decode().then(apply, apply);
      } else {
        apply();
      }
    };
    pre.onerror = function () {
      img.setAttribute('data-hd-state', 'error');
      finish();
    };
    pre.src = hd;
  }

  function enqueue(img) {
    if (img.getAttribute('data-hd-state')) return;
    queue.push(img);
    drain();
  }

  if (typeof IntersectionObserver === 'function') {
    observer = new IntersectionObserver(
      function (entries) {
        entries.forEach(function (entry) {
          if (!entry.isIntersecting) return;
          observer.unobserve(entry.target);
          enqueue(entry.target);
        });
      },
      { rootMargin: '600px 0px' },
    );
  }

  function scan() {
    var imgs = document.querySelectorAll(
      'img[data-hd-src]:not([data-hd-state])',
    );
    for (const img of imgs) {
      if (observer) {
        observer.observe(img);
      } else {
        enqueue(img);
      }
    }
  }

  var pending = false;
  if (typeof MutationObserver === 'function') {
    new MutationObserver(function () {
      if (pending) return;
      pending = true;
      setTimeout(function () {
        pending = false;
        scan();
      }, 50);
    }).observe(document.documentElement, { childList: true, subtree: true });
  }

  scan();
})();
