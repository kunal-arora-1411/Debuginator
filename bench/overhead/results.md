# Overhead: the same service without telemetry, with BugBuster and with OpenTelemetry

20,000 requests per run (after 2,000 warm-up requests, whose errors, spans and records are counted too), 32 at a time, median of 5 runs, each in a fresh process.

**Machine:** 13th Gen Intel(R) Core(TM) i5-13500H, 16 cores · linux · Node 22.23.4

### clean: no request fails

| | Time for all requests | Requests/s | Latency p50 / p99 | App CPU per request | Event-loop delay p99 / max | Final flush | Peak memory | Agent CPU | Sent | Records for the backend | Errors counted | Request logs delivered |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| No telemetry | 1,059 ms | 18,879 | 1.5 ms / 5.6 ms | 48.9 µs | 3.1 ms / 7.6 ms | — | 71 MB | — | — | — | — | — |
| BugBuster, direct | 937 ms (-11.5%) | 21,337 | 1.2 ms / 5.1 ms | 49.1 µs (+0.3%) | 3.3 ms / 7.2 ms | 0.7 ms | 77 MB | — | — | 0 | 0 of 0 | — |
| BugBuster, via Agent | 976 ms (-7.9%) | 20,497 | 1.2 ms / 4.9 ms | 51.3 µs (+4.8%) | 3.5 ms / 6.5 ms | 0.7 ms | 77 MB | 0.0 ms | — | 0 | 0 of 0 | — |
| BugBuster + request logs, direct | 1,022 ms (-3.5%) | 19,567 | 1.3 ms / 6.4 ms | 73.5 µs (+50.2%) | 5.0 ms / 8.9 ms | 5.7 ms | 116 MB | — | 6.9 MB | 22,000 | 0 of 0 | 22,000 of 22,000 |
| BugBuster + request logs, via Agent | 963 ms (-9.1%) | 20,761 | 1.2 ms / 5.8 ms | 62.0 µs (+26.7%) | 4.8 ms / 8.2 ms | 1.8 ms | 101 MB | 510 ms | 1003.0 KB | 22,000 | 0 of 0 | 22,000 of 22,000 |
| BugBuster + request logs grouped, direct | 850 ms (-19.7%) | 23,517 | 1.1 ms / 5.0 ms | 49.4 µs (+0.9%) | 3.6 ms / 11.9 ms | 20.5 ms | 77 MB | — | 2.3 KB | 5 | 0 of 0 | 22,000 of 22,000 counted, 4 full lines |
| BugBuster + request logs grouped, via Agent | 948 ms (-10.5%) | 21,094 | 1.1 ms / 6.7 ms | 54.2 µs (+10.7%) | 5.0 ms / 12.3 ms | 7.1 ms | 76 MB | 60.0 ms | 797 B | 5 | 0 of 0 | 22,000 of 22,000 counted, 4 full lines |
| OpenTelemetry (OTLP/protobuf) | 1,138 ms (+7.4%) | 17,571 | 1.3 ms / 8.3 ms | 78.1 µs (+59.5%) | 6.5 ms / 22.1 ms | 5.7 ms | 101 MB | — | 6.3 MB | 22,000 | 0 of 0 | — |

### some: 1 in 10 requests fails (10 kinds of error)

