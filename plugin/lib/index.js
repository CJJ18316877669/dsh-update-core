import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createWriteStream, existsSync } from 'node:fs';
import { mkdir, readFile, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import {
  buildPlan,
  checkDesktop,
  defaultPaths,
  desktopInstallerUrl,
  findDesktopExe,
  readDesktopVersion,
} from './plan.mjs';
import {
  listHistory,
  readCoreState,
  readHeartbeat,
  readIgnored,
  readJson,
  readLastPlan,
  setIgnored,
  stateDir,
  writeCoreState,
  writeHeartbeat,
  writeJson,
  writeLastPlan,
} from './store.mjs';
import { SerialJsonWriter } from './state-writer.mjs';
import { UpdateGate } from './gate.mjs';
import { parse } from './vendor/semver.mjs';
import { acquireRunLock, readRunLock, refreshRunLock, releaseRunLock, touchRunLock } from './run-lock.mjs';
import { backupProfileConfig } from './profile-backup.mjs';
import {
  hotUpdateCapability,
  selectPluginUpdates,
  watchUpdateProgress,
} from './hot-update.mjs';
import { runPluginUpdate } from './plugin-update.mjs';
import {
  DEFAULT_ROLLBACK_TTL_DAYS,
  pruneUpdateArtifacts,
  rollbackPointIsExpired,
} from './retention.mjs';
import { PLUGIN_VERSION, PLUGIN_USER_AGENT } from './version.mjs';

export const name = 'dsh-update-core-plugin';
export const inject = ['webServer'];
export { PLUGIN_VERSION };
const PAGE = fileURLToPath(new URL('../public/index.html', import.meta.url));
const SUPERVISOR = fileURLToPath(new URL('./supervisor.mjs', import.meta.url));
const CACHE_MS = 30_000;
const MAX_BODY = 64 * 1024;
const ACTIVE_RUN_TTL_MS = 2 * 60 * 60_000;
const ORPHAN_RECOVERY_GRACE_MS = 60_000;
const MAX_DOWNLOAD_MS = 30 * 60_000;
const RUN_RE = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/;
const TERMINAL_RUN_STATES = new Set(['succeeded', 'failed', 'rolled-back']);
const INSTALLER_HOSTS = new Set(['download.deepseek.com']);

function send(response, status, body, type = 'application/json; charset=utf-8', extra = {}) {
  const payload = typeof body === 'string' ? body : JSON.stringify(body);
  response.writeHead(status, {
    'content-type': type,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-length': Buffer.byteLength(payload),
    ...extra,
  });
  response.end(payload);
}

function httpError(message, status) {
  return Object.assign(new Error(message), { status });
}

async function readBody(request) {
  const type = String(request.headers['content-type'] || '').toLowerCase();
  if (!/^application\/json(?:\s*;|$)/.test(type)) throw httpError('content-type must be application/json', 415);
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_BODY) throw httpError('request body too large', 413);
    chunks.push(buffer);
  }
  if (size === 0) return {};
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('object required');
    return value;
  } catch {
    throw httpError('invalid JSON body', 400);
  }
}

function normalizeRemoteAddress(address) {
  return String(address || '').toLowerCase().replace(/^::ffff:/, '');
}

export function isLoopbackAddress(address) {
  const value = normalizeRemoteAddress(address);
  return value === '127.0.0.1' || value === '::1' || value === 'localhost';
}

export function parseAllowedHost(hostHeader) {
  try {
    const parsed = new URL(`http://${String(hostHeader || '')}`);
    if (parsed.username || parsed.password) return null;
    const hostname = parsed.hostname.toLowerCase();
    return ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(hostname) ? parsed : null;
  } catch {
    return null;
  }
}

export function isAuthorizedRequest(request, token, options = {}) {
  if (!isLoopbackAddress(request.socket?.remoteAddress)) return false;
  const host = parseAllowedHost(request.headers?.host);
  if (!host) return false;
  const origin = request.headers?.origin;
  if (origin) {
    try {
      const parsed = new URL(origin);
      if (!['http:', 'https:'].includes(parsed.protocol)) return false;
      if (parsed.host.toLowerCase() !== String(request.headers.host).toLowerCase()) return false;
    } catch {
      return false;
    }
  }
  if (options.requireToken === false) return true;
  const supplied = Buffer.from(String(request.headers?.['x-dsh-update-token'] || ''));
  const expected = Buffer.from(token || '');
  if (!token || supplied.length !== expected.length) return false;
  return timingSafeEqual(supplied, expected);
}

async function verifySignature(file) {
  const escaped = file.replace(/'/g, "''");
  const script = [
    `$s=Get-AuthenticodeSignature -LiteralPath '${escaped}'`,
    '[pscustomobject]@{status=[string]$s.Status;subject=[string]$s.SignerCertificate.Subject}|ConvertTo-Json -Compress',
  ].join('; ');
  const parsed = await new Promise((resolvePromise, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      windowsHide: true,
      timeout: 30_000,
    }, (error, stdout) => {
      if (error) reject(error);
      else {
        try {
          resolvePromise(JSON.parse(stdout.trim()));
        } catch {
          reject(new Error(`无法解析安装包签名结果：${stdout.trim()}`));
        }
      }
    });
  });
  if (parsed?.status !== 'Valid') throw new Error(`安装包签名无效：${parsed?.status || 'Unknown'}`);
  if (!/CN="?Hangzhou DeepSeek Artificial Intelligence Co\., Ltd\./i.test(parsed.subject || '')) {
    throw new Error(`安装包签名主体不是 DeepSeek 官方：${parsed.subject || 'unknown'}`);
  }
  return parsed;
}

