# Publish the Desktop plugin to npm

Once published, DSH's **添加插件** dialog accepts the plain package name
`dsh-update-core-plugin` — no path, no tarball, no Git URL. The updater can also
self-update from the registry, because a registry install records a version range
instead of a local path.

Run every command from the repository root
(`...\dsh-update-core-plugin\source`).

## 1. Log in once

The npm account must own the name `dsh-update-core-plugin`. It is currently
unclaimed on the public registry, so the first publish takes it.

```powershell
npm login --registry=https://registry.npmjs.org
npm whoami --registry=https://registry.npmjs.org
```

`npm whoami` must print your username. If you have 2FA enabled, npm asks for the
one-time code at publish time.

## 2. Publish

`plugin/package.json` already carries `publishConfig` (`access: public`,
`registry: https://registry.npmjs.org`), so the registry does not have to be
repeated. **`--registry` is still passed explicitly on purpose**: the machine's
`.npmrc` points at `registry.npmmirror.com`, which is a read-only mirror and
rejects publishes.

```powershell
npm publish ./plugin --registry=https://registry.npmjs.org
```

Verify the artefacts before publishing, if you want to see them first:

```powershell
npm pack ./plugin --dry-run
```

## 3. Verify

```powershell
npm view dsh-update-core-plugin version --registry=https://registry.npmjs.org
```

Then install it the way a new user would:

```powershell
dsh plugin --profile desktop add dsh-update-core-plugin
```

or type `dsh-update-core-plugin` into **插件 → 添加插件**.

## 4. Future releases

Each release needs a version that npm has not seen. The flow is:

```powershell
# bump plugin/package.json + plugin/lib/version.mjs together
npm publish ./plugin --registry=https://registry.npmjs.org
```

The updater then offers the new version to every existing install, because a
registry install is an ordinary `"dsh-update-core-plugin": "0.3.26"` dependency
and the plan resolves newer versions from the registry.

## Notes

- **Do not publish the repository root.** Root is the library `dsh-update-core`
  and declares no `dsh.bundle`; DSH would install it as a plain dependency and
  report `not-bundle`.
- The plugin is versioned in lockstep with the project (both `0.3.26` today), but
  npm only accepts a version greater than the published one, so bump before each
  publish.
- npm refuses to publish a package whose `private` field is `true`; the manifest
  sets it to `false`.
- The published tarball is ~62 kB and contains only `lib/`, `client/`,
  `public/` and `cordis.patch.yml`.
