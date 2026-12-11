# The SDK contract

What every BugBuster SDK must agree on, whatever language it is written in. Both the Node tests
and each SDK's own tests check these files, so one side cannot drift from the other unnoticed.

| File | What it pins down |
|---|---|
| `envelope-item.schema.json` | The JSON Schema for one line of what an SDK sends |
| `examples.ndjson` | Valid lines of every kind, with and without their optional fields |
| `fingerprints.json` | How an error's fingerprint is calculated |
| `redaction.json` | What is hidden from text before it is sent. An SDK may hide more. |
| `python.ndjson` | A sample of what the Python SDK sends |
| `go.ndjson` | A sample of what the Go SDK sends |

## Changing the wire format

The JSON Schema is generated from the Zod schemas in [`packages/types`](../../packages/types),
which stay the only place to edit. After changing one, regenerate it and commit the result:

```bash
pnpm build
pnpm --filter @bugbusterhq/types schema
```

`pnpm test:unit` fails if you forget, so CI does too.

## Adding an SDK

In the new SDK's tests:

1. Validate what it sends against `envelope-item.schema.json`. The backend trusts errors without
   validating them, so this is where a mistake is caught.
2. Check its fingerprints and redaction against the two `.json` files of cases.
3. Commit a sample of what it sends here, as `<language>.ndjson`. The Node tests check every
   `.ndjson` file in this directory against the Zod schemas.

After changing what the Python SDK sends, regenerate its sample from `sdks/python`:

```bash
uv run python tests/test_contract.py
```

After changing what the Go SDK sends, regenerate its sample from `sdks/go`:

```bash
go test -run TestContractSample -update
```
