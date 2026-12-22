---
"@plusplusoneplusplus/coc-native": major
"@plusplusoneplusplus/forge": major
"@plusplusoneplusplus/coc": patch
---

The SSH and Dev Tunnel remote-server connectors now run on Rust cores in coc-native (`createSshConnectorCore`, `createDevTunnelConnectorCore`, `createConnectorHealthWait`): state, generation guards, retry backoff and jitter, the six-hour Dev Tunnel renewal, error texts and log lines. Their Node shells moved into coc (`server/servers/ssh-connector.ts`, `devtunnel-connector.ts`) and keep the same options and test hooks. forge drops its `connectors` export; coc-native drops the `forgeConnectors*` parser functions, which only those connectors used.
