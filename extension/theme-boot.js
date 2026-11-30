/* 首帧防闪烁：默认使用 Dusk 深色主题（data-theme="dark"），与改版设计稿一致。
 * 真值在 chrome.storage.sync（themeMode），ui.js 加载后会校正并回写镜像。 */
(() => {
  try {
    const m = localStorage.getItem('themeMode') || 'dark';
    const framed = typeof self !== 'undefined' && typeof top !== 'undefined' && self !== top;
    if (framed || (typeof URLSearchParams === 'function' && new URLSearchParams(location.search).has('embedded'))) {
      document.documentElement.classList.add('is-embedded');
    }
    // 嵌入 iframe 固定了 color-scheme:light 以保障背景透明，不可在 auto 模式下采信 iframe 内部的 matchMedia
    const cachedResolved = localStorage.getItem('themeResolved');
    const dark = m === 'dark' || (m === 'auto' && (framed
      ? cachedResolved !== 'light'
      : matchMedia('(prefers-color-scheme: dark)').matches));
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    const lang = localStorage.getItem('uiLang') === 'en' ? 'en' : 'zh';
    document.documentElement.dataset.lang = lang;
    document.documentElement.lang = lang === 'en' ? 'en' : 'zh-CN';
  } catch {
    document.documentElement.dataset.theme = 'dark';
    document.documentElement.dataset.lang = 'zh';
  }
})();
