# Releasing

Every commit that lands on `main` is released as a new **patch** version. Nobody
bumps versions or pushes tags by hand. The
[release workflow](.github/workflows/release.yml) does it all.

## What happens on a push to `main`

1. **Check.** It checks out the current tip of `main` and runs `npm ci` and
   `npm run check`. If a check fails, nothing is released.
2. **Bump.** `scripts/release.ts` computes the next patch version (for example
   `1.0.1` -> `1.0.2`) and writes it to:
   - `package.json` and `package-lock.json`,
   - `extensions/antechamber/package.json`. The extension always carries the
     package's version, and that version is also the antechamber release its
     launcher installs, so the extension pins the release it ships with,
   - `CHANGELOG.md`: the `[Unreleased]` notes move under
     `## [X.Y.Z] - YYYY-MM-DD`, and an empty `[Unreleased]` heading is kept.
     If `[Unreleased]` was empty, the notes are the commit subjects since the
     previous tag.
3. **Build.** `npm run build`.
4. **Commit and tag.** A `chore(release): vX.Y.Z` commit by
   `github-actions[bot]` and an annotated `vX.Y.Z` tag are pushed to `main` in
   one atomic push.
5. **Publish.** `npm publish --provenance` to npm.
6. **GitHub release.** It creates release `vX.Y.Z` with the CHANGELOG section as
   notes and attaches the extension zip `antechamber-openchamber.zip` (built by
   `npm run pack:extension`).
7. **Extension branch.** `scripts/publish-extension-branches.ts` commits the
   zip's content to `extension/antechamber`, as one commit on top of the
   previous release's, and pushes it. OpenChamber installs
   `https://github.com/eliottness/antechamber#extension/antechamber` from this
   branch and offers an update whenever the `version` at the branch tip is
   newer than the installed one; updating the extension makes its launcher
   install the matching antechamber and OmO on OpenChamber's next start. It
   needs the npm package of the same version, which step 5 published. Nobody commits to them by
   hand. They hold no workflow files, so pushing them runs no CI.

The release commit does not trigger another release. Pushes made with
`GITHUB_TOKEN` start no workflows, and the job also skips any commit whose
message starts with `chore(release):`.

Releases are queued (`concurrency: release`), never run in parallel and never
cancelled halfway through. Each run releases the tip of `main`, so several
merges that land close together can ship as a single version. If `main` moves
while a run is in progress, its atomic push is rejected before anything is
published, and the queued run for the newer push releases everything.

## What contributors do

- Write user-visible changes under `## [Unreleased]` in `CHANGELOG.md` in the
  same PR (Keep a Changelog sections: Added, Changed, Fixed...). The release
  moves them under the version heading.
- Do not edit the `version` fields or push `v*` tags. A manually pushed tag no
  longer triggers anything.
- Pull and rebase after a merge: `main` gains a release commit after every push.

Every automatic release is a patch. The project follows semantic versioning
since 1.0.0, so a breaking change (renamed settings, changed defaults, removed
routes) needs a major bump and a new feature should get a minor bump. List the
change under **Changed** (or **Removed**) in the CHANGELOG and prepare that
release by hand:

```bash
# move the [Unreleased] notes under "## [X.Y.0] - YYYY-MM-DD" in CHANGELOG.md, then:
npm version X.Y.0 --no-git-tag-version           # package.json + package-lock.json
npm pkg set version=X.Y.0 --prefix extensions/antechamber
git commit -am "chore(release): vX.Y.0"
git tag -a vX.Y.0 -m vX.Y.0
git push --atomic origin HEAD:main vX.Y.0
```

The push itself releases nothing because the commit is a release commit. Start
the workflow from the Actions tab (**Run workflow**). It sees that `main` is
already tagged, skips the bump, and publishes `X.Y.0`. The next ordinary commit
then ships `X.Y.1`.

The version printed by `antechamber version` comes from `package.json`.
`antechamber --version` intentionally prints the OpenCode API version that
OpenChamber checks for, not the antechamber version.

The extension is installed by URL from
`https://github.com/eliottness/antechamber#extension/antechamber` and
`https://github.com/eliottness/antechamber/releases/latest/download/antechamber-openchamber.zip`,
so keep the branch and asset names stable. The `extension/omo-graph`,
`extension/omo-work` and `extension/omo-compat` branches of antechamber 1.x are
no longer published.

## Weekly OmO bump

The [OmO bump workflow](.github/workflows/omo-bump.yml) moves the exact
`omo-ai` pin to npm’s `latest` tag every Monday (06:17 UTC). Run it from the
Actions tab to bump now, optionally to a given version.
Started on any branch other than `main`, it is a dry run: it bumps that branch
on `omo-bump-dry-run/<to>-<run>` and runs every check below, then deletes that
branch instead of shipping.

