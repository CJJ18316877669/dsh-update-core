# Changelog

All notable changes are documented here. This project follows Semantic Versioning.

## [0.3.35] - 2026-12-26

### Fixed — the restarted Desktop often stayed behind other windows

DSH raises its own main window (`window.moveTop()` + `window.focus()`) when the
app is launched with `--updated`. The NSIS installer passes that flag to the
auto-started instance, but the update helper closed that instance and relaunched
the exe with no arguments, discarding the app's own foreground handoff.

- `launchDesktop()` and the supervisor's crash-relaunch path now spawn the
  Desktop with `--updated`, so DSH raises its window itself once the workspace
  is entered.
- Window activation no longer treats a `SetForegroundWindow` call (or a
  PowerShell exit code) as proof that the window is foreground. The new shared
  `window-focus.mjs` verifies `GetForegroundWindow()` against the target
  window, retries, and falls back to the thread-input/top-most/SwitchToThisWindow
  sequence when the first request is ignored.
- The helper and supervisor share that implementation instead of carrying two
  slightly different copies (the supervisor's copy also ignored the API result).
- The update result records `foreground` and `foregroundDetail` for diagnosis.

### Fixed — post-update cleanup was skipped while the helper held the run lock

After a restart the cleanup timer fires while the helper is still watching the
startup log with the update lock held, so `pruneUpdateArtifacts()` returned
`active-lock` and never ran again. Cleanup now retries a bounded number of times
after an active lock or active run instead of skipping the rest of the session.

### Tests

- `--updated` launch arguments for helper and supervisor, the shared activation
  script's foreground verification and fallbacks, and missing-exe handling;
  **246/246** pass.

## [0.3.34] - 2026-12-18

### Fixed — the core rollback installer was downloaded from a 404 URL

`desktopInstallerUrl()` built `/bin/win-x64/deepseek-harness-<version>-win-x64.exe`,
but the official feed publishes installers under `/bin/win-x64/stable/`. The
rollback download failed on every core update and the error was swallowed, so a
failed core install had no way back and reported `no-rollback-installer`.

- The rollback URL now reuses the directory of the feed's own installer URL
  (falling back to the `/stable/` path) and the download failure is recorded in
  `core-state.json` and passed to the helper for the failure result.

### Fixed — a Desktop relaunched during a core install broke the installer swap

The NSIS installer extracts the new release to `<installDir>.new-<guid>` and
then swaps directories. An old Desktop started while it extracts holds the old
files open and makes the swap fail, leaving the staging directory behind.

- The helper watches for Desktop processes while the installer runs, closes any
  instance that appears, and retries the installer once when a relaunch
  interrupted it.
- Staging directories created by the failed run are removed.
- When the installer fails but the executable still reports the previous
  version, the core is treated as unchanged instead of claiming a rollback
  failed, and the original installer error (with its exit code) is kept in the
  result.

### Fixed — failed runs kept their downloaded installer

The retention pass exempted the newest run from artifact cleanup, so a failed
run's 300+ MB `installer.exe` stayed forever. The newest run's rollback files
are already protected by the core state; unreferenced installers are now
released like every other run's.

### Tests

- Rollback URL (including the feed-directory template), failure-cause message,
  unchanged-core detection, staging-directory cleanup and the source contracts
  for the rollback download path; **245/245** pass.

## [0.3.33] - 2026-12-13

### Fixed — every `0.2.x` plugin looked compatible with a `0.3` core

The vendored semver built range upper bounds as `<X.Y.Z` instead of `<X.Y.Z-0`.
`0.3.0-rc.1` sorts *below* `0.3.0`, so it fell inside ranges that explicitly
exclude `0.3.x`: `^0.2.0`, `~0.2.0` and `0.2.x` all accepted it. A real core
upgrade to `0.3.0-rc.1` therefore went ahead while two installed plugins declared
`0.2`-only peers, and dsh refused both afterwards.

Verified against the semver 7.8.6 that dsh itself runs: **38,448 range/version
pairs across both `includePrerelease` modes now agree, zero mismatches.**

- Upper bounds carry `-0`, so a prerelease of the next version is excluded.
- Prerelease identifiers are compared numerically regardless of whether an
  identifier arrived as `0` or `"0"`; the old code returned `-1` for two equal
  identifiers, which broke `<=`/`=` on `-0` bounds.
- `includePrerelease` now defaults to false, as in standard semver.
- With `includePrerelease`, the lower bound is relaxed to `-0` only for x-ranges
  (`1`, `1.2`, `0.2.x`). A full `^0.2.0` keeps `>=0.2.0 <0.3.0-0`, matching dsh:
  it accepts `0.2.2-rc.5` but not `0.2.0-rc.1`.
- `src/semver.mjs` (the library copy) had the same defect and is now identical to
  the vendored one.

Cross-checked against dsh 0.3.0-rc.1: the updater now classifies all 16 installed
bundles exactly as the host does (previously 2 disagreed).

### Tests

- Added the boundary cases, the identifier-typing regression, the
  `includePrerelease` default, and the two real manifests dsh refused;
  **240/240** pass.

## [0.3.32] - 2026-12-12

Second audit pass, focused on concurrency and state integrity. Each item was
reproduced before being fixed.

### Fixed — two updates could run at once

- Reclaiming a stale lock used an unconditional `unlink`. Two acquirers that both
  judged the same lock reclaimable could each delete the other's freshly created
  lock and both report success, running two updates against one profile. Removal
  is now a `rename` (atomic), so exactly one contender wins and the other retries.
- A lock whose owner is provably alive is no longer stolen just because it is older
  than the TTL. A slow install can outlive three minutes, and taking the lock
  mid-install is worse than waiting.
- A pid recorded as a string — hand-edited lock, or an older writer — is now read
  as a pid instead of being treated as unattributable, which had marked a live
  owner's lock orphaned.
- `releaseRunLock()` without a run id deleted whichever lock was present. It now
  refuses unless the caller names a run that matches the recorded owner.
- `open(..., 'wx')` returning `EPERM`/`EBUSY` (Windows, while a lock is being
  deleted) crashed the updater instead of counting as contention.
- A lock file holding `..` as its run name made `hasTerminalResult()` read a
  `result.json` outside the updates directory.

### Fixed — state could be written and then unreadable

- `writeCoreState()` spread the caller's fields after `schema: 1`, so `{schema: 7}`
  — or `{schema: undefined}`, which JSON drops — produced a record
  `readCoreState()` rejects. The constant now comes last.
- Concurrent ignore toggles performed overlapping read-modify-write cycles and
  silently lost records (six concurrent writes left one entry). They are serialised
  now, and a failed toggle no longer blocks later ones.
- `readJson()` swallowed every error, so a truncated file was reported as "empty"
  and then overwritten by the next write. A missed file is still "empty", but a
  corrupt one is set aside as `<name>.corrupt-<ts>` first, and a permission or IO
  error now surfaces instead of authorising an overwrite.

### Fixed — the recycle bin could destroy rollback points

- A **dry run** reported `released: true` while deleting nothing. The caller clears
  `rollbackInstaller` on that signal, so `pruneOldArtifacts: false` — the setting
  documented as "just report first" — permanently disabled the core rollback while
  leaving the 280 MB installer on disk. `released` now also requires a real run.
- When the core point expired, the preserved profile backup fell back to "newest
  run". The newest run is often a hot update or a rollback, neither of which writes
  a `profile-backup`, so the fallback protected an empty directory and deleted the
  backup `core-state.json` actually references — the only restore point for "roll
  back the plugins". It now resolves from the original state and verifies the file
  exists before falling back.
- `confined()` let paths outside the updates root through: `path.relative` returns
  an **absolute** path across drives and for UNC shares, so a `D:\payload` entry in
  the (user-editable) state file was deleted as if it were inside the root.
- `rollbackTtlDays: null` or `''` became `0` through `Number()`, and 0 means "keep
  forever" — an unset value silently disabled the recycle bin.
- The status API asked for expiry without passing `appHealthy`, so `coreExpired`
  was always false there and the page never showed that a point had been released.

### Fixed — partial results were reported as whole ones

- A hot run with a non-hot item reported `ok: true` for packages it never
  installed. It now reports `partial`, lists what did change, and names what still
  needs the restarting transport; the caller already handles the deferred set.
- A failed post-update verification reported `updated: []`, erasing the packages
  that really had been replaced on disk.
- A non-array `names` field widened to "update every pending plugin" instead of
  being refused; selection also read only `to`, so an item carrying just `version`
  was unselectable.
- `SerialJsonWriter.flush()` consumed the stored error, so a second concurrent
  flush reported success for a write that never landed; a throwing `onError` also
  poisoned the queue and silently skipped every later write.

### Fixed — the relaunch is accepted when the app is up under another pid

- Requiring our own pid rejected the single-instance handoff (NSIS auto-start, or
  another instance already holding the lock) as "launch exited immediately" and
  rolled back an install that had worked. The wait now accepts a live instance of
  the same executable and records `adopted: true`.

### Tests

- Added coverage for lock reclamation races, live-owner protection, string pids,
  release attribution, serialised ignore toggles, schema-immune state writes,
  corrupt-file salvage, dry-run reporting, profile-backup preservation, out-of-root
  deletion, and writer error propagation; **233/233** pass.

## [0.3.31] - 2026-12-11

### Fixed — the relaunched window stayed behind other applications

- The relaunch spawned the Desktop with `windowsHide: true`. That flag sets
  `SW_HIDE` in `STARTUPINFO`, and the relaunched app can inherit it so its main
  window opens hidden or never activates. The app launch no longer sets it;
  console children (`taskkill`, `powershell`, pnpm) still hide their own windows.
- A process started by the background helper or supervisor has no foreground
  rights, so Windows opened its window behind whatever was active. Both paths now
  call `ShowWindowAsync(SW_RESTORE)` + `SetForegroundWindow` on the app's window
  once it has settled. Best effort: a host that refuses the call does not fail an
  otherwise successful update. The activation is attempted as soon as the settled
  heartbeat arrives, not after the startup-log watch, which can take tens of
  seconds during which the window sat in the background.

### Fixed — core expiry destroyed the plugin rollback point

- When a core rollback point matured, the cleanup set its state to null, which
  also stopped preserving `profile-backup`. Every profile backup was then deleted,
  including the newest one — the live rollback point for "roll back the plugins" —
  so that action broke for a reason unrelated to the core. The newest run's
  profile backup is now always preserved (it is ~126 KB of profile config), while
  every expired installer is still reclaimed.
- `core-state.json` kept a `rollbackInstaller` path naming the deleted file after
  a release. The released field is now cleared so the state file does not describe
  a rollback point that no longer exists.

### Tests

- Added coverage for the app launch never using `windowsHide`, foreground
  activation degrading safely, and core expiry keeping the current profile
  backup; **218/218** pass.

## [0.3.30] - 2026-12-09

A full source audit. Every item below was reproduced against the shipped code
before being fixed.

### Fixed — the updater could produce an uninstallable spec

- A `file:` / `link:` install was offered an in-place update whose target was the
  old path with `#<ref>` appended (`file:.../dir#v0.3.30`). pnpm rejects that, so
  the run failed after the core installer step. Local installs now report
  `local-source-manual-update` and the newer version as `candidateVersion`: the
  page can say an update exists, and the plan never hands the helper a spec it
  cannot install.
- A release asset whose file name did not belong to the package fell back to the
  same ref-appending, producing a URL that still pointed at the OLD asset. It is
  now `release-asset-mismatch` and no target is produced.
- `withGitRef()` rebuilt the fragment from `path:` parameters only, dropping any
  other parameter and reordering the rest. It now substitutes the ref in place.

### Fixed — compatibility misjudgements

- `resolvePluginVersions()` projected a registry candidate's manifest to
  `{engines, peerDependencies}`, dropping `dsh`. The two author-declared
  fallbacks therefore never applied on the registry channel, and a plugin that
  declares only `dsh.engines.dsh` stayed "unverified" forever.
- A malformed **author** field (`dsh.compatibility.dsh: 'workspace:^'`) was
  counted as a core-update blocker, contradicting the documented rule that author
  fields can only turn "unknown" into a verdict. Blockers now require a
  host-enforced source (`engines.dsh`, `peerDependencies`) for `invalid`, while
  `incompatible` still blocks from any source.
- An unreadable installed version made `currentVersion` empty, which made every
  comparison false and surfaced `already-current`. It is now reported as
  `unknown-installed-version` with the recorded spec as `from`.

### Fixed — the update could hang or lie about success

- `waitDesktopRunning()` accepted `launchedAt` and never used it: any live process
  of the executable satisfied the wait. A leftover instance, or NSIS auto-start
  racing the launch, could therefore report a healthy restart while the process
  this helper spawned had already exited. The pid returned by `launchDesktop()`
  is now required.
- `run()`'s timeout path required both `treeKilled` **and** `childClosed`, so a
  grandchild holding the stdout pipe left the promise pending forever. The tree
  kill now starts a bounded grace timer that resolves regardless.
- The supervisor waited for the helper's `close` with no deadline while its lock
  heartbeat kept the run lock fresh, so a hung helper blocked every future update
  indefinitely. It now has a 30-minute ceiling and kills the child.
- After the startup-log watch (which can take tens of seconds) the app's liveness
  was not re-checked, so a crash after `settled` was reported as a healthy update.
- A rollback restore treated the presence of `package-lock.json` as a usable pnpm
  lockfile and retried with `--frozen-lockfile`, so the restore failed on a
  profile that had no pnpm lock at all — exactly when a rollback matters.

### Fixed — lock and UI

- An empty or corrupt lock file (crash between create and write) read as
  `active` while `orphaned` stayed false, blocking updates for the whole TTL with
  no way to reclaim. An unattributable lock is now orphaned.
- `releaseRunLock()` deleted a lock whose owner it could not read, which could
  remove another run's lock. It now declines and leaves reclamation to the TTL.
- The "update all plugins" button was disabled whenever HMR was unavailable, even
  though the backend supports updating plugins through the restart path and the
  confirmation dialog already explains that. It is now disabled only for an empty
  queue or a busy updater.
- The "current version incompatible" tag is now driven by `plan.blockers`, so a
  malformed author field no longer labels a working plugin as incompatible.

### Fixed — documentation drift

- README version header (0.3.17), test counts (200 / 162), history depth (30),
  rollback button labels, and the claim that local installs self-update all
  disagreed with the code; `SECURITY.md` still described `pruneOldArtifacts` as
  report-only-by-default when it prunes by default.

### Tests

- Added release-asset mismatch, uninstallable local source, unknown installed
  version, author-field blocker scoping, fragment-parameter preservation,
  unreadable/corrupt lock ownership, lock release safety, and launch-pid
  coverage; **215/215** pass.

## [0.3.29] - 2026-12-08

### Notes

- Version-only release. DSH's plugin manager renders its own **更新到 x.y.z**
  button in the top-right of a plugin's detail page, but only for packages
  sourced from a registry (`pkg.update === 'registry'`). Local `file:` and
  `link:` installs are excluded by design — the manager reports them as
  "uninstall and reinstall to update". Publishing this release is what makes that
  native button appear for 0.3.28 installs, so it exercises a path the plugin no
  longer needs to implement itself.

## [0.3.28] - 2026-12-08

### Added

- The plugin is published on npm as `dsh-update-core-plugin`, so DSH's
  **添加插件** dialog accepts the bare package name. A registry install records an
  ordinary version dependency (`"dsh-update-core-plugin": "0.3.28"`), which is the
  most robust self-update form: no Git URL and no release-asset URL is involved.

### Fixed

- The plugin declared **no version contract at all** — no `engines.dsh`, no peer
  ranges — so `compat()` returned `no-version-contract`, every candidate was
  unverified, and the conservative planner refused to update it. A registry
  install could therefore never update itself. Added `engines.dsh: ">=0.2.0"`
  and the optional `@deepseek-ai/dsh-client-ui-slots` peer, and a test asserts
  the manifest keeps a usable contract.

### Notes

- npm's staged publishing created a `0.0.0-stage` placeholder when the name was
  first claimed; the real version is now `latest`, and the placeholder is inert.

## [0.3.27] - 2026-12-08

### Added

- The plugin is publishable to npm, so DSH's **添加插件** dialog accepts the plain
  package name `dsh-update-core-plugin` — no path, tarball or Git URL. The
  manifest dropped `private`, gained `publishConfig` (`access: public`,
  `registry: https://registry.npmjs.org`), `homepage`, `bugs` and `keywords`, and
  `docs/NPMPUBLISH.md` documents the release steps. Publishing itself needs the
  account owner's `npm login`; the repository only prepares the package.

### Fixed

- A registry update reported `to` but not `version`. The helper reads `version`
  while the settings page reads `to`, so an item taken from the registry had no
  resolved version and the plan row rendered incompletely. Both fields are now
  set, and a regression test pins it.

### Tests

- Added registry-install resolution coverage, including that a deprecated higher
  version is skipped; **205/205** pass.

## [0.3.26] - 2026-12-07

### Added

- A plugin installed from a GitHub **release asset** can update itself. A
  release tarball records no repository, so the asset URL is read as the update
  channel: `updateSourceOf()` derives `<owner>/<repo>` from it, and the target is
  the same asset under the new tag with the new file name. A file whose name does
  not belong to this package is never used, so a sibling artifact in the same
  release cannot be installed under this package's name.

### Fixed

- The release-asset matcher read the owner and repository path segments in the
  wrong order, so a rewritten URL pointed at `/<file>` instead of
  `/<owner>/<repo>/...` and would not have downloaded.

### Changed

- README no longer recommends installing from a Git spec. `pnpm` ignores the
  `&path:` fragment that DSH uses to recognise a monorepo package, so
  `dsh plugin add 'git+…#<commit>&path:plugin'` installs the repository **root**
  and records the library as a dependency (observed as `declares no dsh.bundle`).
  The working entry points are a local directory, a local `.tgz`, or the release
  asset URL.

### Tests

- Added release-asset rewrite and wrong-package refusal coverage; **204/204** pass.

## [0.3.25] - 2026-12-07

### Fixed

- A Git-sourced update lost the package directory of a monorepo. `withGitRef()`
  rebuilt the spec from everything before `#` plus the new ref, so
  `git+<url>#<commit>&path:plugin` became `git+<url>#v0.3.25`. pnpm reads
  `<url>#<ref>&path:<dir>`, so the installed package would have been the
  repository root — here the library, not the plugin — and the update would
  have replaced the plugin with a different package. The ref is now substituted
  while every other fragment parameter is preserved in order.

### Tests

- Added monorepo Git-ref pinning and plain Git-spec regression coverage;
  **202/202** pass.

## [0.3.24] - 2026-12-07

### Added

- The plugin can update itself. `plugin/package.json` now declares its
  `repository` (with `directory: "plugin"`), and the planner reads that field for
  a `file:` or `link:` install, which otherwise has no release channel. Such an
  install is resolved against the repository's release tags instead of always
  being reported as `non-registry-source`.
- `resolveGithubVersions()` accepts a subdirectory and reads
  `<dir>/package.json` from each tag. In this monorepo the root manifest is the
  library and declares no bundle, so reading the root never matched the package
  name and the plugin looked like it had no releases at all.
- README documents the three install entry points the "add plugin" dialog
  accepts, and why a bare repository URL or a tag-based Git spec cannot
  self-update.

### Changed

- `updateSourceOf()` is exported: it derives `{repo, directory}` from a Git spec
  or, for a local install, from the manifest's `repository` field. A manifest
  that names no repository still yields no source, so a truly local plugin is
  never guessed at.

### Tests

- Added install-spec acceptance coverage and self-update resolution tests
  (file:-to-repository, subdirectory identity, library-vs-plugin, unreachable
  repository); **200/200** pass.

## [0.3.23] - 2026-12-07

### Added

- The core rollback point now lives in a recycle bin. A point older than
  `rollbackTtlDays` (default 3) whose application is confirmed stable is released
  automatically: its `rollback-installer.exe` (~280 MB) and `profile-backup` are
  deleted, while `result.json`, `plan.json` and the logs stay so the update
  history is unaffected. Set `rollbackTtlDays: 0` to keep points forever.
- Releasing requires **both** an expired point and a `settled` heartbeat from the
  running process. "The update finished" is not evidence of stability, so a point
  whose app has not proven itself is never deleted.
- The settings page shows how long the point remains available
  ("N 天后自动清空回收站").

### Fixed

- The rollback point had no creation timestamp: only `updatedAt`, which every
  later run rewrites, so an age-based rule could never fire. `rollbackCreatedAt`
  is now recorded when a core is replaced and carried over by runs that do not.
  Records written before this release are stamped once, so the feature starts
  counting from its first run instead of releasing a point immediately.
- The cleanup timer fired at 5 s while the `settled` heartbeat is written at
  10 s, so the health evidence the recycle bin depends on could never be seen.
  Cleanup now runs at 15 s; a regression test pins the ordering.
- Cleanup was dry-run unless `pruneOldArtifacts` was explicitly `true`, which made
  the documented behaviour the opposite of the default. It now prunes by default
  and only reports when set to `false`.

### Tests

- Added recycle-bin expiry, boundary, disabled-TTL, legacy-record and timer-order
  coverage; **196/196** pass.

## [0.3.22] - 2026-12-07

### Fixed

- A finished update could leave the Desktop closed even though the run reported
  success. The Desktop is single-instance and starts several processes from one
  executable, but only the window owner has a main window: `CloseMainWindow()`
  reached 1 of 6 processes on a real profile, the rest survived, and the next
  launch handed its request to the surviving instance and exited at once. `spawn`
  still resolves in that case, so the updater believed it had relaunched the app
  while nothing new was running. `closeDesktop()` now always follows the graceful
  attempt with a per-pid forced pass, re-enumerates to catch helpers re-spawned
  mid-close, and waits for the whole set to disappear.
- The relaunch is no longer trusted on spawn alone. `waitDesktopRunning()` polls
  for a live process before the heartbeat check and reports
  `launch-exited-immediately` when none appears, so a swallowed relaunch fails the
  run instead of recording `appHealthy: true`.
- An instance started during the plugin install now triggers an explicit close
  and relaunch, and the stage message says so, instead of being silently inherited
  by the final verification.

### Changed

- `desktopProcesses()` returns `{ok: false}` when `--exe` is absent or empty
  instead of throwing from inside the query helper; a missing executable reads as
  "cannot enumerate", which the callers already handle.

### Tests

- Added a relaunch-without-a-process and a forced-close contract test; **191/191**
  pass.

## [0.3.21] - 2026-12-07

### Changed

- The Desktop plugin now shares the project's version number. Until v0.3.20 it
  tracked its own `0.2.x` line (`v0.3.19` shipped plugin `0.2.18`, `v0.3.20` shipped
  plugin `0.2.19`), which made the version shown in the plugin manager disagree with
  the release tag and looked like a failed install. From this release the tag, the
  root package and `plugin/package.json` all read `0.3.21`, and the plugin asset is
  `dsh-update-core-plugin-0.3.21.tgz`.
- `plugin/lib/version.mjs` carries the same number; `test/plugin-api-security.test.mjs`
  pins it to `plugin/package.json`, so a future bump must update both.
- `RELEASE.md` records the lockstep rule and the pre-0.3.21 history.

### Compatibility

- No behaviour change. The plugin source is identical to 0.2.19 except for the
  version string, so a profile already on 0.2.19 gains nothing by upgrading beyond
  the version alignment.

### Tests

- **189/189** pass.

## [0.3.20] - 2026-12-07

### Fixed

- The settings page no longer guesses its theme from `prefers-color-scheme`. The page is served as a full document in an `iframe`, so it could not see the host's `--dsw-alias-*` tokens or the `body[data-ds-dark-theme]` attribute: choosing the dark theme left the page white, and a skin-center skin was ignored entirely. The client module now resolves the active theme on the host document and posts the tokens into the frame, re-sending on `load` and on any `data-ds-dark-theme`, `style` or `class` change to `<body>`, so theme switches and skin overrides apply live. `prefers-color-scheme` remains only as the fallback for a frame that never receives the bridge.
- Tokens cross the frame under their original `--dsw-*` names. An earlier revision renamed them into page-local variables, which split a surface from the label sitting on it and produced white-on-white in the dark theme.
- The page's log block (`<pre>`) inverted in the dark theme; it now derives both its surface and its text from the page background, and its text/background contrast measures 20.1:1.
- The disabled primary button used a light fill with a light label; it now dims by opacity instead of changing colour, so it stays legible in both themes.

### Changed

- `confirm()` is replaced with a native `<dialog>`: real Esc handling, a focus trap, an inert background, and `@starting-style` entrance/exit. Focus is returned to the triggering control explicitly, because the browser only restores it for genuine user activation.
- Motion follows one reducing curve plus one accelerating exit at 65% of the entrance duration. Press feedback is `scale(0.97)` in 90 ms and animates no layout property.
- The plugin and history tables render a skeleton that is pixel-identical in height to the loaded rows (measured delta `0px`, previously `165px`), so loading no longer shifts the page.
- Progress uses a determinate bar when the run reports a percentage and an indeterminate sweep otherwise, instead of drawing a fixed 35% that is not a measurement.
- Empty and error states name the cause and offer the next action instead of showing a bare "暂无数据" or "暂无记录".
- `prefers-reduced-motion: reduce` now removes transform, scale and looping animation while keeping the opacity transitions, rather than collapsing durations to `0.01ms`.

### Added

- `scripts/preview-page.mjs` serves the real page template with a stubbed API (`?theme=dark|light|none`, `?state=default|empty|error|running|skeleton`) so layout, theming and motion can be reviewed without installing.

### Tests

- **189/189** pass. The page-contract test still parses the inline script and asserts the token placeholder.

## [0.3.19] - 2026-12-06

### Added

- Plugin-only updates. Each plugin row gained **更新此项**, the toolbar gained **只更新全部插件**, and both call the new `POST /dsh-update/api/plugins/update` with optional `names`. The request is always intersected with the current plan on the server, so a stale page cannot install a version the last check did not approve.
- Registry plugins are now replaced inside the running process through the `pluginManager` service: the Desktop is never closed, HMR swaps the module, and the user keeps their editing state. Verified on a live profile — `dsh-context`, `@mars-sea/dsh-commandcode-provider` and `dsh-connect-workbuddy` each updated from the settings page with no restart.
- A plugin-only run never installs a core, and Git or `file:` packages (or a profile without HMR) are handed to the restarting helper with a plan narrowed to the chosen packages and resolved against the **installed** core.
- The page shows which contract each compatibility verdict came from, and the plan reports `pluginUpdate` capability so the buttons explain why they are unavailable.

### Fixed

- A run that did not replace the core still wrote `core-state.json`, recording `currentBefore` as the version that was never replaced and nulling `rollbackInstaller`. A plugin-only update therefore destroyed the core rollback point recorded by an earlier core update; the point on this machine survived the three verification runs after the fix. `core-state.json` is now written only by a run that installs the core.
- The status cache was not invalidated when a hot run finished, so the page repeated the pre-update plan for one cache window and still showed the old installed version. The cache is now dropped when the run settles.
- A pending core release no longer makes a plugin-only request impossible: the restarting branch rebuilds the plan against the installed core instead of refusing.
- An unreachable or unpublished core feed no longer hides every plugin update; the feed error is reported separately as `coreError`.

### Tests

- Added hot-update, plugin-only transport and page-contract coverage, plus source-level regression tests pinning the core-state and cache rules; **189/189** pass.

## [0.3.18] - 2026-12-06

### Added

- The compatibility gate now also reads author-declared fields when the running host has no version contract of its own. An own `dsh.engines.dsh` SemVer range is read with the same strictness as top-level `engines.dsh`, and `dsh.compatibility.dshReleases` is read as a release map whose keys name one release or, when ending in `+`, that release and every later one; the highest matching key wins. `dsh.compatibility.dsh` is the last resort when the map misses. None of these fields is read by DSH itself today, so a verdict from them cannot contradict the host: it can only turn `unknown` into a real answer.
- The plan reports the contract each verdict came from (`engines.dsh`, `peerDependencies`, `dsh.engines.dsh` or `dsh.compatibility`) plus the matched range, and the settings page shows both next to every plugin. Four plugins that were previously "unverified" on the reference profile — including `dsh-boot-animation`, which declares `dsh.engines.dsh` and no top-level `engines.dsh` — now resolve to a real verdict.

### Changed

- The host's own verdict still wins unconditionally. `engines.dsh` and `@deepseek-ai/dsh*` peers decide alone and are never widened by an author declaration, because `@deepseek-ai/dsh-app-boot` enforces exactly those and skips a bundle it rejects. Only the absence of both opens the declared fallbacks.
- A declared release map can only ever narrow: an unrecognised value, a malformed key or a non-object map carries no verdict and falls back to `unknown` instead of silently allowing an update.

### Tests

- Added coverage for the host-authority boundary, nested `dsh.engines.dsh`, open-ended release keys, precedence between the two declared fields, malformed declarations, and the resulting plan verdicts; **173/173** pass.

## [0.3.17] - 2026-11-15

### Fixed

- Exact Desktop version detection now reads both `ProductVersion` and `FileVersion`. Windows commonly reports `ProductVersion=0.2.2.0` while `FileVersion=0.2.2-rc.3`; the previous reader lost the prerelease suffix and treated a successful install as `rollback-version-not-observed`.
- Added unregistered-install discovery for `C:\DeepSeekHarness`, Program Files, per-user LocalAppData and the user home. Running-process paths are read through CIM and PowerShell JSON is base64-wrapped as UTF-8, so Chinese usernames or Chinese installation directories are no longer decoded as mojibake and incorrectly replaced by a stale registry path.
- Installer and rollback-installer runs no longer capture stdout/stderr. A Desktop auto-started by NSIS can inherit those pipes and prevent the installer process's `close` event for up to the 20-minute timeout; not capturing them lets the helper continue as soon as the installer exits.
- Before launch health verification the updater now closes any instance auto-started by the installer and launches a fresh process with its own heartbeat timestamp and startup log. This prevents a stale pre-verification heartbeat from being mistaken for a failed startup.
- Ignored local `hao/` and `*.workbuddy/` directories so a moved Desktop installation can never enter the public repository or npm package.
- The installer now copies the plugin into `~/.dsh/updates/dsh-update-plugin/source/<name>-<version>` before `dsh plugin add`. The profile no longer records a `file:` dependency on the downloaded repository, so moving or deleting the checkout cannot break Desktop startup.

### Tests

- Added exact-version fallback and portable-path tests; **162/162** pass.

## [0.3.16] - 2026-11-12

### Fixed

- Forced close no longer kills the update itself. When the Desktop ignored the graceful close, `closeDesktop()` ran `taskkill /F /T` on every remaining Desktop process; the update supervisor and helper are spawned by the Desktop host, so the tree kill terminated them and the run stopped at `closing` with a stale lock and no terminal result. Each enumerated Desktop process is now killed by PID without `/T`, which keeps the supervisor alive while still closing the app.
- Confirmed the failure mode with a controlled three-level process tree: `taskkill /F /T` also terminates detached grandchildren, so a tree kill can never be used while the updater lives under the Desktop process.
- Bumped the Desktop plugin to `0.2.15`.

### Tests

- Added a regression test that pins the forced-close arguments to `/F /PID <pid>` and rejects `/T`; **161/161** pass.

## [0.3.15] - 2026-11-12

### Fixed

- Startup health now fails when dsh refuses a profile bundle. `dsh: skipping profile bundle …` and `… is incompatible with dsh <version>` are treated as fatal, so a core update that leaves an exact-pinned bundle like `dsh-workbuddy-connect@0.7.9` unloadable is rolled back instead of being recorded as a success. dsh skips such a bundle while loading the profile, and the Desktop host then exits with code 1, so the app is unusable.
- The captured startup log is now watched for up to 45 seconds after the settled heartbeat instead of being read once, one second after it. In the `0.2.2-rc.2` run the rejection was printed only after the remaining bundles finished loading, roughly 20 seconds after the heartbeat, and the single read missed it.
- Bumped the Desktop plugin to `0.2.14` for the startup-health behavior.

### Tests

- Added a regression test that replays the real `app-start.log` signature of a skipped bundle and asserts healthy startup logs still pass; **160/160** pass.

## [0.3.14] - 2026-11-12

### Fixed

- Captured the real Desktop stdout/stderr during launch and added startup-log health checks for `entry did not activate` and `pending (waiting for service: …)`. A host-side activation warning can now prevent a false “updated successfully” result.
- Added real launch evidence that the Desktop GUI logs `dsh web`, mounts routes and produces a settled plugin heartbeat without being misclassified by the new gate.
- Bumped the Desktop plugin to `0.2.13` for the startup-health behavior.

### Tests

- Added startup-log false-positive/true-positive tests; **159/159** pass.

## [0.3.13] - 2026-11-11

### Fixed

- Run locks now track a live owner, transfer ownership to a detached supervisor, heartbeat their lease, and reclaim dead owners without waiting for the old two-hour TTL. A short recovery grace window still prevents a second process from racing a supervisor that is recovering.
- Added a detached supervisor around the Desktop helper. If the helper exits without a terminal result, the supervisor starts one recovery pass from persisted core/profile mutation flags, writes a terminal failure if recovery also fails, and relaunches Desktop.
- Helper command timeouts now wait for `taskkill /T` / POSIX termination before resolving, so rollback cannot start while a timed-out installer or pnpm process tree is still writing.
- New plugin versions without a DSH compatibility contract are no longer auto-updated by the Desktop updater; they are listed as `unverifiedTargets` and kept until a staging/runtime gate exists.
- Desktop core checks are channel-aware: prerelease cores use nightly, stable cores never fall back to nightly, and a missing official stable feed keeps the core unchanged instead of crossing channels.
- Profile backups now include `cordis.patch.yml`, `cordis.yml`, `compatibility.json`, `pnpm-workspace.yaml`, `.npmrc` and `settings.json`, and restore removes known config files created by a failed update. Rollback first attempts frozen offline pnpm install, then falls back to online.
- Added safe retention reporting that keeps history and the active rollback point while identifying obsolete installers, shared rollback artifacts and old profile backups. It writes `cleanup-report.json` and is report-only by default; deletion requires explicit `pruneOldArtifacts: true`.
- Startup health now requires a run-bound `settled` heartbeat written after ten seconds of plugin stability, rather than a single immediate `loaded` heartbeat.
- Centralised the plugin version/user-agent values and added a package-version regression check.
- `plugin:install` now passes an explicit `--home` as `DSH_HOME` to the bundled CLI and supports `--allow-running` only for isolated homes, enabling end-to-end tests without closing a running Desktop. It also recovers and cleans the backup when pnpm relocates it into `node_modules/.ignored`.

### Tests

- Added orphan-lock/PID liveness, supervisor crash recovery, helper timeout tree termination, settled heartbeat, profile config restore, retention dry-run, unknown-contract, `.ignored` recovery and version consistency tests; **158/158** pass.

## [0.3.12] - 2026-11-11

### Fixed

- Blocked plugin installation path traversal: `install-plugin` now requires the exact expected package name, validates the profile name, confines the destination to `node_modules`, backs up the previous plugin/profile, and restores them on failure.
- Made update/rollback single-flight synchronous and durable across Desktop restarts via `active-run.json`; malformed or duplicate requests can no longer clear a running lock.
- Rollback now succeeds only when every mutated layer is restored and the restarted app passes the run-bound heartbeat check. A missing core installer or failed profile install is reported as incomplete instead of “rolled back”.
- Added per-run immutable profile backups and exact lockfile restoration; pnpm failures and missing dependencies now fail the health gate.
- Serialised progress writes and replaced direct result writes with atomic JSON writes.
- Registry/GitHub lookup failures are surfaced per plugin instead of silently producing an empty update plan; affected plugins keep their installed version and `autoApply` is disabled for that plan.
- Installed plugins incompatible with the target core are listed as a confirmation risk; `autoApply` skips them and manual updates require explicit `acceptIncompatible` confirmation.
- Settings API now enforces loopback Host/remote-address checks, Origin validation, JSON content type and a per-mount CSRF token.
- Installer downloads require HTTPS, official-host initial URLs, feed `sha512`, a valid Authenticode signature and the official DeepSeek signer subject.
- Exact prerelease version checks no longer strip `-rc.*`; Desktop discovery maps versions to the matching executable path.
- Desktop shutdown targets only the configured executable, tries graceful close first, and bounds installer/pnpm/process operations with timeouts.
- Fixed stable-first semver sorting when prerelease identifiers have different lengths.
- CI now syntax-checks `plugin/` as well as `src/`, `test/`, and `scripts/`. The Windows release workflow also packages the Desktop plugin tarball and publishes both artifacts.

### Tests

- Added route security, synchronous gate, cross-process run lock, serial state writer, rollback outcome, exact version, installer path, feed hash, registry failure and semver regression tests; **146/146** pass.

## [0.3.11] - 2026-11-11

### Added

- Transactional core rollback: pre-downloads the currently installed official installer, verifies its signature, and restores the previous profile manifest on failure.
- Manual “rollback previous version” action and `/api/rollback`.
- Scheduled status checks (`autoCheckHours`, default 6) with last-check metadata.
- Optional scheduled auto-apply (`autoApply`, default off).
- Per-plugin exact-version ignore/clear (`/api/ignore`).
- GitHub API ETag + persistent disk cache and token support to avoid rate-limit failures.
- `npm run plugin:install` force-refreshes a stale `file:` plugin directory.
- Helper now runs from the bundled `node.exe`, so the official NSIS installer no longer mistakes the helper image for a running Harness process.
- Desktop shutdown now uses per-PID `taskkill`, avoiding PowerShell `Path` access failures.
- Core rollback was validated end-to-end through `/api/rollback`: `coreRolledBack: true`, `coreVersion: 0.2.1.0`, `appHealthy: true`; the machine was then restored to `0.2.2-rc.1`.
- Desktop discovery now uses the running process path, wildcard uninstall entries, `InstallLocation` and `DisplayIcon`, so custom install paths such as `C:\Users\<user>\Desktop\hao` are supported.
- `npm run plugin:install` also derives the CLI path from the discovered Desktop installation.
- Update progress is now built into the Settings UI: the update request returns immediately and the page polls live download percentage, transferred size and stages.
- An `active-run.json` marker restores the in-progress view after the Desktop restarts; no external browser progress window is used.
- Update history UI and `/api/history` (last 30 runs).
- GitHub release/tag resolution for `git+https`, `github:` and `owner/repo` dependencies.
- Repository consistency guard for registry and GitHub updates (`repository-mismatch`).
- Static package health checks after install and startup heartbeat verification before marking a run successful.

### Tests

- Added plan ignore/repository/GitHub tests plus store/history tests; **123/123** pass.

## [0.3.0] - 2026-11-10

### Added

- DSH Desktop settings plugin: real one-click core + plugin update.
- Official Desktop feed check, installer download, Authenticode verification and detached helper.
- Plugin plan updates only plugins with a higher version compatible with the target core; incompatible latest releases keep the installed version and are never disabled.
- Helper closes Desktop, installs the core update, runs pnpm in the profile, and restarts Desktop with a clean environment.
- Real-run result: 6 plugins updated, 9 kept, 0 disabled; Desktop restarted after the helper.

### Tests

- Added plugin plan tests; **117/117** pass.

## [0.2.4] - 2026-11-09

### Fixed

- Run the real web staging probe with `--port 0 --no-open`: staging no longer conflicts with the running Desktop port or opens the user's default browser.

## [0.2.3] - 2026-11-09

### Fixed

- Staging now fails when dsh reports `entry did not activate`, even though the Host process remains alive. Previously a broken plugin could be committed because only process liveness was checked.
- Wait up to 15 seconds for real dsh startup and settle for one second after the Web UI URL appears, so plugin activation errors are observable on slower Windows hosts.
- Report `one or more plugins did not activate` instead of the misleading `staging boot exited with null`.

### Changed

- Windows-only product scope: package metadata restricts installation to `win32`, CI runs Windows only, and macOS targets were removed from docs, contracts and acceptance scope.

### Verified

- Real dsh `0.2.2-rc.1` rejects a plugin that throws during `apply`, identifies it as the failed candidate, and starts successfully after `ProfileStore` disables it.
- A detached watchdog helper process restored a real snapshot, transitioned the journal to `rolled-back`, disarmed itself and exited with code 2.

## [0.2.2] - 2026-11-09

### Fixed

- Staging command failures now name the failing action (`dsh version`, `dsh dump-config`, `installer`, or a rebuild target) instead of reporting every failure as an installer error.
- Retain the failed command's public error code and stderr tail in staging evidence, making a real invalid `cordis.patch.yml` diagnosable.
- Add a regression test for a real `--dump-config` failure and a command-label assertion for `runCommand`.

## [0.2.1] - 2026-11-09

### Fixed

- Raise the default staging install timeout from 3 to 10 minutes. A real cold install of `@deepseek-ai/dsh@0.2.2-rc.1` with its 652 dependencies took 4–7 minutes, so the previous default could abort a valid update.

### Added

- Expose `installTimeoutMs` on `NpmBackend`.
- Add `scripts/acceptance-dsh.mjs` for a real Node 24 + official-registry staging acceptance run and machine-readable evidence.

## [0.2.0] - 2026-11-09

### Added

- Real `cordis.patch.yml` plugin disable/enable through `ProfileStore`, preserving comments, line endings, indentation and exact pre-disable bytes.
- Staging health gate before `applying`: version check, config dump, bounded boot probe, 30-second timeout, evidence in the journal, optional-plugin disable and core-plugin block.
- Detached watchdog helper with four constrained arguments and journal-driven recovery.
- `HttpSink` telemetry: opt-in, HTTPS, batching, timeout, queue bounds and failure discard.
- pnpm support and explicit `allowBuilds` rebuild allowlist; install scripts stay disabled by default.
- Cross-platform process-tree termination, npm/pnpm CLI resolution, bounded rename retries, EXDEV copy verification, fsync atomic writes and stale-lock token confirmation.
- Official `$DSH_HOME` resolution, lowercase profile-name enforcement, Windows path-length checks and path-root confinement.
- Local live prototype server over loopback HTTP/SSE with strict Host/Origin/token/JSON checks; `prototype.html` now switches between live and offline modes.
- Real registry/SRI smoke script, Edge-driven preview capture script, GitHub issue/PR templates, security/privacy/contribution docs and tag release workflow.
- CI matrix across Windows and Node.js 20/22/24. (macOS target removed in 0.2.3.)

### Changed

- Desktop delegated health no longer commits the journal; the restarted Coordinator must verify before commit.
- npm release checks now enforce target `engines.node`, `os` and `cpu` before download.
- Snapshot, staging, failed-directory and journal-history retention are bounded.
- Semver partial comparator and hyphen-range behavior now matches npm semantics; numeric leading zeros are rejected.
- Package version advanced to `0.2.0` with public subpath exports.

### Fixed

- Rollback no longer swallows the first rename failure and preserves the `.failed-*` recovery path.
- Snapshot restore and profile copy avoid Windows symlink privilege failures by dereferencing.
- SSE state envelopes and live UI terminal-error presentation.
- Test runner no longer executes fixture scripts as tests.
- Cross-platform tests use a Node file-list launcher and platform-native absolute paths, fixing Node 20 and POSIX CI runs.

## [0.1.0] - 2026-11-08

- Initial reference implementation: orchestrator, journal, watchdog state machine, plugin gate, fake/npm/electron-updater backends, i18n, telemetry, CLI and 61 tests.
