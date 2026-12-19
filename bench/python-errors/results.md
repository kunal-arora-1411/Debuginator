# Python error benchmark: results

Made by `run.py` on 2026-12-12. Medians of 5 runs, each in a new process, with the SDKs taking turns. What this measures: [README.md](README.md).

**Machine:** 13th Gen Intel(R) Core(TM) i9-13980HX, Linux 6.18.33.2-microsoft-standard-WSL2, Python 3.12.16. **SDKs:** bugbuster-sdk 0.1.0, sentry-sdk 3.1.0, opentelemetry-sdk 1.46.1.

## steady: 1,000 errors, aiming for 100 a second

Backend 50 ms away.

| SDK | Time per error: p50 | p99 | max | App CPU added, per error | Whole storm took | Errors that arrived | Requests | Sent | Sent, gzipped | Peak memory added |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| BugBuster | **88 µs** | 211 µs | 380 µs | 110 µs | 10.0 s | 1,000 | 2 | 35.5 KB | 3.7 KB | 11 MB |
| Sentry | **1.3 ms** | 2.4 ms | 3.6 ms | 1.6 ms | 15.2 s | 294 (**706 lost**, 706 reported) | 295 | 713.8 KB | 714.6 KB | 29 MB |
| Sentry, without local variables and source lines | **431 µs** | 901 µs | 1.1 ms | 694 µs | 15.1 s | 295 (**705 lost**, 705 reported) | 296 | 353.4 KB | 353.4 KB | 28 MB |
| OpenTelemetry | **330 µs** | 693 µs | 5.5 ms | 387 µs | 10.1 s | 1,000 | 2 | 1.3 MB | 69.5 KB | 23 MB |

## storm: 50,000 errors, aiming for 10,000 a second

Backend 0 ms away.

| SDK | Time per error: p50 | p99 | max | App CPU added, per error | Whole storm took | Errors that arrived | Requests | Sent | Sent, gzipped | Peak memory added |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| BugBuster | **25 µs** | 58 µs | 564 µs | 26 µs | 5.0 s | 50,000 | 1 | 1.9 KB | 815 B | 12 MB |
| Sentry | **1.7 ms** | 2.8 ms | 11.5 ms | 1.9 ms | 86.9 s | 39,746 (**10,254 lost**, 10,254 reported) | 39,747 | 94.0 MB | 94.1 MB | 31 MB |
| Sentry, without local variables and source lines | **303 µs** | 491 µs | 5.0 ms | 312 µs | 15.9 s | 104 (**49,896 lost**, 49,896 reported) | 105 | 124.9 KB | 124.9 KB | 30 MB |
| OpenTelemetry | **173 µs** | 475 µs | 11.5 ms | 207 µs | 10.8 s | 50,000 | 98 | 62.7 MB | 3.0 MB | 24 MB |

## many-kinds: 50,000 errors, aiming for 10,000 a second

Backend 0 ms away.

| SDK | Time per error: p50 | p99 | max | App CPU added, per error | Whole storm took | Errors that arrived | Requests | Sent | Sent, gzipped | Peak memory added |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| BugBuster | **27 µs** | 72 µs | 731 µs | 36 µs | 5.3 s | 50,000 | 5 | 2.3 MB | 140.2 KB | 20 MB |
| Sentry | **1.9 ms** | 3.3 ms | 16.4 ms | 2.1 ms | 98.9 s | 40,384 (**9,616 lost**, 9,616 reported) | 40,385 | 96.4 MB | 96.6 MB | 37 MB |
| Sentry, without local variables and source lines | **311 µs** | 593 µs | 10.0 ms | 323 µs | 16.6 s | 107 (**49,893 lost**, 49,893 reported) | 108 | 129.1 KB | 129.1 KB | 35 MB |
| OpenTelemetry | **186 µs** | 839 µs | 14.4 ms | 235 µs | 12.4 s | 50,000 | 98 | 63.1 MB | 3.4 MB | 30 MB |

## web: a FastAPI app, with one uvicorn worker

p50 and p99 at 50 requests a second. Backend 50 ms away.

| SDK | Failing request: p50 | p99 | Most failing requests a second | Errors that arrived | Healthy request: p50 | p99 | Most healthy requests a second |
|---|---:|---:|---:|---:|---:|---:|---:|
| no telemetry (baseline) | 1.85 ms | 2.93 ms | 1,008 | — | 0.83 ms | 1.92 ms | 6,889 |
| BugBuster | 1.87 ms | 2.66 ms | 901 | 100% | 0.80 ms | 1.39 ms | 6,894 |
| Sentry | 9.53 ms | 19.07 ms | 101 | 33% | 1.03 ms | 1.77 ms | 3,208 |
| Sentry, without local variables and source lines | 3.15 ms | 4.23 ms | 392 | 12% | 1.13 ms | 2.07 ms | 3,179 |
| OpenTelemetry | 2.67 ms | 4.23 ms | 483 | 100% | 1.09 ms | 1.98 ms | 2,464 |

The healthy-request columns measure the work each SDK does on every request, not error reporting. Sentry's FastAPI integration wraps every request, and OpenTelemetry's FastAPI instrumentation records a span for each one. BugBuster does not look at requests yet, which is why it matches the baseline; that will change once it links errors to requests.
