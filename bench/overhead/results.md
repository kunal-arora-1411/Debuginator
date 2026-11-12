# Overhead: the same service without telemetry, with BugBuster and with OpenTelemetry

20,000 requests per run (after 2,000 warm-up requests, whose errors, spans and records are counted too), 32 at a time, median of 5 runs, each in a fresh process.

**Machine:** 13th Gen Intel(R) Core(TM) i5-13500H, 16 cores · linux · Node 22.23.4

### clean: no request fails

| | Time for all requests | Requests/s | Latency p50 / p99 | App CPU per request | Event-loop delay p99 / max | Final flush | Peak memory | Agent CPU | Sent | Records for the backend | Errors counted | Request logs delivered |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| No telemetry | 682 ms | 29,317 | 1.1 ms / 2.5 ms | 29.7 µs | 1.6 ms / 2.3 ms | — | 71 MB | — | — | — | — | — |
| BugBuster, direct | 569 ms (-16.7%) | 35,174 | 0.9 ms / 2.3 ms | 29.1 µs (-1.9%) | 1.7 ms / 2.7 ms | 0.6 ms | 76 MB | — | — | 0 | 0 of 0 | — |
| BugBuster, via Agent | 598 ms (-12.4%) | 33,467 | 0.9 ms / 2.5 ms | 30.5 µs (+2.8%) | 1.6 ms / 2.0 ms | 0.6 ms | 76 MB | 0.0 ms | — | 0 | 0 of 0 | — |
| BugBuster + request logs, direct | 659 ms (-3.3%) | 30,331 | 0.8 ms / 3.5 ms | 46.3 µs (+56.1%) | 2.9 ms / 3.5 ms | 5.9 ms | 116 MB | — | 8.3 MB | 22,000 | 0 of 0 | 22,000 of 22,000 |
| BugBuster + request logs, via Agent | 578 ms (-15.2%) | 34,583 | 0.8 ms / 3.0 ms | 38.6 µs (+30.0%) | 2.3 ms / 3.5 ms | 3.1 ms | 101 MB | 330 ms | 997.4 KB | 22,000 | 0 of 0 | 22,000 of 22,000 |
| BugBuster + request logs grouped, direct | 539 ms (-20.9%) | 37,086 | 0.8 ms / 2.4 ms | 30.3 µs (+2.0%) | 1.8 ms / 8.3 ms | 13.4 ms | 76 MB | — | 2.2 KB | 5 | 0 of 0 | 22,000 of 22,000 counted, 4 full lines |
| BugBuster + request logs grouped, via Agent | 543 ms (-20.4%) | 36,811 | 0.8 ms / 2.4 ms | 30.9 µs (+4.0%) | 1.8 ms / 3.2 ms | 4.1 ms | 76 MB | 40.0 ms | 754 B | 5 | 0 of 0 | 22,000 of 22,000 counted, 4 full lines |
| OpenTelemetry (OTLP/protobuf) | 650 ms (-4.8%) | 30,781 | 0.7 ms / 4.4 ms | 43.3 µs (+45.9%) | 4.1 ms / 9.4 ms | 4.2 ms | 101 MB | — | 6.3 MB | 22,000 | 0 of 0 | — |

### some: 1 in 10 requests fails (10 kinds of error)

