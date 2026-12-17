# First run

English · [简体中文](zh-CN/team-first-run.md)

[Deploy the Hub](hub-deployment.md) before registering. To restrict sign-ups, set `SYNBEAT_REGISTRATION_MODE=invite-only`. Existing users can still sign in. Open registration accepts a username and password.

On an empty database, set `SYNBEAT_REGISTRATION_SETUP_CODE` to a random secret. Generate one locally with the following command.

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"
```

Enter the setup code in the invitation field when creating the first account. Remove it from the environment after registration. Create an organization and invite a second user. Owners and admins can issue single-use invitations valid for seven days. A named invitation requires the matching username. Room invitations grant access to a room separately. Email verification, recovery email and SMS verification are unavailable.

## Test without a model

```bash
pnpm install --frozen-lockfile
pnpm build:team
pnpm typecheck:team
pnpm test:team:ci
pnpm test:team:startup
pnpm test:e2e:team-collaboration
```

The browser test uses a mock Hub. Set `SYNBEAT_CHROMIUM_EXECUTABLE` if the browser is not detected.

## Try a real task

1. Create a room with two test users. As an admin, enable a shared organization model for workflow drafts. Personal model settings do not provide the shared model.
2. Add an agent and choose an authorized device or an isolated Linux sandbox. Check model access, device status, membership and tool permissions separately.
3. Ask for a short report on a non-sensitive topic. Review the draft, dependencies and reviewer before starting. Saving a draft should leave execution idle.
4. Start the task, review requests, inspect the output as the second user and confirm the result survives a reload. Test cancellation on a separate run.

If the UI cannot connect, check `/api/hub/health` and `SYNBEAT_HUB_PROXY_TARGET`. If a task waits for an execution environment, check device authorization and sandbox readiness. Keep isolation enabled while troubleshooting.
