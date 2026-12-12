# Publishing

This monorepo ships five packages to npm at the same version.

| Package | Path |
|---|---|
| `effect-dynamodb` | `packages/effect-dynamodb` |
| `@effect-dynamodb/schema` | `packages/schema` |
| `@effect-dynamodb/geo` | `packages/effect-dynamodb-geo` |
| `@effect-dynamodb/workflow` | `packages/effect-dynamodb-workflow` |
| `@effect-dynamodb/language-service` | `packages/language-service` |

`@effect-dynamodb/docs` and `@effect-dynamodb/doctest` are private and never published.

Versioning uses [Changesets](https://github.com/changesets/changesets); publishing and GitHub releases run automatically on push to `main` via `.github/workflows/release.yml`. Documentation deploys to GitHub Pages via `.github/workflows/deploy-docs.yml`.

Authentication to npm uses [**Trusted Publishing**](https://docs.npmjs.com/trusted-publishers) — short-lived OIDC tokens minted per-run by GitHub Actions. There is no `NPM_TOKEN` secret to manage or rotate.

## Day-to-day flow

1. **Make changes** on a feature branch.
2. **Add a changeset** describing what changed:

   ```bash
   pnpm changeset
   ```

   Pick the affected package(s), bump type (patch/minor/major), and write a one-line summary. Commit the generated `.changeset/*.md` file.

3. **Apply the version bump on the feature branch** before submitting the release PR. This consumes the changeset, updates the changelogs and moves all five packages together.

   ```bash
   pnpm version
   ```

4. **Open the release PR and merge it last in the batch.** CI checks lint, types, tests, the build, and the release ordering described in [CLAUDE.md](CLAUDE.md#release-workflow).
5. **Release workflow checks exact versions** on the `main` push. npm must return `E404` for a package or version before the workflow queues it for publication. Other lookup failures fail the job. If any packages need publishing, the workflow builds, tests, and publishes their packed tarballs with `--provenance --access public`. After confirming all five versions on npm, it creates missing `<pkg-name>@<version>` tags and GitHub releases and the aggregate `vX.Y.Z` release. Tags and releases are created only by the run for the commit that introduced the version, so a later push to `main` never tags its own commit. If publication or release creation stops partway, fix the cause and rerun the original workflow run. It publishes only the missing versions and reconciles the release artifacts for the full group. It waits for npm to serve each version before tagging.

## Manual publishing (if needed)

Local publishing still uses interactive `npm login` (with 2FA OTP) — Trusted Publishing is CI-only.

```bash
npm login                  # one-time, with 2FA
pnpm version               # consume changesets, bump versions
git add -A && git commit -m "chore: version packages"
pnpm release               # build + changeset publish
git push --follow-tags
```

## GitHub setup (one-time)

### 1. Create the npm organization

The `@effect-dynamodb` npm scope must be created and owned by your npm account:

1. Sign in at https://www.npmjs.com/login (account: `jmenga`).
2. Visit https://www.npmjs.com/org/create and create the org named **`effect-dynamodb`**.
3. Choose the free public-only plan.

The unscoped `effect-dynamodb` package publishes from your personal account; no extra setup needed.

### 2. Configure Trusted Publishers on each package

Trusted Publishing is configured per package on npm. If a new name has no package settings yet, npm's staging flow can reserve the name with a `0.0.0-stage` placeholder. Leave the staged release version unapproved so the release workflow publishes it. [npm staged publishing](https://docs.npmjs.com/staged-publishing/)

For each of the five packages, including `@effect-dynamodb/workflow` before its first release:

1. Open the package's settings on npmjs.com.
2. Under **Trusted publishers**, click **GitHub Actions**.
3. Fill in:

   | Field | Value |
   |---|---|
   | Organization or user | `jmenga` |
   | Repository | `effect-dynamodb` |
   | Workflow filename | `release.yml` |
   | Environment | *(leave blank)* |
   | Allowed actions | Direct publish (`npm publish`) |

4. Save.

A newly configured trusted publisher must complete its first successful publish within two days. If the configuration expires, recreate it before rerunning the release. [npm trusted publishing configuration expiry](https://docs.npmjs.com/trusted-publishers/#trusted-publisher-configuration-expiry)

> **No NPM_TOKEN secret is needed.** The release workflow already has `id-token: write` permission and uses the npm CLI's built-in OIDC flow.

### 3. Workflow permissions

Repo → **Settings → Actions → General**:

- **Workflow permissions:** Read and write
- **Allow GitHub Actions to create and approve pull requests:** checked

These let the release workflow create tags + releases and let any future automation open PRs. (`id-token: write` for OIDC is granted per-job in the workflow file itself.)

### 4. Enable GitHub Pages

Repo → **Settings → Pages**:

- **Source:** GitHub Actions

The first push to `main` that touches `packages/docs/**` (or any of the source paths in `deploy-docs.yml`) will trigger a deploy. The site lands at:

> https://jmenga.github.io/effect-dynamodb/

`packages/docs/astro.config.mjs` already sets `site: "https://jmenga.github.io"` and `base: "/effect-dynamodb"`, so all internal links resolve correctly under the subpath.

### 5. Branch protection (recommended)

Repo → **Settings → Branches → Add rule** for `main`:

- Require pull request reviews before merging
- Require status checks to pass — select the **CI** check (it passes only when every other job in `ci.yml` has)
- Require linear history (optional but tidy with version-bump commits)

### 6. Initial publish

Before merging the version bump for a new package, configure its Trusted Publisher as in step 2. For the `@effect-dynamodb/workflow` debut, confirm direct publish is enabled for `jmenga/effect-dynamodb` and `release.yml`, then merge in time for the first successful publish within the two-day window. The workflow looks up the exact bumped versions and publishes missing ones for the group.

## Troubleshooting

**`npm error 401 EOTP` or `npm error need_auth`:** Trusted Publishing isn't configured for the package on npm. Visit `https://www.npmjs.com/package/<name>/access` and add the GitHub Actions trusted publisher.

**`npm error 422 Unprocessable Entity` on first publish:** The trusted publisher entry on npm may be missing the workflow filename or have a typo. Confirm `release.yml` matches exactly.

**Local `pnpm release` fails with auth error:** Run `npm login` and complete the 2FA challenge. Local publishing doesn't use Trusted Publishing; it uses your interactive npm session.

**Workflow logs show `npm: command not found` for newer flags:** The `Upgrade npm` step in `release.yml` ensures npm ≥ 11.5.1 (Trusted Publishing requires this). If it's missing, restore that step.