| | Time for all requests | Requests/s | Latency p50 / p99 | App CPU per request | Event-loop delay p99 / max | Final flush | Peak memory | Agent CPU | Sent | Records for the backend | Errors counted | Request logs delivered |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| No telemetry | 601 ms | 33,277 | 1.0 ms / 2.2 ms | 27.5 µs | 1.5 ms / 1.8 ms | — | 72 MB | — | — | — | — | — |
| BugBuster, direct | 476 ms (-20.8%) | 42,039 | 0.6 ms / 2.4 ms | 30.3 µs (+10.2%) | 1.8 ms / 8.1 ms | 13.2 ms | 76 MB | — | 3.4 KB | 3 | 2,200 of 2,200 | — |
| BugBuster, via Agent | 467 ms (-22.2%) | 42,782 | 0.6 ms / 2.4 ms | 29.4 µs (+6.9%) | 1.9 ms / 2.9 ms | 4.2 ms | 76 MB | 30.0 ms | 935 B | 3 | 2,200 of 2,200 | — |
| BugBuster + request logs, direct | 663 ms (+10.3%) | 30,183 | 0.8 ms / 3.3 ms | 45.0 µs (+64.0%) | 3.0 ms / 4.1 ms | 7.6 ms | 117 MB | — | 8.4 MB | 22,003 | 2,200 of 2,200 | 22,000 of 22,000 |
| BugBuster + request logs, via Agent | 609 ms (+1.3%) | 32,851 | 0.8 ms / 2.7 ms | 39.4 µs (+43.3%) | 2.6 ms / 3.1 ms | 3.8 ms | 101 MB | 320 ms | 1018.2 KB | 22,003 | 2,200 of 2,200 | 22,000 of 22,000 |
| BugBuster + request logs grouped, direct | 571 ms (-5.0%) | 35,022 | 0.7 ms / 3.3 ms | 42.6 µs (+55.0%) | 2.6 ms / 8.4 ms | 8.2 ms | 89 MB | — | 951.7 KB | 2,208 | 2,200 of 2,200 | 22,000 of 22,000 counted, 2,204 full lines |
| BugBuster + request logs grouped, via Agent | 533 ms (-11.4%) | 37,552 | 0.7 ms / 2.6 ms | 36.1 µs (+31.4%) | 2.0 ms / 3.2 ms | 7.4 ms | 85 MB | 70.0 ms | 106.2 KB | 2,208 | 2,200 of 2,200 | 22,000 of 22,000 counted, 2,204 full lines |
| OpenTelemetry (OTLP/protobuf) | 695 ms (+15.7%) | 28,771 | 0.7 ms / 5.0 ms | 48.6 µs (+77.0%) | 5.1 ms / 9.6 ms | 4.5 ms | 106 MB | — | 8.7 MB | 22,000 | 2,200 of 2,200 | — |

### storm: every request fails, same error (an outage)

| | Time for all requests | Requests/s | Latency p50 / p99 | App CPU per request | Event-loop delay p99 / max | Final flush | Peak memory | Agent CPU | Sent | Records for the backend | Errors counted | Request logs delivered |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| No telemetry | 533 ms | 37,528 | 0.7 ms / 2.5 ms | 31.1 µs | 1.7 ms / 3.1 ms | — | 71 MB | — | — | — | — | — |
| BugBuster, direct | 796 ms (+49.3%) | 25,128 | 1.1 ms / 3.2 ms | 49.4 µs (+58.6%) | 2.9 ms / 9.3 ms | 14.5 ms | 83 MB | — | 3.4 KB | 3 | 22,000 of 22,000 | — |
| BugBuster, via Agent | 837 ms (+57.0%) | 23,899 | 1.1 ms / 3.5 ms | 50.8 µs (+63.1%) | 3.3 ms / 4.5 ms | 5.3 ms | 83 MB | 40.0 ms | 941 B | 3 | 22,000 of 22,000 | — |
| BugBuster + request logs, direct | 1,051 ms (+97.3%) | 19,023 | 1.4 ms / 4.5 ms | 67.4 µs (+116.5%) | 4.2 ms / 6.9 ms | 4.7 ms | 113 MB | — | 8.4 MB | 22,003 | 22,000 of 22,000 | 22,000 of 22,000 |
| BugBuster + request logs, via Agent | 999 ms (+87.4%) | 20,022 | 1.3 ms / 4.4 ms | 60.2 µs (+93.3%) | 4.2 ms / 5.9 ms | 4.5 ms | 100 MB | 360 ms | 1004.6 KB | 22,003 | 22,000 of 22,000 | 22,000 of 22,000 |
| BugBuster + request logs grouped, direct | 1,052 ms (+97.4%) | 19,007 | 1.4 ms / 5.0 ms | 68.5 µs (+120.1%) | 4.5 ms / 7.3 ms | 5.8 ms | 114 MB | — | 8.7 MB | 22,004 | 22,000 of 22,000 | 22,000 of 22,000 counted, 22,000 full lines |
| BugBuster + request logs grouped, via Agent | 1,117 ms (+109.6%) | 17,903 | 1.5 ms / 5.2 ms | 68.2 µs (+119.1%) | 4.6 ms / 7.1 ms | 2.9 ms | 101 MB | 380 ms | 1006.6 KB | 22,004 | 22,000 of 22,000 | 22,000 of 22,000 counted, 22,000 full lines |
| OpenTelemetry (OTLP/protobuf) | 1,776 ms (+233.2%) | 11,264 | 2.0 ms / 15.8 ms | 107.1 µs (+244.0%) | 15.0 ms / 20.6 ms | 10.2 ms | 129 MB | — | 30.7 MB | 22,000 | 22,000 of 22,000 | — |