| | Time for all requests | Requests/s | Latency p50 / p99 | App CPU per request | Event-loop delay p99 / max | Final flush | Peak memory | Agent CPU | Sent | Records for the backend | Errors counted | Request logs delivered |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| No telemetry | 973 ms | 20,556 | 1.4 ms / 5.0 ms | 46.9 µs | 3.2 ms / 6.8 ms | — | 72 MB | — | — | — | — | — |
| BugBuster, direct | 966 ms (-0.7%) | 20,699 | 1.1 ms / 5.5 ms | 58.4 µs (+24.5%) | 5.0 ms / 12.6 ms | 21.8 ms | 80 MB | — | 3.4 KB | 3 | 2,200 of 2,200 | — |
| BugBuster, via Agent | 921 ms (-5.4%) | 21,721 | 1.1 ms / 5.1 ms | 56.2 µs (+19.8%) | 4.3 ms / 9.3 ms | 6.4 ms | 78 MB | 80.0 ms | 933 B | 3 | 2,200 of 2,200 | — |
| BugBuster + request logs, direct | 1,205 ms (+23.9%) | 16,597 | 1.4 ms / 9.4 ms | 82.6 µs (+76.2%) | 9.5 ms / 15.6 ms | 5.8 ms | 116 MB | — | 7.0 MB | 22,003 | 2,200 of 2,200 | 22,000 of 22,000 |
| BugBuster + request logs, via Agent | 1,124 ms (+15.5%) | 17,795 | 1.4 ms / 6.6 ms | 69.0 µs (+47.3%) | 5.5 ms / 8.2 ms | 2.1 ms | 100 MB | 510 ms | 1.0 MB | 22,003 | 2,200 of 2,200 | 22,000 of 22,000 |
| BugBuster + request logs grouped, direct | 1,022 ms (+5.1%) | 19,564 | 1.2 ms / 7.5 ms | 75.3 µs (+60.6%) | 5.8 ms / 16.3 ms | 11.9 ms | 92 MB | — | 870.5 KB | 2,208 | 2,200 of 2,200 | 22,000 of 22,000 counted, 2,204 full lines |
| BugBuster + request logs grouped, via Agent | 1,043 ms (+7.1%) | 19,184 | 1.2 ms / 6.2 ms | 69.3 µs (+47.9%) | 5.1 ms / 9.1 ms | 3.7 ms | 84 MB | 190 ms | 110.5 KB | 2,208 | 2,200 of 2,200 | 22,000 of 22,000 counted, 2,204 full lines |
| OpenTelemetry (OTLP/protobuf) | 1,275 ms (+31.1%) | 15,685 | 1.4 ms / 8.9 ms | 88.0 µs (+87.7%) | 7.8 ms / 25.5 ms | 7.0 ms | 103 MB | — | 8.7 MB | 22,000 | 2,200 of 2,200 | — |

### storm: every request fails, same error (an outage)

| | Time for all requests | Requests/s | Latency p50 / p99 | App CPU per request | Event-loop delay p99 / max | Final flush | Peak memory | Agent CPU | Sent | Records for the backend | Errors counted | Request logs delivered |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| No telemetry | 835 ms | 23,954 | 1.0 ms / 5.3 ms | 46.2 µs | 3.8 ms / 7.7 ms | — | 71 MB | — | — | — | — | — |
| BugBuster, direct | 1,176 ms (+40.9%) | 17,003 | 1.5 ms / 6.5 ms | 72.8 µs (+57.3%) | 5.9 ms / 11.4 ms | 18.2 ms | 85 MB | — | 3.4 KB | 3 | 22,000 of 22,000 | — |
| BugBuster, via Agent | 1,165 ms (+39.6%) | 17,165 | 1.4 ms / 6.8 ms | 72.1 µs (+56.0%) | 6.1 ms / 10.1 ms | 5.7 ms | 83 MB | 60.0 ms | 940 B | 3 | 22,000 of 22,000 | — |
| BugBuster + request logs, direct | 1,634 ms (+95.7%) | 12,240 | 2.0 ms / 8.8 ms | 104.2 µs (+125.4%) | 8.7 ms / 12.5 ms | 9.4 ms | 113 MB | — | 7.0 MB | 22,003 | 22,000 of 22,000 | 22,000 of 22,000 |
| BugBuster + request logs, via Agent | 1,561 ms (+87.0%) | 12,811 | 1.8 ms / 7.9 ms | 93.5 µs (+102.1%) | 6.8 ms / 9.6 ms | 5.4 ms | 100 MB | 530 ms | 1010.2 KB | 22,003 | 22,000 of 22,000 | 22,000 of 22,000 |
| BugBuster + request logs grouped, direct | 1,531 ms (+83.4%) | 13,061 | 1.9 ms / 8.9 ms | 96.3 µs (+108.2%) | 8.3 ms / 12.2 ms | 8.4 ms | 113 MB | — | 7.3 MB | 22,004 | 22,000 of 22,000 | 22,000 of 22,000 counted, 22,000 full lines |
| BugBuster + request logs grouped, via Agent | 1,570 ms (+88.1%) | 12,738 | 2.0 ms / 8.3 ms | 96.7 µs (+109.0%) | 7.6 ms / 13.9 ms | 3.1 ms | 100 MB | 520 ms | 1012.1 KB | 22,004 | 22,000 of 22,000 | 22,000 of 22,000 counted, 22,000 full lines |
| OpenTelemetry (OTLP/protobuf) | 2,436 ms (+191.8%) | 8,209 | 2.8 ms / 17.1 ms | 147.5 µs (+219.0%) | 14.9 ms / 32.6 ms | 12.0 ms | 138 MB | — | 30.7 MB | 22,000 | 22,000 of 22,000 | — |
