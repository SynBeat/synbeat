# Contributing to SynBeat

English · [简体中文](CONTRIBUTING.zh-CN.md)

Start with the [setup guide](README.md). The shared UI lives in `packages/team` and the Hub in `packages/api`. Issues and pull requests are welcome in English or Chinese.

## Check your changes

For your first contribution, fork [SynBeat](https://github.com/SynBeat/synbeat), clone your fork and create a branch from the latest `main`. A documentation fix, a translation or a regression test is a good place to start. For documentation-only changes, preview the Markdown and check the links. For code changes, run the relevant checks below.

Use the versions pinned in `.node-version` and `package.json`. Run these commands from the repository root.

```sh
pnpm install --frozen-lockfile
pnpm build:team
pnpm typecheck:team
pnpm test:team:ci
pnpm test:team:startup
pnpm test:e2e:team-collaboration
```

These checks follow [Team CI](.github/workflows/team.yml) and need no model credentials. For browser tests, install Chrome, Edge or Chromium and set `SYNBEAT_CHROMIUM_EXECUTABLE` if needed. Run focused tests for affected packages. For real model and tool checks, see [First run](docs/team-first-run.md).

## Send a pull request

Discuss large changes in an issue first. Push your branch to your fork and open a pull request against `SynBeat/synbeat` on `main`. Keep each pull request focused on one change. Link related issues, describe the result and list what you tested. Include screenshots for UI changes. For storage changes, check both a fresh installation and an upgrade with existing data. Mention platforms and external services you could not test.

Keep local databases, credentials, conversations and test reports out of commits. Use your own test keys and repository for release work. Follow the [security policy](SECURITY.md) for sensitive reports.

Project code uses [Apache 2.0](LICENSE). Preserve copyright and license notices and credit the source of third-party code and assets.
