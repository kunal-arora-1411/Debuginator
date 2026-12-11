# The SDK contract

What every BugBuster SDK must agree on, whatever language it is written in. Both the Node tests
and each SDK's own tests check these files, so one side cannot drift from the other unnoticed.

| File | What it pins down | Checked by |
|---|---|---|
| `fingerprints.json` | How an error's fingerprint is calculated | Node SDK, Python SDK |
| `redaction.json` | What is hidden from text before it is sent. An SDK may hide more. | Node SDK, Python SDK |
| `python.ndjson` | A sample of what the Python SDK sends | the schemas in `packages/types`, Python SDK |

A new SDK adds its own `<language>.ndjson` here, and the schema test picks it up.

After changing the Python SDK's wire format on purpose, regenerate its sample from `sdks/python`:

```bash
uv run python tests/test_contract.py
```