1. **Bump.** `scripts/omo-bump.ts` updates `package.json`, `package-lock.json`
   and a `### Changed` note under `[Unreleased]`, and the job pushes the commit
   `chore(deps): bump omo-ai from <from> to <to>` to its own branch,
   `omo-bump/<to>-<run>`, with `GITHUB_TOKEN`. When the pin is already current it stops there.
2. **Check.** The bump workflow calls the whole CI matrix on the new commit
   by SHA. In parallel, `scripts/ci/openchamber-e2e.sh` installs the latest
   `@openchamber/web`, makes the extension launcher install the packed
   antechamber and its new OmO into an empty runtime directory, and drives that
   OmO through OpenChamber's `/api` proxy: the provider catalog, the installed
   OmO version, a new session, and one completed prompt. The model is
   `scripts/ci/mock-openai.mjs`, a local OpenAI-compatible fake that OmO reaches
   through its own provider client, so the bump needs no provider, key or
   tokens. It does not run `npm run omo-smoke`, whose checks need a real model.
3. **Ship.** The workflow checks the tested pin against npm’s `latest` again
   (or the explicitly requested version). If it changed, start a new run to
   test the new version. Otherwise `main` is fast-forwarded to exactly the
   commit that was tested, and the branch is deleted unless something was
   pushed to it since. That push releases it as described above.
   If `main` moved during the run, nothing is shipped and the job warns; run
   the workflow again.

When a check fails, the run fails (GitHub emails you) and the bump branch
stays. For a transient failure, such as an unavailable macOS runner, **Re-run
failed jobs** retries the failed checks on the same commit. It does not pick
up a newer OmO. To resolve `latest` again, start a new **Run workflow** on
`main`. For a compatibility failure, fix antechamber on top of the bump
branch in a pull request; merging it releases the bump and fix together.

To move OmO by hand instead, run `npx tsx scripts/omo-bump.ts [version]` in an
ordinary PR; the next release ships it to everyone who updates the extension.

## One-time repository setup

- **Pushing to `main` from CI.** The workflow pushes the release commit and the
  tag to `main`. With no branch protection, the default `GITHUB_TOKEN` is
  enough (the workflow requests `contents: write`). `main` is protected by a
  ruleset that requires PRs and lets only deploy keys and admins bypass it, so
  the workflow checks out and pushes with a write deploy key whose private half
  is the `RELEASE_DEPLOY_KEY` secret. To rotate it, add a new deploy key with
  write access under Settings -> Deploy keys, replace the secret, and delete
  the old key. A fine-grained PAT with `contents: write` stored as
  `RELEASE_TOKEN` also works when no deploy key is set. With either, CI also
  runs on the release commit, and the release job skips it.
- **npm authentication.**
  - *Trusted publishing (preferred).* On npmjs.com, open the `antechamber`
    package settings and add a trusted publisher: GitHub Actions, repository
    `eliottness/antechamber`, workflow `release.yml`. No secret is needed.
  - *Token.* Add an npm automation token as the `NPM_TOKEN` repository secret
    (Settings -> Secrets and variables -> Actions).
- **OmO bump.** `GITHUB_TOKEN` pushes the temporary branch without triggering
  a duplicate CI run. Only shipping to `main` needs `RELEASE_DEPLOY_KEY` so
  the push starts the release workflow.
- **Extension branches.** The workflow pushes `extension/*` with the same
  credentials as `main`. The `main` ruleset covers only the default branch; a
  ruleset that also matched `extension/*` would have to let those credentials
  push (fast-forward only, never force).

Tags are created by `github-actions[bot]` and are annotated but not signed.

## If a release fails

Every step after the push can be re-run safely. When the tip of `main` is
already a `vX.Y.Z` release commit, the workflow skips the bump and only does
what is still missing: it publishes to npm only if that version is not on the
registry yet, it uploads the zips to an existing GitHub release instead of
creating a new one, and it leaves an extension branch alone when its tip
already holds the same files.

- **Checks or build failed:** nothing was committed or published. Fix it on
  `main`; the fix's push releases.
- **Push rejected:** `main` moved (the queued run releases) or the token cannot
  push to a protected `main` (see setup above).
- **npm publish or GitHub release failed after the push:** fix the cause (for
  example npm auth), then re-run the failed job, or start the workflow from the
  Actions tab with **Run workflow**. Never re-publish an existing npm version.
  If `main` gained commits since that release push, a re-run bumps to the next
  patch instead: the failed version keeps its git tag but never reaches npm,
  which is harmless (delete the tag and any draft release if you want it gone).
