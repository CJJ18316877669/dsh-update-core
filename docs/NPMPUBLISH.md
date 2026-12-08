# Publish dsh-update-core-plugin to npm

Run from the repository root:

```powershell
cd "C:\Users\18316\Desktop\DeepSeek Harness 一键更新\dsh-update-core-plugin\source"
```

## Why a normal logged-in session cannot publish

npm now **requires 2FA for publishing**. A browser-login token only proves who you
are; it is not enough to publish:

```
E403 403 Forbidden - PUT https://registry.npmjs.org/dsh-update-core-plugin
Two-factor authentication or granular access token with bypass 2fa enabled
is required to publish packages.
```

Supplying `--otp` does not help when the account has 2FA **disabled** — there is no
second factor to produce, so the request is rejected before an OTP is ever
requested. Confirmed here: `npm publish --otp=<any>` still returns `E403`.

See [Requiring 2FA for package publishing](https://docs.npmjs.com/requiring-2fa-for-package-publishing-and-settings-modification/).

## Pick one path

### Path A — create a granular token that bypasses 2FA (recommended)

This is the only way to publish without turning 2FA on. Two flags matter:

- `--packages-all` — granular tokens can only be scoped to a package that
  **already exists and is owned by the account**. Scoping to
  `dsh-update-core-plugin` before the first publish fails with a misleading
  `401 You do not have access to the requested package(s)`. Use `--packages-all`
  for the first publish.
- `--bypass-2fa` — lifts the publish-time 2FA requirement.

```powershell
npm token create --registry=https://registry.npmjs.org `
  --name dsh-publish `
  --expires 7 `
  --packages-all `
  --packages-and-scopes-permission read-write `
  --bypass-2fa
```

It asks for the account **password** and then an **OTP emailed to the account
address**. On success it prints an `npm_...` value — that is the publish token.

Then publish with it, without writing it into the global `.npmrc`:

```powershell
npm publish ./plugin --registry=https://registry.npmjs.org `
  --//registry.npmjs.org/:_authToken=<token>
```

Revoke the token afterwards at <https://www.npmjs.com/settings/tokens>. The
bypass-2FA capability is itself being retired for direct publishing in
**January 2027**, so treat this as a temporary route.

### Path B — enable 2FA, then publish

1. npmjs.com → Account → enable two-factor authentication, choosing
   **Authorization and publishing**.
2. Then the normal publish works and prompts for a code:

```powershell
npm publish ./plugin --registry=https://registry.npmjs.org
```

## Step — verify

```powershell
npm view dsh-update-core-plugin version --registry=https://registry.npmjs.org
dsh plugin --profile desktop add dsh-update-core-plugin
```

## Why bother

Once published, the **添加插件** dialog accepts the bare name
`dsh-update-core-plugin`. A registry install records an ordinary version
dependency (`"dsh-update-core-plugin": "0.3.27"`), so the updater resolves newer
releases from the registry and needs neither a Git URL nor a release-asset URL.

This is a convenience, not a requirement: installing from the release asset URL
already works today and already self-updates.

## Preflight (no credentials needed)

```powershell
npm pack ./plugin --dry-run
```

Expect: 19 files, ~62.6 kB, name `dsh-update-core-plugin`, version `0.3.27`.
