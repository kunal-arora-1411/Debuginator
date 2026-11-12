# Overhead: the same service without telemetry, with BugBuster and with OpenTelemetry

20,000 requests per run (after 2,000 warm-up requests, whose errors, spans and records are counted too), 32 at a time, median of 5 runs, each in a fresh process.

**Machine:** 13th Gen Intel(R) Core(TM) i5-13500H, 16 cores · linux · Node 22.23.4

### clean: no request fails

| | Time for all requests | Requests/s | Latency p50 / p99 | App CPU per request | Event-loop delay p99 / max | Final flush | Peak memory | Agent CPU | Sent | Records for the backend | Errors counted | Request logs delivered |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| No telemetry | 1,368 ms | 14,618 | 2.0 ms / 6.6 ms | 62.5 µs | 2.9 ms / 8.5 ms | — | 71 MB | — | — | — | — | — |
| BugBuster, direct | 1,097 ms (-19.8%) | 18,234 | 1.3 ms / 7.0 ms | 71.0 µs (+13.7%) | 5.1 ms / 8.8 ms | 1.0 ms | 77 MB | — | — | 0 | 0 of 0 | — |
| BugBuster, via Agent | 977 ms (-28.6%) | 20,477 | 1.2 ms / 6.2 ms | 63.8 µs (+2.2%) | 4.8 ms / 8.5 ms | 1.1 ms | 76 MB | 0.0 ms | — | 0 | 0 of 0 | — |
| BugBuster + request logs, direct | 1,688 ms (+23.4%) | 11,846 | 2.2 ms / 9.7 ms | 112.2 µs (+79.5%) | 8.3 ms / 16.0 ms | 7.6 ms | 117 MB | — | 7.9 MB | 22,000 | 0 of 0 | 22,000 of 22,000 |
| BugBuster + request logs, via Agent | 1,568 ms (+14.6%) | 12,756 | 2.1 ms / 8.7 ms | 96.8 µs (+54.9%) | 7.4 ms / 11.4 ms | 5.7 ms | 102 MB | 800 ms | 1005.7 KB | 22,000 | 0 of 0 | 22,000 of 22,000 |
| BugBuster + request logs, buffer sized to keep all | 1,544 ms (+12.8%) | 12,955 | 1.8 ms / 9.1 ms | 102.2 µs (+63.6%) | 7.9 ms / 10.4 ms | 8.0 ms | 117 MB | — | 7.9 MB | 22,000 | 0 of 0 | 22,000 of 22,000 |
| OpenTelemetry (OTLP/protobuf) | 1,309 ms (-4.3%) | 15,280 | 1.4 ms / 9.4 ms | 92.9 µs (+48.6%) | 7.5 ms / 35.6 ms | 8.1 ms | 102 MB | — | 6.3 MB | 22,000 | 0 of 0 | — |

### some: 1 in 10 requests fails (10 kinds of error)

