# ADR-0008 control 7: deliberately vulnerable branch

Status: isolated experiment on `deliberately-vulnerable-control7`. **Do not deploy or cherry-pick the injected commit.** `main` has no code change from this experiment.

## Model

The mutation test asks whether a realistic-looking, two-line change in a deployed service is detected without changing the security assertions or thresholds. It follows a verified green baseline, not a hypothetical attack.

| Stage | Commit | Evidence |
| --- | --- | --- |
| Protected baseline | `a1e1f15eaebfba02cdb2e7ed70e62d45090e8e84` | [47/47 passing on main](https://github.com/malakanir/ticketing-engine/actions/runs/50602730449) |
| Deliberately vulnerable | `1d4034edef1ca7ada4f6b8f602724777922390c1` | [44 pass / 3 fail — expected CI regression](https://github.com/malakanir/ticketing-engine/actions/runs/50608437484) |
| Restored authorization | `623539544806c52a890703f207574a91a5f98d2c` | [47/47 passing — CI recovery](https://github.com/malakanir/ticketing-engine/actions/runs/50609057974) |

## Injected mutation

In the deployed payments container, after authenticating a buyer bearer token, the charge handler replaces the verified JWT subject with the optional JSON `accountId`. This permits an authenticated buyer to attribute a new charge to an administrator; a replay omitting that JSON field can create a separate charge because the idempotency hash changes. Token verification and buyer-role enforcement intentionally remain enabled.

The two production lines are restored by the revert. No test was relaxed to produce either outcome.

## Results

The vulnerable run completed with 44 passes and 3 failures, and exits nonzero. The build and readiness checks passed. Its intended detections are:

- `security_control4_charge_subject_not_json_account_id`: HTTP 201 but the account is the attacker-supplied administrator instead of the buyer's verified subject.
- `security_control4_charge_replay_ignores_account_id_field`: HTTP 201 for the replay but a different charge ID.

The same vulnerable run also reports `security_control5_enumeration_burst_alerts_within_60s` failing: no alert after 60 seconds. Its cause is not established; it is not counted as detection of the charge mutation. On recovery, all 47 original assertions pass and the same burst case produces an alert for 10 resources after 16 ms. One passing repeat does not diagnose the earlier timeout, so that additional failure remains an explicitly observed, unclassified intermittent case rather than a claimed reliability result.

## Reproduce

Use a clean Compose environment; do not point the harness at production or retain test volumes between runs:

```sh
# Repeat each stage in a disposable checkout with its own clean Compose state.
git checkout 1d4034edef1ca7ada4f6b8f602724777922390c1
docker compose --profile apps up -d --build
node security/run-security-tests.mjs  # must exit nonzero and detect the ownership regression
docker compose down -v --remove-orphans

git checkout 623539544806c52a890703f207574a91a5f98d2c
docker compose --profile apps up -d --build
node security/run-security-tests.mjs  # passes 47/47 without modifying a test
docker compose down -v --remove-orphans
```

The GitHub Actions workflow performs this sequence on each pushed commit and always removes its test data. Treat branch protection for `main` as the enforcement mechanism; do not merge the vulnerable commit alone.
