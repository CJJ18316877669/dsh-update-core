/**
 * Visual + motion harness for plugin/public/index.html.
 *
 * The page is normally served by the Host at /dsh-update/ with a real token
 * substituted in. This harness serves the same template with a fake API so the
 * layout, theming bridge and micro-interactions can be checked before install.
 *
 *   node scripts/preview-page.mjs            # serves on http://127.0.0.1:8792
 *   node scripts/preview-page.mjs --dark     # starts in the dark theme
 */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PAGE = join(ROOT, 'plugin', 'public', 'index.html');
const PORT = Number(process.env.PORT || 8792);
const TOKEN = 'preview-token-000000000000000000000000000000000000000000000000';

// Values copied from the installed host's token sheets so the preview matches
// the real desktop rather than an approximation.
const LIGHT_TOKENS = {
  '--dsw-alias-bg-base': 'rgb(255, 255, 255)',
  '--dsw-alias-bg-layer-1': 'rgb(255, 255, 255)',
  '--dsw-alias-bg-layer-2': 'rgb(255, 255, 255)',
  '--dsw-alias-bg-layer-3': 'rgb(255, 255, 255)',
  '--dsw-alias-bg-overlay': 'rgb(237, 240, 244)',
  '--dsw-alias-bg-skeleton': 'rgba(0, 0, 0, 0.04)',
  '--dsw-alias-border-l1': 'rgba(0, 0, 0, 0.04)',
  '--dsw-alias-border-l2': 'rgba(0, 0, 0, 0.1)',
  '--dsw-alias-border-l3': 'rgba(0, 0, 0, 0.12)',
  '--dsw-alias-border-l4': 'rgba(0, 0, 0, 0.16)',
  '--dsw-alias-label-primary': 'rgb(15, 17, 21)',
  '--dsw-alias-label-secondary': 'rgb(97, 102, 107)',
  '--dsw-alias-label-tertiary': 'rgb(129, 133, 140)',
  '--dsw-alias-label-caption': 'rgb(173, 178, 184)',
  '--dsw-alias-label-on-color': 'rgb(255, 255, 255)',
  '--dsw-alias-label-primary-inverted': 'rgb(255, 255, 255)',
  '--dsw-alias-interactive-bg-hover': 'rgba(38, 49, 72, 0.06)',
  '--dsw-alias-interactive-bg-active': 'rgba(38, 49, 72, 0.1)',
  '--dsw-alias-button-primary-fill': 'rgb(15, 17, 21)',
  '--dsw-alias-button-primary-hover': 'rgb(67, 69, 74)',
  '--dsw-alias-button-ghost-active-fill': 'rgb(235, 238, 242)',
  '--dsw-alias-state-success-primary': 'rgb(34, 197, 94)',
  '--dsw-alias-state-success-secondary': 'rgb(230, 250, 237)',
  '--dsw-alias-state-error-primary': 'rgb(236, 19, 19)',
  '--dsw-alias-state-warn-primary': 'rgb(245, 158, 11)',
  '--dsw-alias-state-warn-label': 'rgb(221, 134, 41)',
  '--dsw-alias-link': 'rgb(65, 118, 230)',
  '--dsw-alias-brand-primary': 'rgb(15, 17, 21)',
  '--dsw-alias-card-fill': 'rgb(250, 250, 250)',
  '--dsw-radius-sm': '8px',
  '--dsw-radius-md': '12px',
  '--dsw-radius-lg': '16px',
  '--dsw-radius-xl': '20px',
};