| | Time for all requests | Requests/s | Latency p50 / p99 | App CPU per request | Event-loop delay p99 / max | Final flush | Peak memory | Agent CPU | Sent | Records for the backend | Errors counted | Request logs delivered |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| No telemetry | 1,190 ms | 16,807 | 1.7 ms / 5.5 ms | 58.0 µs | 3.5 ms / 8.2 ms | — | 71 MB | — | — | — | — | — |
| BugBuster, direct | 1,543 ms (+29.7%) | 12,963 | 2.0 ms / 8.0 ms | 91.3 µs (+57.4%) | 6.9 ms / 16.9 ms | 28.5 ms | 78 MB | — | 3.4 KB | 3 | 2,200 of 2,200 | — |
| BugBuster, via Agent | 1,232 ms (+3.6%) | 16,229 | 1.4 ms / 6.9 ms | 76.0 µs (+31.1%) | 5.8 ms / 9.5 ms | 7.4 ms | 77 MB | 90.0 ms | 933 B | 3 | 2,200 of 2,200 | — |
| BugBuster + request logs, direct | 1,870 ms (+57.2%) | 10,694 | 2.3 ms / 11.3 ms | 120.9 µs (+108.4%) | 9.9 ms / 13.4 ms | 7.8 ms | 117 MB | — | 7.9 MB | 22,003 | 2,200 of 2,200 | 22,000 of 22,000 |
| BugBuster + request logs, via Agent | 1,720 ms (+44.6%) | 11,625 | 2.2 ms / 10.1 ms | 107.1 µs (+84.6%) | 8.9 ms / 12.9 ms | 6.9 ms | 102 MB | 840 ms | 1.0 MB | 22,003 | 2,200 of 2,200 | 22,000 of 22,000 |
| BugBuster + request logs, buffer sized to keep all | 1,730 ms (+45.4%) | 11,563 | 2.1 ms / 10.2 ms | 112.9 µs (+94.6%) | 8.6 ms / 14.7 ms | 8.3 ms | 116 MB | — | 7.9 MB | 22,003 | 2,200 of 2,200 | 22,000 of 22,000 |
| OpenTelemetry (OTLP/protobuf) | 1,525 ms (+28.2%) | 13,111 | 1.6 ms / 10.5 ms | 104.2 µs (+79.7%) | 8.7 ms / 31.8 ms | 8.4 ms | 104 MB | — | 8.7 MB | 22,000 | 2,200 of 2,200 | — |

### storm: every request fails, same error (an outage)

| | Time for all requests | Requests/s | Latency p50 / p99 | App CPU per request | Event-loop delay p99 / max | Final flush | Peak memory | Agent CPU | Sent | Records for the backend | Errors counted | Request logs delivered |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| No telemetry | 1,009 ms | 19,813 | 1.3 ms / 6.3 ms | 58.2 µs | 4.5 ms / 8.3 ms | — | 71 MB | — | — | — | — | — |
| BugBuster, direct | 1,825 ms (+80.8%) | 10,961 | 2.3 ms / 10.5 ms | 112.3 µs (+92.8%) | 9.3 ms / 15.1 ms | 24.7 ms | 84 MB | — | 3.4 KB | 3 | 22,000 of 22,000 | — |
| BugBuster, via Agent | 1,910 ms (+89.2%) | 10,472 | 2.4 ms / 10.1 ms | 113.7 µs (+95.3%) | 8.7 ms / 16.5 ms | 7.4 ms | 83 MB | 140 ms | 941 B | 3 | 22,000 of 22,000 | — |
| BugBuster + request logs, direct | 2,510 ms (+148.6%) | 7,969 | 3.5 ms / 12.3 ms | 154.9 µs (+165.9%) | 10.8 ms / 16.0 ms | 7.5 ms | 113 MB | — | 8.0 MB | 22,003 | 22,000 of 22,000 | 22,000 of 22,000 |
| BugBuster + request logs, via Agent | 2,413 ms (+139.1%) | 8,288 | 3.3 ms / 11.4 ms | 143.0 µs (+145.5%) | 10.2 ms / 16.2 ms | 6.6 ms | 101 MB | 740 ms | 1016.3 KB | 22,003 | 22,000 of 22,000 | 22,000 of 22,000 |
| BugBuster + request logs, buffer sized to keep all | 2,537 ms (+151.4%) | 7,882 | 3.4 ms / 13.3 ms | 157.3 µs (+170.1%) | 11.6 ms / 25.6 ms | 12.9 ms | 113 MB | — | 8.0 MB | 22,003 | 22,000 of 22,000 | 22,000 of 22,000 |
| OpenTelemetry (OTLP/protobuf) | 2,864 ms (+183.7%) | 6,983 | 3.3 ms / 19.3 ms | 178.5 µs (+206.4%) | 17.9 ms / 43.5 ms | 15.1 ms | 135 MB | — | 30.7 MB | 22,000 | 22,000 of 22,000 | — |
