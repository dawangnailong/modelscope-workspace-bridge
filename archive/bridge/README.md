# Archived: cookie-mirroring bridge channel (v0.2.0)

This directory holds the removed "bridge" channel of modelscope-workspace-bridge
as it existed in commit 8c51020 (before v0.3.0). It is kept for reference only
and is not loaded or tested by the active extension/relay.

What the bridge channel did:

- `extension/background.js` read gateway cookies (`chrome.cookies.getAll`) for
  `*.dsw-gateway-cn-hangzhou.data.aliyun.com` and POSTed them to the relay's
  `/sync` endpoint.
- `extension/content.js` + `extension/inject.js` scanned the ModelScope
  workspace page for `maas` version / `/v1/notebooks/paid/get` response shape
  and reported gateway hosts, so the adapter could stop on protocol drift.
- `relay/relay.py` kept mirrored cookies and the gateway base in memory and
  called the gateway `-proxy-9806` API (`/v1/shell/exec`, `/v1/file/*`,
  `/v1/system`) with a `Cookie` header from the relay process.
- Tests: `tests/test_bridge.py`, `tests/ext_harness.js`,
  `tests/run_ext_harness.py`.

Why it was archived:

- The supported deployment is IDE mode only: the browser extension keeps a
  `-proxy-8090` web-terminal tab open and executes jobs same-origin inside it.
  No cookie ever leaves the browser, so the extension no longer requests the
  `cookies` permission and the relay never sees cloud credentials.
- During live testing the gateway session cookies were found to be split per
  host form (`dsw_gateway_token` on the bare gateway path form,
  `custom_dsw_gateway_token` on the `<instance>-proxy-<port>` host form) and
  the session token expired within minutes, making cookie mirroring fragile.

Files here are verbatim copies of `git show 8c51020:<path>`; paths inside them
were not adjusted and the tests are not runnable in place.
