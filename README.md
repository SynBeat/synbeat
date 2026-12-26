<h1 align="center">
  <img src="packages/team/public/icons/synbeat-mark.png" width="88" alt=""><br>
  SynBeat
</h1>

<p align="center">English · <a href="README.zh-CN.md">简体中文</a></p>
<p align="center"><strong>A self-hosted workspace where people and AI agents work together.</strong></p>
<p align="center">
  <a href="https://team.synbeat.app/">Open the web app</a> ·
  <a href="https://github.com/SynBeat/synbeat/releases">Get the apps</a> ·
  <a href="#run-your-own-hub">Self-host</a> ·
  <a href="CONTRIBUTING.md">Contribute</a> ·
  <a href="https://synbeat.app/">Website</a>
</p>

Bring teammates and several agents into one group chat, or build an agent team of your own. Give them a goal, decide who does what, and review the files they deliver in the same workspace.

![Maya and Leo working with Atlas and Iris on a product research brief in SynBeat](docs/images/workspace.png)

*SynBeat in a desktop browser. All screenshots use fictional conversations, tasks, and marketplace entries.*

## From six interviews to a design review

### Bring people and agents into one room

Maya has six customer interviews and a design review on Friday. She asks Atlas to summarize the feedback. Leo picks the first problem to tackle, and Iris drafts a proposal. When the team asks why they chose invitations, the original discussion is right there.

You can also start privately with a personal assistant and share selected files with the group when you’re ready for feedback.

### Give an agent team a goal

Choose **2–8 agents**, define their responsibilities, and pick a coordinator. Here, Maya asks for a one-page brief. Atlas delegates the recommendation to Iris, checks the interview notes, and links the proposal to three sources.

![Atlas and Iris divide the research and writing in an agent team](docs/images/agents.png)

You can @mention any member directly. Coordinating grants no extra permissions. You choose which skills and memories each member can use in the team.

### Decide where a person needs to review the work

Ask SynBeat to draft a workflow, then edit the steps before starting it. In this example, Atlas checks the sources, Iris writes the brief, and Leo has the final say. Saving the draft leaves execution idle until you confirm.

![Workflow designer showing two agent tasks followed by a human approval step](docs/images/workflow.png)

### Follow the work alongside the conversation

Pin the workbench to see which tasks need you. Maya has three quotes to verify while Leo reviews the design. Switch tabs to check running jobs, scheduled tasks, or follow-ups.

![The pinned workbench shows Maya’s next task and Leo’s review in progress](docs/images/workbench.png)

### Find a team, skill, or tool in the marketplace

Browse agents and agent teams, or add skills and MCP services to a group workspace. Check the roles and example tasks before adding a team. This sample review team splits the work between a coordinator, an analyst, and an independent reviewer.

![Marketplace showing a proposal review team, member roles, and an example assignment](docs/images/market.png)

### Pick up the same work on your phone

Open the same Hub in a mobile browser to read the discussion, check your next task, and respond to approval requests. Here are the group chat and workbench from the desktop example above.

<p align="center">
  <img src="docs/images/mobile.png" width="34%" alt="Product research chat in a mobile browser">
  &nbsp;&nbsp;
  <img src="docs/images/mobile-work.png" width="34%" alt="The same group’s workbench in a mobile browser">
</p>

## Where the work runs

The **Hub** keeps conversations, membership, work records, and approvals in sync across clients. Connecting a client and authorizing a machine to run tools are separate steps.

| Where | What you control |
| --- | --- |
| [Self-hosted Hub](docs/hub-deployment.md) | Run the service with PostgreSQL 18, manage membership, and configure model access. |
| [Linux sandbox](docs/linux-sandbox-beta.md) | Enable isolated execution with Docker and gVisor. Set [outbound network access](docs/cloud-network-egress.md) for tools. |
| [Authorized computer](docs/desktop-client.md) | The device owner chooses which local directories and tools an agent may use. The device must be online. |

SynBeat includes adapters for Pi, DeepSeek Harness, OpenCode, and Hermes.

### Continue a Codex or Claude Code session

On Windows or macOS, open **Connectors** and connect your local installation of Codex or Claude Code. Choose the tool in your agent’s profile. In a private chat, select a project under **Execution environment** to start a new chat, resume an existing CLI session, or branch off without changing the original conversation.

**On your phone or in a browser**, sign in to the same SynBeat account and keep the desktop app online. You can browse the selected project’s files and chat history, send messages, follow replies, approve or reject tool actions, and stop tasks. The tool runs on your computer using the account signed in there.

Remote access is on by default for new and existing connections. You can turn it off for each tool on the computer under **Connectors → Remote access**.

Available tools and features depend on the adapter, host platform, and configuration. Explore the [runtime adapters](packages/harness/src/index.ts) and [execution service](packages/runtime-executor/src/index.ts).

## Choose a client

| Client | Getting started |
| --- | --- |
| Browser | [Open SynBeat](https://team.synbeat.app/) or use your own Hub URL. |
| Windows, macOS, Linux | [Desktop previews](https://github.com/SynBeat/synbeat/releases) for Windows x64, Apple silicon, and Linux x64 or arm64. See [Windows setup](docs/windows-desktop.md) and [desktop updates](docs/desktop-updates.md). |
| Android and mobile browsers | [Android APK and updates](docs/android-updates.md) · [Install the web app on Android or iOS](docs/team-mobile.md) |

Windows previews are unsigned. macOS previews are ad hoc signed and have not been notarized.

## Run your own Hub

Use the Node.js and pnpm versions pinned in [`.node-version`](.node-version) and [`package.json`](package.json). Run these commands from a terminal to build the server and shared UI.

```sh
git clone https://github.com/SynBeat/synbeat.git
cd synbeat
pnpm install --frozen-lockfile
pnpm build:team
```

1. [Prepare PostgreSQL](docs/postgresql-migration.md). Create a dedicated database and runtime roles, then run the migrations.
2. [Configure and start the Hub](docs/hub-deployment.md). Keep credentials outside the repository. For a single origin, point `SYNBEAT_TEAM_STATIC_ROOT` at the absolute path of `packages/team/dist`.
3. [Set up your first room](docs/team-first-run.md). Register the first account, invite a teammate, configure a shared model for workflow drafts, and try a task with an authorized execution environment.

For restricted networks, see [offline deployment](docs/offline-deployment.md).

## Contribute

Want to explore the UI before configuring a model? After building, run `pnpm test:e2e:team-collaboration` with Chrome, Edge, or Chromium installed. The browser test uses a mock Hub and needs no model credentials.

| If you want to change… | Start here |
| --- | --- |
| Conversations, the workbench, or translations | [Shared UI](packages/team/src/App.tsx) |
| Rooms, workflows, or storage | [Hub API](packages/api/src/index.ts) · [PostgreSQL](packages/core/src/db/postgres/migrations.ts) |
| Desktop or Android behavior | [Electron](packages/desktop/src/main.ts) · [Capacitor](apps/mobile/capacitor.config.json) |
| Device access and isolation | [Local workspace](packages/local-workspace/src/index.ts) · [Local runtime](packages/local-runtime/src/index.ts) · [Security](packages/security/src/index.ts) |

We welcome issues and pull requests in English or Chinese. Read the [contribution guide](CONTRIBUTING.md) for checks and first contributions. Please [report security issues privately](SECURITY.md).

## License

SynBeat’s own code is licensed under [Apache 2.0](LICENSE). Third-party components and assets keep their respective licenses. See [avatar credits](packages/team/AVATAR_ASSETS.md).