const DARK_TOKENS = {
  '--dsw-alias-bg-base': 'rgb(21, 21, 23)',
  '--dsw-alias-bg-layer-1': 'rgb(35, 35, 36)',
  '--dsw-alias-bg-layer-2': 'rgb(44, 44, 46)',
  '--dsw-alias-bg-layer-3': 'rgb(53, 54, 56)',
  '--dsw-alias-bg-overlay': 'rgb(97, 102, 107)',
  '--dsw-alias-bg-skeleton': 'rgba(255, 255, 255, 0.08)',
  '--dsw-alias-border-l1': 'rgba(255, 255, 255, 0.06)',
  '--dsw-alias-border-l2': 'rgba(255, 255, 255, 0.12)',
  '--dsw-alias-border-l3': 'rgba(255, 255, 255, 0.16)',
  '--dsw-alias-border-l4': 'rgba(255, 255, 255, 0.2)',
  '--dsw-alias-label-primary': 'rgb(250, 250, 250)',
  '--dsw-alias-label-secondary': 'rgb(207, 211, 214)',
  '--dsw-alias-label-tertiary': 'rgb(173, 178, 184)',
  '--dsw-alias-label-caption': 'rgb(129, 133, 140)',
  '--dsw-alias-label-on-color': 'rgb(255, 255, 255)',
  '--dsw-alias-label-primary-inverted': 'rgb(15, 17, 21)',
  '--dsw-alias-interactive-bg-hover': 'rgba(255, 255, 255, 0.08)',
  '--dsw-alias-interactive-bg-active': 'rgba(255, 255, 255, 0.14)',
  '--dsw-alias-button-primary-fill': 'rgb(250, 250, 250)',
  '--dsw-alias-button-primary-hover': 'rgb(235, 238, 242)',
  '--dsw-alias-button-ghost-active-fill': 'rgb(235, 238, 242)',
  '--dsw-alias-state-success-primary': 'rgb(78, 209, 126)',
  '--dsw-alias-state-success-secondary': 'rgb(35, 60, 44)',
  '--dsw-alias-state-error-primary': 'rgb(242, 90, 90)',
  '--dsw-alias-state-warn-primary': 'rgb(247, 173, 49)',
  '--dsw-alias-state-warn-label': 'rgb(247, 173, 49)',
  '--dsw-alias-link': 'rgb(122, 170, 255)',
  '--dsw-alias-brand-primary': 'rgb(250, 250, 250)',
  '--dsw-alias-card-fill': 'rgb(33, 33, 35)',
  '--dsw-radius-sm': '8px',
  '--dsw-radius-md': '12px',
  '--dsw-radius-lg': '16px',
  '--dsw-radius-xl': '20px',
};

// A snapshot shaped like the real GET /dsh-update/api/status response, trimmed
// to the fields the page reads.
const now = Date.now();
const status = {
  exe: 'C:\\DeepSeekHarness\\DeepSeek Harness.exe',
  current: '0.2.2-rc.5',
  core: { current: '0.2.2-rc.5', version: '0.2.2-rc.6', update: true, feedUnavailable: false, channel: 'nightly' },
  plan: {
    targetCore: '0.2.2-rc.6',
    updates: 3,
    keeps: 15,
    blockers: [],
    items: [
      { name: '@deepseek-ai/cordis', action: 'keep', from: '4.0.5', to: null, reason: 'non-plugin-dependency', installedCompatibility: 'unknown', installedContract: null, installedRange: null },
      { name: '@linxin666/dsh-client-ui-skin-center', action: 'update', from: '0.4.22', to: '0.4.24', version: '0.4.24', source: 'registry', reason: null, installedCompatibility: 'ok', installedContract: 'peerDependencies', installedRange: '>=0.2.2-rc.2' },
      { name: '@mars-sea/dsh-commandcode-provider', action: 'keep', from: '0.19.8', to: null, reason: 'already-current', installedCompatibility: 'ok', installedContract: 'engines.dsh', installedRange: '>=0.2.2-rc.1 <0.2.3-0' },
      { name: '@nanmicoder/dsh-agent-teams', action: 'update', from: '0.1.32', to: '0.1.33', version: '0.1.33', source: 'registry', reason: null, installedCompatibility: 'ok', installedContract: 'engines.dsh', installedRange: '>=0.1.2-alpha.2' },
      { name: 'dsh-context', action: 'update', from: '0.91.0', to: '0.92.0', version: '0.92.0', source: 'registry', reason: null, installedCompatibility: 'ok', installedContract: 'engines.dsh', installedRange: '>=0.2.2-rc.1' },
      { name: 'dsh-pocket', action: 'keep', from: '2.12.0', to: null, reason: 'unverified-compatibility', candidateVersion: '2.13.2', installedCompatibility: 'unknown', installedContract: null, installedRange: null },
      { name: 'dsh-plugin', action: 'keep', from: '2.3.6', to: null, reason: 'source-check-failed', sourceError: 'ETIMEDOUT: registry.npmjs.org', installedCompatibility: 'unknown', installedContract: null, installedRange: null },
      { name: 'zod-to-json-schema', action: 'keep', from: '3.25.2', to: null, reason: 'non-plugin-dependency', installedCompatibility: 'unknown', installedContract: null, installedRange: null },
    ],
  },
  ignored: {},
  history: [
    { startedAt: new Date(now - 86400000).toISOString(), state: 'succeeded', coreVersion: '0.2.2-rc.5', updated: ['a', 'b'], kept: 16, message: '更新完成：应用已稳定运行，启动日志无插件激活失败' },
    { startedAt: new Date(now - 200000000).toISOString(), state: 'rolled-back', coreVersion: '0.2.2-rc.1', updated: [], kept: 18, message: '已回滚：安装后未检测到精确版本 0.2.2-rc.5 · 已完整回滚', rolledBack: true },
    { startedAt: new Date(now - 300000000).toISOString(), state: 'failed', coreVersion: '0.2.2-rc.5', updated: [], kept: 18, message: '回滚未完整完成：核心未能回滚' },
  ],
  rollback: { core: true, profile: true },
  coreState: { currentBefore: '0.2.2-rc.4' },
  compatibilityRisks: [{ name: 'dsh-workbuddy-connect' }],
  sourceWarnings: [{ name: 'dsh-plugin' }],
  unverifiedTargets: [{ name: 'dsh-pocket' }],
  autoCheckHours: 6,
  autoApply: false,
  checkedAt: new Date(now).toISOString(),
  updateAvailable: true,
  pluginUpdate: { available: true, count: 3, hotCount: 3 },
  running: false,
  activeRun: null,
};

