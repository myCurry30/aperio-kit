/* 本地存储封装：优先 localStorage，数据持久在本机 WebView 数据目录 */
(function () {
  "use strict";
  const PREFIX = "photon:";
  function read(key, fallback) {
    try {
      const raw = localStorage.getItem(PREFIX + key);
      return raw == null ? fallback : JSON.parse(raw);
    } catch (e) {
      return fallback;
    }
  }
  function write(key, value) {
    try {
      localStorage.setItem(PREFIX + key, JSON.stringify(value));
      return true;
    } catch (e) {
      return false;
    }
  }
  window.Store = { read, write };
})();
