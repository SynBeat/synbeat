# Control outbound network access

English · [简体中文](zh-CN/cloud-network-egress.md)

The sandbox routes HTTP and HTTPS through a loopback proxy. The proxy authenticates to a gateway over TLS using a short-lived execution grant. Keep sandbox containers off public Docker bridges. This route supports HTTP and CONNECT tunnels. It does not provide general UDP access.

## Approvals and destination checks

A restricted run can request approval for a single HTTP request or a CONNECT tunnel to a host and port. A tunnel may carry multiple encrypted requests. Approval cannot constrain individual files or URLs inside it. Full access skips individual prompts for that conversation until changed. Changing the mode affects subsequent connections. Existing connections and pending approvals keep their original rules.

The gateway checks DNS results and blocks private and reserved targets, including addresses that lead back to the Hub. Add other blocked hostnames to `SYNBEAT_EGRESS_DENIED_HOSTS`. Execution grants expire independently of the saved mode. Completion, cancellation and expiry revoke access and close connections.

## Enable the gateway

1. Upgrade the Hub with `SYNBEAT_SANDBOX_PUBLIC_NETWORK=false`.
2. Rebuild `deploy/model-gateway.Dockerfile` and enable `SYNBEAT_SANDBOX_PUBLIC_NETWORK=true` on the gateway. Preserve the Hub connection and TLS configuration. Use a non-root user and read-only root filesystem.
3. Build `deploy/runtime-executor.Dockerfile`, pin its digest in `SYNBEAT_RUNTIME_IMAGE` and use [gVisor](linux-sandbox-beta.md).
4. Configure `SYNBEAT_HUB_PUBLIC_URL`, `SYNBEAT_SANDBOX_GATEWAY_CONTAINER`, the HTTPS `SYNBEAT_MODEL_GATEWAY_URL` and `SYNBEAT_MODEL_GATEWAY_CA_CERT`. Enable the public network flag on the Hub, restart it and replace warm sandboxes.
5. Check `GET /.well-known/synbeat-egress` for `egressProxyVersion: 1` and verify the runtime reports `ready.approvalPolicyVersion=1` and `ready.egressProxyVersion=1`. Confirm `hub_capabilities.cloud_permission_modes=true` before enabling client controls.

To roll back, disable access on the Hub first, then disable it on the gateway and retire old sandboxes. Explicitly review policies for groups that can no longer start.
