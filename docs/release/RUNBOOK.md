# Release Runbook

This runbook is the operational checklist for publishing `tako-cli` to npm.

## Normal Release

1. Start from a clean, current `main`.

   ```bash
   git checkout main
   git pull --ff-only origin main
   git fetch origin --tags
   git status -sb
   ```

2. Run focused validation for the change being released, then build.

   ```bash
   bun run build
   bun test tests/pre-release.test.ts
   ```

   For quota changes, also run:

   ```bash
   bun test tests/unit.quota-command.test.ts tests/unit.quota.test.ts
   ```

3. Check the current published version and latest tag.

   ```bash
   npm view tako-cli version dist-tags.latest --json
   git tag --sort=-v:refname | head
   git ls-remote --tags origin 'refs/tags/v*'
   ```

4. Publish with the repo script.

   ```bash
   bun run release
   ```

   The script bumps `package.json`, commits `chore: release vX.Y.Z`, creates tag
   `vX.Y.Z`, pushes `main`, and pushes tags.

5. Watch the release workflow until completion.

   ```bash
   gh run list --repo tako-dev/cli --workflow "CLI release" --limit 5
   gh run watch <run-id> --repo tako-dev/cli --exit-status
   ```

6. Verify both user-reachable artifacts after the workflow succeeds: the npm
   dist-tag and the GitHub Release created for the tag.

   ```bash
   npm view tako-cli version dist-tags.latest --json
   gh release view vX.Y.Z --repo tako-dev/cli
   ```

## Release Workflow Gates

Tag pushes matching `v*` trigger `.github/workflows/release.yml`.

The workflow must pass:

- installer e2e on Ubuntu, macOS, and Windows for Codex, Pi, and Pi Web
- `bun run build`
- bundle smoke test: `bun dist/index.js --version`
- `bun run test:unit`
- `bun run test:pre-release`
- `npx -y npm@11.5.1 publish --provenance --access public`
- GitHub Release creation for the pushed tag (`softprops/action-gh-release@v2`
  with generated release notes)

The workflow intentionally uses a pinned npm CLI through `npx`; do not replace
it with `npm install -g npm@latest`, because npm CLI dependency drift can break
provenance publishing before the package reaches the registry.

## Bad Tag Cleanup

If a malformed tag is pushed, clean it up before publishing the real tag.

1. Cancel the wrong release workflow.

   ```bash
   gh run cancel <run-id> --repo tako-dev/cli
   gh run view <run-id> --repo tako-dev/cli --json status,conclusion,url
   ```

2. Delete the wrong tag locally and remotely.

   ```bash
   git tag -d <bad-tag>
   git push origin :refs/tags/<bad-tag>
   git ls-remote --tags origin 'refs/tags/v*'
   ```

3. Fix the release script or release commit if needed, push `main`, then create
   the correct tag on the final commit.

   ```bash
   git tag vX.Y.Z
   git push origin vX.Y.Z
   gh run watch <new-run-id> --repo tako-dev/cli --exit-status
   ```

4. Verify npm and remote tags after the successful run.

   ```bash
   npm view tako-cli version dist-tags.latest --json
   git ls-remote --tags origin 'refs/tags/v*'
   ```

## 2026-06-19 v0.3.6 Notes

The first `bun run release` attempt exposed a quoting bug in the release script:
the command passed `require(\"./package.json\")` to `node -p`, so version
expansion failed and created tag `v` plus commit message `chore: release v`.

Recovery steps used:

- canceled the `v` release workflow
- deleted remote tag `v`
- fixed the release script quoting
- pushed the script fix to `main`
- tagged the final commit as `v0.3.6`
- confirmed the release workflow succeeded and npm `latest` became `0.3.6`

## 2026-07-09 v0.3.22 Notes

The `v0.3.22` release workflow passed e2e, build, smoke, unit, and pre-release
checks, then failed in `npm publish --provenance --access public` with
`Cannot find module 'sigstore'`.

Recovery used:

- left the failed `v0.3.22` tag in place because it was a valid commit but not
  published to npm
- changed release.yml to use `npx -y npm@11.5.1 publish --provenance --access public`
  instead of globally installing `npm@latest`
- published the rollback as the next patch version

## 2026-08-23 v0.3.34 Notes

`v0.3.34` e2e passed Codex and Pi on Ubuntu / macOS / Windows, then cancelled
on all three Pi Web jobs. `@agegr/pi-web` has no `--help`; the driver spawned
`next start` and waited for process exit until the 25-minute job timeout.

Recovery used:

- left the unpublished `v0.3.34` tag in place
- changed the Pi Web spawn probe to `--no-open` and kill after Ready
- published the fix as the next patch version

## 2026-08-24 v0.3.35 Notes

`v0.3.35` failed before publish. Windows Codex e2e printed `codex-cli 0.149.x` then
failed `codex-spawn-exit-0` with `exit=null`. Nightly later reproduced the same
`exit=null` on Windows Pi. The driver had started killing on first version output;
Windows Bun often leaves `exitCode` null after that kill.

Recovery used:

- left the unpublished `v0.3.34` and `v0.3.35` tags in place
- let Codex/Pi `--version` exit on their own; accept `exit=null` only when version
  output already matched
- keep Pi Web kill-after-Ready
- make `pathInWorkdir` / `formatProjectPath` / session-index mode tests
  cross-platform so Windows unit CI can pass
- published the fix as the next patch version
