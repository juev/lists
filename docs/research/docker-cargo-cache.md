# Docker CI Cargo dependency layer

Third experiment in #522. Only the Docker CI job selects `runtime-cargo-cache`. The default Dockerfile target used by Compose and published images keeps the original Cargo commands and cache mounts. Both targets share the pinned toolchain and scratch runtime configuration. No release workflow change.

The CI dependency layer runs `cargo build --release --locked` against local stubs with the real manifests and lockfiles. It removes the local crates' artifacts with `cargo clean -p`, asserts the stub executable is absent, then builds and copies the real executable from the real sources. Registry and target directories live in the intermediate layer, not in cache mounts that the GHA layer exporter cannot persist.

## Hosted A/B

December 24, 2026 UTC; GitHub `ubuntu-24.04` image `20261129.29.1`, Buildx using the `docker-container` driver. Both variants ran on the same commit in each pair with separate GHA scopes. Times cover the entire Docker job, including cache transfer, smoke and Trivy, excluding queueing.

| Control | Stock job | CI candidate job | Stock → candidate |
| --- | --- | --- | ---: |
| Cold (`4135893`) | [159073416599](https://github.com/juev/lists/actions/runs/51475014210/job/159073416599) | [159073426939](https://github.com/juev/lists/actions/runs/51475018623/job/159073426939) | 4:08 → 4:07 |
| Unchanged and warm (`4135893`) | [159075871065](https://github.com/juev/lists/actions/runs/51475754920/job/159075871065) | [159075885639](https://github.com/juev/lists/actions/runs/51475759428/job/159075885639) | 0:32 → 0:28 |
| Core source change (`4901301`) | [159076631837](https://github.com/juev/lists/actions/runs/51475987329/job/159076631837) | [159076648618](https://github.com/juev/lists/actions/runs/51475991849/job/159076648618) | 3:27 → 3:02 |
| Web source change (`f5a8b65`) | [159079034911](https://github.com/juev/lists/actions/runs/51476695250/job/159079034911) | [159079049361](https://github.com/juev/lists/actions/runs/51476700387/job/159079049361) | 3:19 → 2:47 |

Both source changes recompiled `lists-core` and `lists-web`; stock also recompiled 185 external crates in each case, candidate did not. Both variants passed smoke and checks for the expected new marker in `/lists-web`; the web control also checked that the previous Core marker was absent. In the [lockfile-only control](https://github.com/juev/lists/actions/runs/51477421658/job/159081427612), changing `web/Cargo.lock` invalidated the candidate dependency layer and recompiled 185 external crates. All measured candidate jobs passed Trivy and the original runtime smoke.

The dependency layer was 189,945,742 bytes compressed. Cold export took 14.4 s; on source changes the download took 9.3–18.7 s and extraction 2.2–3.5 s. Source-change whole-job savings were 25–32 s with this overhead included; the unchanged warm and cold pairs showed no material difference. These are individual paired observations, not guarantees. The experiment did not publish a release image or measure arm64.