function assertInstallerUrl(raw, options = {}) {
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`安装包地址无效：${raw}`);
  }
  if (parsed.protocol !== 'https:') throw new Error(`安装包地址必须使用 HTTPS：${raw}`);
  if (!options.redirect && !INSTALLER_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(`安装包域名不在白名单：${parsed.hostname}`);
  }
  return parsed;
}

async function fetchInstaller(url, signal) {
  let current = assertInstallerUrl(url);
  for (let redirect = 0; redirect <= 5; redirect += 1) {
    const response = await fetch(current, {
      signal,
      redirect: 'manual',
      headers: { 'user-agent': PLUGIN_USER_AGENT },
    });
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    const location = response.headers.get('location');
    if (!location) throw new Error(`安装包下载重定向缺少 location：HTTP ${response.status}`);
    current = assertInstallerUrl(new URL(location, current).toString(), { redirect: true });
    if (response.body) await response.body.cancel().catch(() => {});
  }
  throw new Error('安装包下载重定向次数过多');
}

function digestMatches(expected, digest) {
  const value = String(expected || '').trim().replace(/^sha512-/i, '');
  if (!value) return false;
  if (/^[a-f0-9]{128}$/i.test(value)) return value.toLowerCase() === digest.hex;
  return value === digest.base64;
}

