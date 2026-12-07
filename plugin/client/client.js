window.__ModuleLoader__.load({
  id: 'dsh-update-core-plugin',
  factory: (require) => {
    const React = require('react');
    const name = 'dsh-update-core-plugin';
    const inject = ['slots'];

    /**
     * The settings page is a full document served from the Host at
     * `/dsh-update/`, so it cannot read the host's `--dsw-alias-*` tokens or
     * `body[data-ds-dark-theme]` on its own. This frame proxy resolves the
     * active theme on the host side and posts it in, which also carries
     * skin-center overrides: the page follows whatever skin is active rather
     * than guessing from `prefers-color-scheme`.
     *
     * Tokens are forwarded under their original names. Renaming them into the
     * page's own semantic variables would break the pairing between a fill and
     * the label that sits on it, which is how a dark theme ends up white on
     * white.
     */
    const THEME_TOKENS = [
      '--dsw-alias-bg-base',
      '--dsw-alias-bg-layer-1',
      '--dsw-alias-bg-layer-2',
      '--dsw-alias-bg-layer-3',
      '--dsw-alias-bg-overlay',
      '--dsw-alias-bg-skeleton',
      '--dsw-alias-border-l1',
      '--dsw-alias-border-l2',
      '--dsw-alias-border-l3',
      '--dsw-alias-border-l4',
      '--dsw-alias-label-primary',
      '--dsw-alias-label-secondary',
      '--dsw-alias-label-tertiary',
      '--dsw-alias-label-caption',
      '--dsw-alias-label-on-color',
      '--dsw-alias-label-primary-inverted',
      '--dsw-alias-interactive-bg-hover',
      '--dsw-alias-interactive-bg-active',
      '--dsw-alias-button-primary-fill',
      '--dsw-alias-button-primary-hover',
      '--dsw-alias-button-ghost-active-fill',
      '--dsw-alias-state-success-primary',
      '--dsw-alias-state-success-secondary',
      '--dsw-alias-state-error-primary',
      '--dsw-alias-state-warn-primary',
      '--dsw-alias-state-warn-label',
      '--dsw-alias-link',
      '--dsw-alias-brand-primary',
      '--dsw-alias-card-fill',
      '--dsw-alias-menu-group-header-fill',
      '--dsw-font-family',
      '--dsw-radius-sm',
      '--dsw-radius-md',
      '--dsw-radius-lg',
      '--dsw-radius-xl',
    ];

    // Custom properties compute to their substituted value, so these arrive as
    // concrete colors. A value still carrying `var(` means the token is absent
    // on this host build; dropping it lets the page's own fallback apply.
    function readTheme() {
      const body = document.body;
      const computed = getComputedStyle(body);
      const tokens = {};
      for (const token of THEME_TOKENS) {
        const value = computed.getPropertyValue(token).trim();
        if (value && !value.includes('var(')) tokens[token] = value;
      }
      return {
        dark: body.hasAttribute('data-ds-dark-theme'),
        tokens,
      };
    }

    function UpdateFrame() {
      const frame = React.useRef(null);

      React.useEffect(() => {
        const element = frame.current;
        if (!element) return undefined;
        let disposed = false;

        const push = (theme) => {
          const target = element.contentWindow;
          if (!target || disposed) return;
          target.postMessage({ type: 'dsh-update/theme', ...theme }, window.location.origin);
        };

        // The frame navigates twice (about:blank → the page), so the theme is
        // re-sent on load rather than once on mount.
        const onLoad = () => { push(readTheme()); };
        element.addEventListener('load', onLoad);

        let queued = false;
        const schedule = () => {
          if (queued || disposed) return;
          queued = true;
          requestAnimationFrame(() => { queued = false; push(readTheme()); });
        };
        // `data-ds-dark-theme` and skin-center token overrides both land as
        // attribute or inline-style changes on <body>.
        const observer = new MutationObserver(schedule);
        observer.observe(document.body, {
          attributes: true,
          attributeFilter: ['data-ds-dark-theme', 'style', 'class'],
        });
        const media = window.matchMedia('(prefers-color-scheme: dark)');
        media.addEventListener('change', schedule);

        onLoad();
        return () => {
          disposed = true;
          element.removeEventListener('load', onLoad);
          observer.disconnect();
          media.removeEventListener('change', schedule);
        };
      }, []);

      return React.createElement('iframe', {
        ref: frame,
        src: '/dsh-update/',
        title: 'DeepSeek Harness 一键更新',
        style: {
          display: 'block',
          width: '100%',
          height: 'calc(100vh - 132px)',
          minHeight: '540px',
          border: '0',
          // Transparent until the page has painted its own surface, so the
          // frame never flashes the browser's default white.
          background: 'transparent',
          colorScheme: 'normal',
        },
      });
    }

    function apply(ctx) {
      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: name,
        order: 65,
        label: () => '一键更新',
        inject: () => ({}),
      }, () => React.createElement(UpdateFrame)));
    }

    const exports = { apply, inject, name };
    return exports;
  },
});
