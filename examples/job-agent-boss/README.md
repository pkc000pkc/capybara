# job-agent-boss

Deterministic BOSS直聘 (zhipin.com) geek-side flow for Capybara job-agent experiments.

This package is **not** wired into Capybara's model-driven runtime loop. A weak local
9B model is expected later; matching / drafting stay behind explicit hooks so the
browser steps remain fixed.

## Steps

1. **search** — open geek job list, fetch `/wapi/zpgeek/...` inside the browser session
2. **prepare_message** — open chat / job greeting UI, fill placeholder text, **stop before send**
3. **listen** — read conversation list + optional history (DOM / historyMsg API)

## Browser / session

Preferred long-term driver decision was Lightpanda. BOSS login for this verification
lives in the user's desktop Edge profile. Lightpanda has no Edge profile, so this
package drives **Playwright over CDP**:

- `connect` mode: attach to an already-running browser with
  `--remote-debugging-port` (Edge or Lightpanda)
- `launch` mode: start a dedicated Edge/Chromium profile (no reuse of the live
  Edge session unless you point `user_data_dir` yourself)

Attaching to a normal Edge window **requires** that Edge was started with a
debugging port. This code will not restart the user's Edge.

If CDP is unavailable, `run` can fall back to an **in-memory Edge cookie bridge**:
decrypt zhipin cookies from the local Edge profile via DPAPI, inject them into a
fresh Playwright Edge context, and never print/write cookie values. Pass
`--require-cdp` to disable that fallback.

## Safety

- Default `dry_run=True`: never click send / never press Enter in the composer
- Never log cookie values, tokens, or Authorization headers
- Captcha / security-check pages are recorded and aborted (no bypass)

## Setup (Windows desktop)

```bat
py -3.12 -m pip install -r requirements.txt
py -3.12 -m playwright install msedge
```

## Verify

```bat
py -3.12 -m boss_flow.cli probe
py -3.12 -m boss_flow.cli run --cdp http://127.0.0.1:9222 --query "Java" --city 101010100 --dry-run
```

`probe` only checks local Edge process / CDP port / cookie *host presence*.
