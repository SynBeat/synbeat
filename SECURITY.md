# Security policy

English · [简体中文](SECURITY.zh-CN.md)

Please [report vulnerabilities privately on GitHub](https://github.com/SynBeat/synbeat/security/advisories/new). If private reporting is unavailable, use a private contact listed on the organization profile or open an issue asking for a private contact. Leave technical details out of public issues, pull requests and discussions.

Include the affected version or commit, deployment mode, impact and minimal reproduction steps. Use test accounts and remove tokens, keys, private conversations and workspace paths. Coordinate disclosure with the maintainers after a fix is available.

## Deployments and releases

Use separate Hub secrets and database roles for each installation. Keep production configuration outside the repository. Protect release tags, signing environments and approvals. Back up signing keys offline. If you suspect a compromise, pause releases, identify affected versions and notify users through a trusted channel.
