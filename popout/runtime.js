/**
 * Boots the director panel inside the detached Electron window.
 *
 * The panel bundle is written against DSH's client module table, so it is loaded here through
 * a minimal stand-in for `window.__ModuleLoader__` and a `ctx` that provides exactly the two
 * services the plugin asks for: slots and locale. That keeps one implementation for both
 * surfaces — the popout cannot drift from the in-panel version.
 */
(function boot() {
  const report = (message) => {
    const box = document.getElementById('boot-error');
    if (!box) return;
    box.style.display = 'block';
    box.textContent = box.textContent ? box.textContent + '\n' + message : message;
  };

  window.addEventListener('error', (event) => report('运行时错误：' + event.message));

  const bridge = window.d3dPopout || { boot: {} };
  const boot = bridge.boot || {};

  /*
   * Saving goes to the DSH server the window was launched from. The routes are protected by
   * the host's browser authentication, so the popout reuses the token handed over at launch
   * (it is the same owner session) instead of keeping a second login.
   */
  const apiBase = typeof boot.apiBase === 'string' ? boot.apiBase : '';
  const token = typeof boot.token === 'string' ? boot.token : '';
  if (apiBase) {
    const original = window.fetch;
    window.fetch = (input, init) => {
      const url = typeof input === 'string' ? input : input && input.url;
      if (typeof url === 'string' && url.startsWith('/api/') && apiBase) {
        const target = apiBase + url;
        const options = Object.assign({}, init);
        if (token) {
          options.headers = Object.assign({}, options.headers, { Authorization: 'Bearer ' + token });
        }
        options.credentials = 'include';
        return original(target, options);
      }
      return original(input, init);
    };
  }

  const React = window.React;
  const ReactDOM = window.ReactDOM;
  if (!React || !ReactDOM) {
    report('未能加载 React 运行时。');
    return;
  }

  const registry = new Map();
  const injected = [];
  const locales = new Map();

  window.__ModuleLoader__ = {
    load(definition) {
      registry.set(definition.id, definition);
    },
  };

  window.__harnessCtx = {
    effect(fn) {
      const result = fn();
      return typeof result === 'function' ? result : () => {};
    },
    locale: {
      register(namespace, localeId, dict) {
        locales.set(namespace + ':' + localeId, dict);
        return () => {};
      },
      bind(namespace) {
        return (key) => {
          const dict = locales.get(namespace + ':zh') || {};
          return dict[key] !== undefined ? dict[key] : key;
        };
      },
      subscribe() {
        return () => {};
      },
      setLocale() {},
      getLocale() {
        return { id: 'zh' };
      },
      getSnapshot() {
        return { id: 'zh' };
      },
    },
    slots: {
      inject(_key, install) {
        injected.push(install);
        return () => {};
      },
      register(options, component) {
        window.__harnessRegistered = window.__harnessRegistered || [];
        window.__harnessRegistered.push({ options, component });
        return () => {};
      },
      registerFactory() {
        return () => {};
      },
    },
    get() {
      return undefined;
    },
    on() {
      return () => {};
    },
    provide() {
      return () => {};
    },
    timeout(callback, delay) {
      const id = setTimeout(callback, delay);
      return () => clearTimeout(id);
    },
  };

  const bundleUrl = boot.bundleUrl || './client.js';

  const script = document.createElement('script');
  script.src = bundleUrl;
  script.onerror = () => report('未能加载面板代码：' + bundleUrl);
  script.onload = () => {
    const definition = [...registry.values()][0];
    if (!definition) {
      report('面板代码未注册模块。');
      return;
    }
    let api;
    try {
      api = definition.factory((name) => {
        if (name === 'react') return React;
        throw new Error('未知依赖：' + name);
      });
    } catch (error) {
      report('面板初始化失败：' + (error && error.message ? error.message : error));
      return;
    }
    try {
      api.apply(window.__harnessCtx);
      for (const install of injected) install();
    } catch (error) {
      report('面板启动失败：' + (error && error.message ? error.message : error));
      return;
    }

    const registered = window.__harnessRegistered || [];
    const entry = registered.find((item) => item.options && item.options.key);
    if (!entry) {
      report('未找到主面板注册项。');
      return;
    }
    const root = document.getElementById('root');
    ReactDOM.createRoot(root).render(React.createElement(entry.component, {}));
  };
  document.head.appendChild(script);
})();