async function download(url, destination, onProgress) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), MAX_DOWNLOAD_MS);
  timer.unref?.();
  try {
    const response = await fetchInstaller(url, controller.signal);
    if (!response.ok || !response.body) throw new Error(`installer download HTTP ${response.status}`);
    await mkdir(dirname(destination), { recursive: true });
    const total = Number(response.headers.get('content-length')) || 0;
    const hash = createHash('sha512');
    let received = 0;
    let last = 0;
    const meter = new Transform({
      transform(chunk, _encoding, callback) {
        hash.update(chunk);
        received += chunk.length;
        if (Date.now() - last > 500) {
          last = Date.now();
          onProgress?.({ received, total, percent: total ? Math.min(100, received / total * 100) : undefined });
        }
        callback(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(response.body), meter, createWriteStream(destination));
    const bytes = hash.digest();
    onProgress?.({ received, total, percent: 100 });
    return { base64: bytes.toString('base64'), hex: bytes.toString('hex'), received };
  } catch (error) {
    await unlink(destination).catch(() => {});
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function downloadVerified(url, destination, expectedSha512, onProgress) {
  if (!url) throw new Error('安装包地址为空');
  if (!expectedSha512) throw new Error('缺少安装包 sha512，拒绝下载');
  const digest = await download(url, destination, onProgress);
  if (!digestMatches(expectedSha512, digest)) {
    await unlink(destination).catch(() => {});
    throw new Error('安装包 sha512 校验失败');
  }
  await verifySignature(destination);
  return destination;
}

async function downloadRollbackVerified(url, destination, onProgress) {
  if (!url) return '';
  await download(url, destination, onProgress);
  await verifySignature(destination);
  return destination;
}

function pnpmPath(paths, exe) {
  const candidates = [
    join(paths.profileDir, 'node_modules', '.bin', 'pnpm.cjs'),
    join(dirname(exe), 'resources', 'runtime', 'primary-runtime', 'dependencies', 'pnpm', 'bin', 'pnpm.cjs'),
  ];
  return candidates.find((candidate) => existsSync(candidate)) || candidates[0];
}

export function subsetPlanForRestart(plan, only) {
  const { selected } = selectPluginUpdates(plan, only);
  const chosen = new Set(selected.map((item) => item.name));
  const items = (plan.items || []).map((item) => (
    item.action === 'update' && !chosen.has(item.name)
      ? { ...item, action: 'keep', to: null, reason: 'not-selected' }
      : item
  ));
  return {
    items,
    updates: items.filter((item) => item.action === 'update').length,
    keeps: items.filter((item) => item.action === 'keep').length,
  };
}

function helperExecutable(desktopExe) {
  const bundledNode = join(dirname(desktopExe), 'resources', 'runtime', 'primary-runtime', 'dependencies', 'node', 'bin', 'node.exe');
  if (existsSync(bundledNode)) return bundledNode;
  return process.execPath;
}

async function spawnHelper(args, desktopExe, lockContext = {}) {
  const runner = helperExecutable(desktopExe);
  const child = spawn(runner, [SUPERVISOR, ...args], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', NODE_OPTIONS: '' },
  });
  await new Promise((resolvePromise, reject) => {
    child.once('spawn', resolvePromise);
    child.once('error', reject);
  });
  if (lockContext.lockPath && lockContext.run && child.pid) {
    await refreshRunLock(lockContext.lockPath, lockContext.run, {
      pid: child.pid,
      role: 'supervisor',
    }).catch(() => {});
  }
  child.unref();
  return child;
}

function validRunId(run) {
  return typeof run === 'string' && RUN_RE.test(run);
}

function safePackageName(value) {
  return typeof value === 'string'
    && value.length <= 214
    && /^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i.test(value);
}

/**
 * @param {object|null} coreState The persisted rollback record.
 * @param {number} [ttlDays] The configured window. The record itself carries no
 *   TTL — only legacy records stamped by the cleanup pass do — so reading it
 *   from there made the page always report the default 3 days even when the
 *   user configured something else.
 */
function rollbackCapabilities(coreState, ttlDays) {
  const configured = Number.isFinite(Number(ttlDays)) ? Number(ttlDays) : DEFAULT_ROLLBACK_TTL_DAYS;
  // This runs inside the serving process, so the app IS healthy: that is the
  // evidence the expiry rule asks for. Omitting it made `expired` always false
  // here, so the page never showed "the point has been released" even after the
  // files were gone.
  const expired = rollbackPointIsExpired(coreState, { ttlDays: configured, appHealthy: true });
  // An expired point was released from the recycle bin: its files are gone, so
  // it must not be offered as a way back even if another run rewrote the paths.
  const core = !expired.expired && Boolean(
    coreState?.rollbackInstaller
    && parse(coreState?.currentBefore)
    && existsSync(coreState.rollbackInstaller),
  );
  return {
    core,
    profile: Boolean(
      (coreState?.rollbackPackage && existsSync(coreState.rollbackPackage))
      || (coreState?.profileBackup && existsSync(join(coreState.profileBackup, 'package.json'))),
    ),
    coreInstallerError: coreState?.rollbackInstallerError || null,
    coreExpired: expired.expired === true,
    coreExpiredReason: expired.reason || null,
    coreAgeDays: Number.isFinite(expired.ageDays) ? expired.ageDays : null,
    coreRemainingDays: Number.isFinite(expired.remainingDays) ? expired.remainingDays : null,
    coreTtlDays: configured,
  };
}

/**
 * The configured rollback window, in days.
 *
 * @param {object} config Plugin configuration.
 * @returns {number} Days a rollback point stays available; `<= 0` disables the
 *   recycle bin so points are kept forever.
 */
function rollbackTtlDays(config) {
  const raw = config?.rollbackTtlDays;
  // `Number(null)` and `Number('')` are 0, and 0 means "keep the point forever",
  // so an unset value in a generated config would silently disable the recycle
  // bin. Only an explicit number (including a negative one) counts.
  if (raw === undefined || raw === null || raw === '') return DEFAULT_ROLLBACK_TTL_DAYS;
  const value = Number(raw);
  return Number.isFinite(value) ? value : DEFAULT_ROLLBACK_TTL_DAYS;
}

export function mountRoutes(webServer, config = {}) {
  const paths = defaultPaths(config);
  const updatesDir = paths.updatesDir;
  const lockPath = join(updatesDir, 'update.lock');
  const token = randomBytes(24).toString('hex');
  const gate = new UpdateGate();
  const hot = hotUpdateCapability(config.ctx);
  // A plugin-only hot run replaces this very plugin's neighbours, so it never
  // publishes its own module graph. It only needs a Desktop that is idle.
  let cache = null;
  let cacheAt = 0;

  function startLockHeartbeat(run) {
    const timer = setInterval(() => {
      void touchRunLock(lockPath, run);
    }, 30_000);
    timer.unref?.();
    return () => clearInterval(timer);
  }

  function canReclaimActiveRun(active, lock) {
    if (!active || active.stale) return true;
    return lock.recovered
      && (active.ageMs ?? Number.POSITIVE_INFINITY) > ORPHAN_RECOVERY_GRACE_MS;
  }

  async function readActiveRun() {
    try {
      const active = await readJson(join(updatesDir, 'active-run.json'), null);
      if (!active || !validRunId(active.run)) return null;
      let state = null;
      try {
        state = JSON.parse(await readFile(join(updatesDir, active.run, 'result.json'), 'utf8'));
      } catch {
        // The run was created but the helper has not written its first result.
      }
      const startedAt = Date.parse(state?.startedAt || state?.updatedAt || active.startedAt || '');
      const age = Number.isFinite(startedAt) ? Date.now() - startedAt : Number.POSITIVE_INFINITY;
      if (state && TERMINAL_RUN_STATES.has(state.state)) return null;
      return {
        run: active.run,
        ...(state || {}),
        startedAt: state?.startedAt || active.startedAt || null,
        stale: age > ACTIVE_RUN_TTL_MS,
        ageMs: Number.isFinite(age) ? age : null,
      };
    } catch {
      return null;
    }
  }

  async function status(force = false) {
    if (!force && cache && Date.now() - cacheAt < CACHE_MS) return cache;
    const exe = config.desktopExe || await findDesktopExe();
    if (!exe) throw new Error('未找到已安装的 DeepSeek Harness Desktop');
    const current = await readDesktopVersion(exe);
    // A plugin-only update must not require the core feed: an unreachable or
    // unpublished feed would otherwise hide every available plugin update.
    let core;
    let coreError = null;
    try {
      core = await checkDesktop({ currentVersion: current, feedUrl: config.feedUrl });
    } catch (error) {
      coreError = error instanceof Error ? error.message : String(error);
      core = {
        current: current || null,
        version: current || null,
        update: false,
        installerUrl: null,
        sha512: null,
        channel: null,
        feedUnavailable: true,
        reason: coreError,
      };
    }
    const targetCore = core.update ? core.version : current;
    const ignored = await readIgnored(paths);
    const plan = await buildPlan({
      profileDir: paths.profileDir,
      targetCore,
      registry: config.registry || process.env.DSH_UPDATE_REGISTRY || undefined,
      ignored,
      githubToken: config.githubToken,
      cacheFile: join(updatesDir, 'github-cache.json'),
    });
    const [history, coreState, heartbeat, activeRunValue, processLock] = await Promise.all([
      listHistory(paths, 12),
      readCoreState(paths),
      readHeartbeat(paths),
      readActiveRun(),
      readRunLock(lockPath),
    ]);
    const activeRun = activeRunValue;
    if (activeRun && processLock.orphaned) {
      // A supervisor is normally already recovering. Keep the UI busy during a
      // short grace window to prevent a concurrent update; after that, expose
      // the orphan so the user can start a new run.
      activeRun.orphaned = true;
      if ((activeRun.ageMs ?? Number.POSITIVE_INFINITY) > ORPHAN_RECOVERY_GRACE_MS) {
        activeRun.stale = true;
      }
    }
    const compatibilityRisks = plan.blockers || [];
    const rollback = rollbackCapabilities(coreState, rollbackTtlDays(config));
    cache = {
      exe,
      current,
      core,
      plan,
      profile: paths.profileName,
      ignored: Object.fromEntries(ignored),
      history,
      coreState,
      rollback,
      processLock,
      heartbeat,
      activeRun,
      compatibilityRisks,
      blocked: false,
      blockReason: compatibilityRisks.length > 0
        ? `以下已安装插件与目标核心不兼容：${compatibilityRisks.map((item) => item.name).join(', ')}`
        : null,
      sourceWarnings: plan.sourceWarnings || [],
      unverifiedTargets: plan.unverifiedTargets || [],
      coreError,
      autoCheckHours: Number(config.autoCheckHours ?? 6),
      autoApply: config.autoApply === true,
      checkedAt: new Date().toISOString(),
      updateAvailable: (core.update || plan.updates > 0),
      // Plugin-only updates run in the live process, so only the update actions
      // that the manager can replace without a restart are offered here.
      pluginUpdate: {
        available: hot.ok,
        reason: hot.reason || null,
        count: (plan.items || []).filter((item) => item.action === 'update').length,
        hotCount: (plan.items || []).filter((item) => (
          item.action === 'update' && item.source === 'registry'
        )).length,
      },
      running: gate.busy || processLock.active || Boolean(activeRun && !activeRun.stale),
    };
    cacheAt = Date.now();
    return cache;
  }

  /**
   * Update plugins without touching the core.
   *
   * Registry packages are replaced in the live process through the Plugin
   * Manager, so the Desktop keeps running and the user keeps their editing
   * state. Anything else (Git, `file:`, or no HMR) is handed to the same
   * restarting helper the full update uses, narrowed to the chosen packages.
   */
  async function startPluginUpdate(options = {}) {
    if (!gate.tryAcquire()) throw httpError('更新或回滚已在进行中', 409);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    try {
      const active = await readActiveRun();
      const processLock = await readRunLock(lockPath);
      if (active && !active.stale) throw httpError('已有更新正在进行，请等待完成', 409);
      if (processLock.active) throw httpError('已有更新进程正在运行', 409);

      const snapshot = await status(true);
      const { selected, unknown } = selectPluginUpdates(snapshot.plan, options.names);
      if (unknown.length > 0) {
        throw httpError(`以下插件没有待执行的更新：${unknown.join(', ')}`, 409);
      }
      if (selected.length === 0) throw httpError('没有待更新的插件', 409);

      const inPlace = hot.ok ? selected.filter((item) => item.source === 'registry') : [];
      const deferred = selected.filter((item) => !inPlace.includes(item));

      if (inPlace.length === 0) {
        // Nothing can be swapped in place: hand these packages to the
        // restarting helper, which owns its own gate and lock. Its plan is
        // resolved against the *installed* core, so a pending core update is
        // not installed as part of a plugin-only request.
        gate.release();
        const restarted = await startUpdate({
          only: selected.map((item) => item.name),
          acceptIncompatible: true,
        });
        return { ...restarted, mode: 'restart', pluginOnly: true };
      }

      const runDir = join(updatesDir, stamp);
      await mkdir(runDir, { recursive: true });
      const resultPath = join(runDir, 'result.json');
      const startedAt = new Date().toISOString();
      const writer = new SerialJsonWriter(resultPath, writeJson);
      const writeResult = (extra) => writer.write({
        startedAt,
        ...extra,
        updatedAt: new Date().toISOString(),
      });
      await writeJson(resultPath, {
        state: 'preparing',
        message: '正在准备插件更新…',
        pluginOnly: true,
        startedAt,
      });
      await writeJson(join(updatesDir, 'active-run.json'), { run: stamp, resultPath, startedAt });
      cache = null;
      const requestId = `plugin-${stamp}`;
      const run = async () => {
        await writeResult({
          state: 'updating-plugins',
          message: `正在更新 ${inPlace.length} 个插件…`,
          pluginOnly: true,
          updates: selected.map((item) => ({ name: item.name, from: item.from, to: item.to })),
        });
        await writer.flush();
        const detach = watchUpdateProgress(
          config.ctx,
          requestId,
          (text) => { void writeResult({ state: 'updating-plugins', message: '正在安装插件…', log: text }); },
          (step) => { void writeResult({ state: 'updating-plugins', message: `插件更新阶段：${step}` }); },
        );
        try {
          const outcome = await runPluginUpdate({
            items: inPlace,
            manager: hot.manager,
            profileDir: paths.profileDir,
            requestId,
          });
          if (!outcome.ok) {
            await writeResult({
              state: 'failed',
              message: outcome.detail || '插件更新失败',
              pluginOnly: true,
              mode: outcome.mode,
              updated: outcome.updated,
              failed: outcome.failed || null,
            });
            return;
          }
          const deferredNames = deferred.map((item) => item.name);
          await writeResult({
            state: 'succeeded',
            message: deferredNames.length > 0
              ? `${outcome.detail}；另有 ${deferredNames.join('、')} 需要重启后生效，请用「一键更新并重启」`
              : outcome.detail,
            pluginOnly: true,
            mode: outcome.mode,
            updated: outcome.updated,
            restartRequired: deferredNames.length > 0 ? deferredNames : null,
            appHealthy: true,
          });
        } catch (error) {
          await writeResult({
            state: 'failed',
            message: error instanceof Error ? error.message : String(error),
            pluginOnly: true,
          }).catch(() => {});
        } finally {
          detach();
          await writer.flush().catch(() => {});
          // The plugin plan changed on disk during this run. Dropping the cache
          // here makes the next status read see the new versions immediately
          // instead of repeating the pre-update plan for one cache window.
          cache = null;
          gate.release();
          await releaseRunLock(lockPath, stamp).catch(() => {});
        }
      };
      void run();
      return { accepted: true, run: stamp, resultPath, runDir, pluginOnly: true, mode: 'hot' };
    } catch (error) {
      gate.release();
      cache = null;
      throw error;
    }
  }

  async function startUpdate(options = {}) {
    if (!gate.tryAcquire()) throw httpError('更新或回滚已在进行中', 409);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    let lockHeld = false;
    let stopLockHeartbeat = null;
    try {
      const lock = await acquireRunLock(lockPath, stamp);
      if (!lock.ok) {
        throw httpError(`已有更新进程正在运行${lock.owner?.run ? `（${lock.owner.run}）` : ''}`, 409);
      }
      lockHeld = true;
      stopLockHeartbeat = startLockHeartbeat(stamp);
      const active = await readActiveRun();
      if (active && !canReclaimActiveRun(active, lock)) {
        throw httpError('已有更新正在进行，请等待完成', 409);
      }
      const snapshot = await status(true);
      if (snapshot.compatibilityRisks.length > 0 && options.acceptIncompatible !== true) {
        throw httpError(snapshot.blockReason, 409);
      }
      if (!snapshot.updateAvailable) throw httpError('已经是最新版本，无需更新', 409);
      // A plugin-only request never installs a core, even when one is pending:
      // replacing the Desktop is exactly what the caller chose to avoid.
      const installCore = !options.only && snapshot.core.update;
      // The restarting helper reinstalls every `action: 'update'` item, so a
      // plugin-only run has to hand it a plan narrowed to the chosen packages
      // and resolved against the *installed* core, not the pending one.
      let basePlan = snapshot.plan;
      if (options.only) {
        basePlan = await buildPlan({
          profileDir: paths.profileDir,
          targetCore: snapshot.current,
          registry: config.registry || process.env.DSH_UPDATE_REGISTRY || undefined,
          ignored: await readIgnored(paths),
          githubToken: config.githubToken,
          cacheFile: join(updatesDir, 'github-cache.json'),
        });
      }
      const plan = options.only
        ? { ...basePlan, ...subsetPlanForRestart(basePlan, options.only) }
        : basePlan;
      if (options.only && plan.updates === 0) {
        throw httpError('所选插件在当前核心下没有可执行的更新', 409);
      }

      const runDir = join(updatesDir, stamp);
      const backupDir = join(runDir, 'profile-backup');
      await mkdir(backupDir, { recursive: true });
      const planPath = join(runDir, 'plan.json');
      const resultPath = join(runDir, 'result.json');
      const startedAt = new Date().toISOString();
      const writer = new SerialJsonWriter(resultPath, writeJson);
      const writeResult = (extra) => writer.write({
        startedAt,
        ...extra,
        updatedAt: new Date().toISOString(),
      });

      await writeResult({ state: 'preparing', message: '正在准备更新…' });
      await writer.flush();
      await writeJson(join(updatesDir, 'active-run.json'), {
        run: stamp,
        resultPath,
        startedAt,
      });
      cache = null;

      const prepare = async () => {
        let installer = '';
        let rollbackInstaller = '';
        let rollbackInstallerError = null;
        try {
          if (installCore) {
            if (!snapshot.core.installerUrl) throw new Error('官方 feed 没有安装包地址');
            if (!snapshot.core.sha512) throw new Error('官方 feed 没有安装包 sha512');
            installer = await downloadVerified(
              snapshot.core.installerUrl,
              join(runDir, 'installer.exe'),
              snapshot.core.sha512,
              ({ received, total, percent }) => {
                void writeResult({
                  state: 'downloading-core',
                  message: '正在下载核心安装包…',
                  received,
                  total,
                  percent,
                });
              },
            );
            const rollbackUrl = desktopInstallerUrl(snapshot.current, snapshot.core.installerUrl);
            if (rollbackUrl) {
              try {
                rollbackInstaller = await downloadRollbackVerified(
                  rollbackUrl,
                  join(runDir, 'rollback-installer.exe'),
                  ({ received, total, percent }) => {
                    void writeResult({
                      state: 'downloading-rollback',
                      message: '正在下载回滚安装包…',
                      received,
                      total,
                      percent,
                    });
                  },
                );
              } catch (error) {
                // A local/unsigned build may not have an official rollback installer.
                rollbackInstaller = '';
                rollbackInstallerError = error instanceof Error ? error.message : String(error);
              }
            } else {
              rollbackInstallerError = '无法生成当前版本的回滚安装包地址';
            }
          }

          await backupProfileConfig(paths.profileDir, backupDir);
          // Only a run that actually replaces the core owns the core rollback
          // point. Writing it unconditionally made a plugin-only run record
          // `currentBefore` as the version that was never replaced and null out
          // `rollbackInstaller`, which silently destroyed the core rollback
          // point of an earlier core update.
          const previousCoreState = installCore ? null : await readCoreState(paths);
          await writeCoreState(paths, {
            currentBefore: installCore
              ? snapshot.current
              : (previousCoreState?.currentBefore || snapshot.current),
            targetVersion: installCore
              ? plan.targetCore
              : (previousCoreState?.targetVersion || plan.targetCore),
            rollbackExe: snapshot.exe,
            rollbackInstaller: installCore
              ? (rollbackInstaller || null)
              : (previousCoreState?.rollbackInstaller || null),
            rollbackInstallerError: installCore
              ? rollbackInstallerError
              : (previousCoreState?.rollbackInstallerError || null),
            rollbackPackage: join(backupDir, 'package.json'),
            profileBackup: backupDir,
            lastRun: stamp,
            coreUpdated: installCore,
            // The age of the rollback point is the signal that decides when it
            // may be released, so it needs its own timestamp: `updatedAt` is
            // rewritten by every later run and would reset the clock. A run
            // that did not replace the core inherits the previous instant, and
            // an older record without one is stamped now so it ages from here
            // rather than being released immediately.
            rollbackCreatedAt: installCore
              ? new Date().toISOString()
              : (previousCoreState?.rollbackCreatedAt
                || new Date().toISOString()),
          });
          await writeJson(planPath, plan);
          await writeResult({ state: 'starting', message: '安装包已就绪，正在关闭 Desktop 并启动更新…' });
          await writer.flush();
          await writeLastPlan(paths, stamp, plan);
          const helper = await spawnHelper([
            '--run', stamp,
            '--exe', snapshot.exe,
            '--profile', paths.profileDir,
            '--plan', planPath,
            '--result', resultPath,
            '--pnpm', pnpmPath(paths, snapshot.exe),
            '--heartbeat', join(stateDir(paths), 'heartbeat.json'),
            '--backup', backupDir,
            '--lock', lockPath,
            '--rollback-package', join(backupDir, 'package.json'),
            '--rollback-version', snapshot.current,
            ...(installer ? ['--installer', installer] : []),
            ...(rollbackInstaller ? ['--rollback-installer', rollbackInstaller] : []),
            ...(rollbackInstallerError ? ['--rollback-installer-error', rollbackInstallerError] : []),
          ], snapshot.exe, { lockPath, run: stamp });
          stopLockHeartbeat?.();
          stopLockHeartbeat = null;
          helper.once('exit', (code) => {
            setTimeout(async () => {
              const state = await readJson(resultPath, null);
              gate.release();
              await releaseRunLock(lockPath, stamp).catch(() => {});
              if (state && TERMINAL_RUN_STATES.has(state.state)) return;
              await writeResult({
                state: 'failed',
                message: `更新助手提前退出（exit ${code ?? 'unknown'}）`,
              });
              await writer.flush().catch(() => {});
            }, 300);
          });
        } catch (error) {
          stopLockHeartbeat?.();
          stopLockHeartbeat = null;
          gate.release();
          cache = null;
          await releaseRunLock(lockPath, stamp).catch(() => {});
          await writeResult({
            state: 'failed',
            message: `更新准备失败：${error instanceof Error ? error.message : String(error)}`,
          });
          await writer.flush().catch(() => {});
        }
      };
      void prepare();
      return { accepted: true, resultPath, runDir, run: stamp };
    } catch (error) {
      stopLockHeartbeat?.();
      gate.release();
      cache = null;
      if (lockHeld) await releaseRunLock(lockPath, stamp).catch(() => {});
      throw error;
    }
  }

  async function startRollback() {
    if (!gate.tryAcquire()) throw httpError('更新或回滚已在进行中', 409);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    let lockHeld = false;
    let stopLockHeartbeat = null;
    try {
      const lock = await acquireRunLock(lockPath, stamp);
      if (!lock.ok) {
        throw httpError(`已有更新进程正在运行${lock.owner?.run ? `（${lock.owner.run}）` : ''}`, 409);
      }
      lockHeld = true;
      stopLockHeartbeat = startLockHeartbeat(stamp);
      const active = await readActiveRun();
      if (active && !canReclaimActiveRun(active, lock)) {
        throw httpError('已有更新正在进行，请等待完成', 409);
      }
      const coreState = await readCoreState(paths);
      if (!coreState) throw httpError('没有可用的回滚点', 409);
      const available = rollbackCapabilities(coreState, rollbackTtlDays(config));
      if (!available.core && !available.profile) throw httpError('回滚点文件已缺失', 409);
      const targetExe = coreState.rollbackExe || config.desktopExe || await findDesktopExe();
      if (!targetExe) throw httpError('找不到 Desktop 可执行文件', 500);

      const runDir = join(updatesDir, stamp);
      await mkdir(runDir, { recursive: true });
      const resultPath = join(runDir, 'result.json');
      const startedAt = new Date().toISOString();
      await writeJson(resultPath, { state: 'starting', message: '正在回滚…', startedAt });
      await writeJson(join(updatesDir, 'active-run.json'), { run: stamp, resultPath, startedAt });
      cache = null;
      const helper = await spawnHelper([
        '--run', stamp,
        '--exe', targetExe,
        '--profile', paths.profileDir,
        '--result', resultPath,
        '--pnpm', pnpmPath(paths, targetExe),
        '--heartbeat', join(stateDir(paths), 'heartbeat.json'),
        '--lock', lockPath,
        '--rollback-only', '1',
        ...(available.core ? [] : ['--profile-only', '1']),
        '--rollback-version', coreState.currentBefore,
        ...(available.core ? ['--rollback-installer', coreState.rollbackInstaller] : []),
        ...(coreState.rollbackPackage && existsSync(coreState.rollbackPackage)
          ? ['--rollback-package', coreState.rollbackPackage]
          : []),
        ...(coreState.profileBackup && existsSync(join(coreState.profileBackup, 'package.json'))
          ? ['--backup', coreState.profileBackup]
          : []),
      ], targetExe, { lockPath, run: stamp });
      stopLockHeartbeat?.();
      stopLockHeartbeat = null;
      helper.once('exit', (code) => {
        setTimeout(async () => {
          const state = await readJson(resultPath, null);
          gate.release();
          await releaseRunLock(lockPath, stamp).catch(() => {});
          if (state && TERMINAL_RUN_STATES.has(state.state)) return;
          await writeJson(resultPath, {
            ...state,
            state: 'failed',
            message: `回滚助手提前退出（exit ${code ?? 'unknown'}）`,
            updatedAt: new Date().toISOString(),
          }).catch(() => {});
        }, 300);
      });
      return { accepted: true, resultPath, runDir, run: stamp };
    } catch (error) {
      stopLockHeartbeat?.();
      gate.release();
      cache = null;
      if (lockHeld) await releaseRunLock(lockPath, stamp).catch(() => {});
      throw error;
    }
  }

  function authorize(request, response, options = {}) {
    if (!isAuthorizedRequest(request, token, options)) {
      send(response, 403, { error: 'forbidden' });
      return false;
    }
    return true;
  }

  const routes = [
    ...['/dsh-update', '/dsh-update/'].map((path) => ({
      kind: 'exact',
      path,
      handler: async (request, response) => {
        if (request.method !== 'GET') return send(response, 405, { error: 'method not allowed' });
        if (!authorize(request, response, { requireToken: false })) return;
        const template = await readFile(PAGE, 'utf8');
        send(
          response,
          200,
          template.replaceAll('__DSH_UPDATE_TOKEN__', token),
          'text/html; charset=utf-8',
          {
            'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'",
          },
        );
      },
    })),
    {
      kind: 'exact',
      path: '/dsh-update/api/status',
      handler: async (request, response) => {
        if (request.method !== 'GET') return send(response, 405, { error: 'method not allowed' });
        if (!authorize(request, response)) return;
        try {
          send(response, 200, await status(false));
        } catch (error) {
          send(response, 500, { error: error instanceof Error ? error.message : String(error) });
        }
      },
    },
    {
      kind: 'exact',
      path: '/dsh-update/api/history',
      handler: async (request, response) => {
        if (request.method !== 'GET') return send(response, 405, { error: 'method not allowed' });
        if (!authorize(request, response)) return;
        try {
          send(response, 200, {
            history: await listHistory(paths, 30),
            lastPlan: await readLastPlan(paths),
            coreState: await readCoreState(paths),
          });
        } catch (error) {
          send(response, 500, { error: error instanceof Error ? error.message : String(error) });
        }
      },
    },
    {
      kind: 'exact',
      path: '/dsh-update/api/ignore',
      handler: async (request, response) => {
        if (request.method !== 'POST') return send(response, 405, { error: 'method not allowed' });
        if (!authorize(request, response)) return;
        try {
          const body = await readBody(request);
          if (!safePackageName(body.name)) return send(response, 400, { error: 'valid package name required' });
          if (body.clear === true) await setIgnored(paths, body.name, null);
          else if (typeof body.version === 'string' && body.version) await setIgnored(paths, body.name, body.version);
          else return send(response, 400, { error: 'version required' });
          cache = null;
          send(response, 200, await status(true));
        } catch (error) {
          send(response, error?.status || 500, { error: error instanceof Error ? error.message : String(error) });
        }
      },
    },
    {
      kind: 'exact',
      path: '/dsh-update/api/update',
      handler: async (request, response) => {
        if (request.method !== 'POST') return send(response, 405, { error: 'method not allowed' });
        if (!authorize(request, response)) return;
        try {
          const body = await readBody(request);
          if (body.confirm !== true) return send(response, 422, { error: 'confirmation required' });
          send(response, 202, await startUpdate({
            acceptIncompatible: body.acceptIncompatible === true,
          }));
        } catch (error) {
          send(response, error?.status || 500, {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      },
    },
    {
      kind: 'exact',
      path: '/dsh-update/api/plugins/update',
      handler: async (request, response) => {
        if (request.method !== 'POST') return send(response, 405, { error: 'method not allowed' });
        if (!authorize(request, response)) return;
        try {
          const body = await readBody(request);
          if (body.confirm !== true) return send(response, 422, { error: 'confirmation required' });
          const names = Array.isArray(body.names) ? body.names : undefined;
          if (names !== undefined && names.some((name) => !safePackageName(name))) {
            return send(response, 400, { error: 'valid package names required' });
          }
          send(response, 202, await startPluginUpdate({ names }));
        } catch (error) {
          send(response, error?.status || 500, {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      },
    },
    {
      kind: 'exact',
      path: '/dsh-update/api/rollback',
      handler: async (request, response) => {
        if (request.method !== 'POST') return send(response, 405, { error: 'method not allowed' });
        if (!authorize(request, response)) return;
        try {
          const body = await readBody(request);
          if (body.confirm !== true) return send(response, 422, { error: 'confirmation required' });
          send(response, 202, await startRollback());
        } catch (error) {
          send(response, error?.status || 500, {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      },
    },
    {
      kind: 'exact',
      path: '/dsh-update/api/result',
      handler: async (request, response) => {
        if (request.method !== 'GET') return send(response, 405, { error: 'method not allowed' });
        if (!authorize(request, response)) return;
        const run = new URL(request.url, 'http://localhost').searchParams.get('run');
        if (!validRunId(run)) return send(response, 400, { error: 'invalid run id' });
        try {
          send(response, 200, JSON.parse(await readFile(join(updatesDir, run, 'result.json'), 'utf8')));
        } catch {
          send(response, 404, { error: 'result not found' });
        }
      },
    },
  ];

  const hours = Number(config.autoCheckHours ?? 6);
  let initialTimer = null;
  const tick = async () => {
    const snapshot = await status(true);
    if (
      config.autoApply === true
      && snapshot.updateAvailable
      && !snapshot.running
      && (snapshot.compatibilityRisks || []).length === 0
      && (snapshot.sourceWarnings || []).length === 0
    ) {
      await startUpdate();
    }
  };
  if (Number.isFinite(hours) && hours > 0) {
    initialTimer = setTimeout(() => { tick().catch(() => {}); }, 15_000);
    initialTimer.unref?.();
    const timer = setInterval(() => { tick().catch(() => {}); }, Math.max(1, hours) * 3_600_000);
    timer.unref?.();
    const disposers = routes.map((route) => webServer.register(route));
    return [...disposers, () => {
      clearInterval(timer);
      if (initialTimer) clearTimeout(initialTimer);
    }];
  }
  return routes.map((route) => webServer.register(route));
}

export async function apply(ctx, config = {}) {
  const paths = defaultPaths(config);
  const active = await readJson(join(stateDir(paths), 'active-run.json'), null).catch(() => null);
  const heartbeat = {
    pid: process.pid,
    version: PLUGIN_VERSION,
    state: 'loaded',
    run: active?.run || null,
  };
  await writeHeartbeat(paths, heartbeat).catch(() => {});
  const settleTimer = setTimeout(() => {
    void writeHeartbeat(paths, { ...heartbeat, state: 'settled' }).catch(() => {});
  }, 10_000);
  settleTimer.unref?.();
  // The recycle bin runs after the settle window, not before it: releasing a
  // rollback point requires the `settled` heartbeat as proof of stability, and
  // a cleanup timer that fires first could never see it.
  const cleanupDelayMs = 15_000;
  const cleanupRetryMs = 30_000;
  const cleanupMaxRetries = 6;
  const runCleanup = async (attempt = 0) => {
    try {
      const stored = await readCoreState(paths);
      const heartbeatNow = await readHeartbeat(paths).catch(() => null);
      // Releasing a rollback point is only allowed once this very process is
      // settled and running: that is the evidence the updated app is stable.
      const appHealthy = heartbeatNow?.state === 'settled'
        && heartbeatNow?.pid === process.pid
        && heartbeatNow?.version === PLUGIN_VERSION;
      const ttlDays = rollbackTtlDays(config);

      // Records written before the recycle bin existed carry no creation
      // time. Stamping them now starts their clock here instead of releasing
      // a rollback point the moment this feature first runs.
      let coreState = stored;
      if (coreState && !coreState.rollbackCreatedAt && coreState.rollbackInstaller) {
        coreState = { ...coreState, rollbackCreatedAt: new Date().toISOString(), rollbackTtlDays: ttlDays };
        await writeCoreState(paths, coreState).catch(() => {});
      }

      const report = await pruneUpdateArtifacts(paths.updatesDir, {
        coreState,
        appHealthy,
        rollbackTtlDays: ttlDays,
        // The recycle bin is on by default: a matured, healthy rollback point
        // is released on its own. `pruneOldArtifacts: false` turns every
        // deletion off again for users who want to inspect first.
        dryRun: config.pruneOldArtifacts === false,
      });
      await writeJson(join(paths.updatesDir, 'cleanup-report.json'), {
        ...report,
        updatedAt: new Date().toISOString(),
      });

      // A freshly restarted Desktop fires this timer while the update helper is
      // still holding its lock for the startup-log watch. Skipping forever left
      // old artifacts behind until some later manual start; retry after the
      // helper has finished.
      if ((report.skipped === 'active-lock' || report.skipped === 'active-run') && attempt < cleanupMaxRetries) {
        const retry = setTimeout(() => { void runCleanup(attempt + 1); }, cleanupRetryMs);
        retry.unref?.();
        return;
      }

      // Once the core point has been released, clear the installer path that
      // now names a deleted file. Only the core fields: the profile backup is
      // refreshed by every run and stays valid for its own rollback.
      if (report.rollbackPoint?.released === true && coreState?.rollbackInstaller) {
        await writeCoreState(paths, { ...coreState, rollbackInstaller: null }).catch(() => {});
      }
    } catch {
      // Cleanup is best-effort and must never block plugin startup.
    }
  };
  const cleanupTimer = setTimeout(() => { void runCleanup(0); }, cleanupDelayMs);
  cleanupTimer.unref?.();
  ctx.inject(['webServer'], (host) => {
    host.effect(() => {
      // The plugin manager and HMR are what make a plugin update possible
      // without restarting; resolve them from this context, never from config.
      const disposers = mountRoutes(host.webServer, { ...config, ctx });
      return () => { for (const dispose of disposers) dispose(); };
    }, 'dsh-update-core-plugin: routes');
  });
}