const RUN = {
  state: 'downloading-core',
  percent: 46,
  total: 128974848,
  message: '正在下载核心安装包…',
  updatedAt: new Date().toISOString(),
};

function json(response, code, body) {
  const text = JSON.stringify(body);
  response.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  response.end(text);
}

// The page cannot forward its own ?state= to the API, so the mode selected with
// the page request is remembered for the status calls that follow. This is a
// single-user preview server; the last opened tab wins.
let currentMode = 'default';

const server = createServer(async (request, response) => {
  const url = new URL(request.url, `http://127.0.0.1:${PORT}`);
  // The page requests absolute /dsh-update/api/... paths, exactly as it does
  // when the Host serves it.
  const path = url.pathname.replace(/^\/dsh-update\/api\//, '/api/');

  if (url.pathname === '/' || url.pathname === '/dsh-update/' || url.pathname === '/dsh-update') {
    let template = await readFile(PAGE, 'utf8');
    currentMode = url.searchParams.get('state') || 'default';
    // The real Host resolves --dsw-alias-* on its own document and posts them
    // into this frame. The preview stands in for that bridge so the token path
    // is exercised instead of the prefers-color-scheme fallback.
    const mode = url.searchParams.get('theme') || 'dark';
    if (mode !== 'none') {
      const tokens = mode === 'dark' ? DARK_TOKENS : LIGHT_TOKENS;
      const bridge = `
<script>
(() => {
  const tokens = ${JSON.stringify(tokens)};
  addEventListener('load', () => {
    window.postMessage({ type: 'dsh-update/theme', dark: ${mode === 'dark'}, tokens }, location.origin);
  });
})();
</script>`;
      template = template.replace('</body>', bridge + '\n</body>');
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    response.end(template.replaceAll('__DSH_UPDATE_TOKEN__', TOKEN));
    return;
  }
  if (path === '/api/status') {
    if (currentMode === 'skeleton') await new Promise((r) => setTimeout(r, 4000));
    if (currentMode === 'error') { json(response, 500, { error: '模拟的检查失败：无法读取 profile' }); return; }
    if (currentMode === 'empty') {
      json(response, 200, {
        ...status,
        updateAvailable: false,
        core: { ...status.core, update: false },
        plan: { ...status.plan, updates: 0, keeps: 18, items: [] },
        history: [],
        compatibilityRisks: [],
        sourceWarnings: [],
        unverifiedTargets: [],
        pluginUpdate: { available: false, reason: 'hmr-unavailable', count: 0, hotCount: 0 },
      });
      return;
    }
    if (currentMode === 'running') {
      json(response, 200, {
        ...status,
        running: true,
        activeRun: { run: '2026-12-07T04-00-00-000Z', stale: false, ...RUN },
      });
      return;
    }
    json(response, 200, status);
    return;
  }
  if (path === '/api/result') { json(response, 200, RUN); return; }
  json(response, 404, { error: 'not found' });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`preview: http://127.0.0.1:${PORT}/dsh-update/`);
});
