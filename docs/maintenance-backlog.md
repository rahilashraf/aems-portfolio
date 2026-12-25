# Maintenance backlog

Low-severity follow-ups, test-quality items and verification gaps from the independent reviews of
Phase R1. Nothing here blocks the current roadmap phase, and nothing is marked resolved without a
merged change that resolves it; items corrected in a pull request that is not yet merged say so.

- **Not a vulnerability tracker.** This repository is public. Entries are summarised at the level
  of the affected area, without reproduction steps. Report suspected vulnerabilities privately as
  described in [SECURITY.md](../SECURITY.md#reporting-a-vulnerability), never here or in a
  public issue.
- **Accepted limitations** are documented in [SECURITY.md](../SECURITY.md#known-security-limitations)
  and [ADR-0020](adr/0020-frontend-architecture.md); they are listed here only so that every
  review identifier is accounted for.
- **Fixes need their own authorization.** Each open item is remediated in a separately authorized
  batch; the proposed batch below is a recommendation.

## Identifiers

Reviews reused short labels (L1, I1 and so on), so each identifier carries the review round as a
prefix. The same number in two rounds means two different findings.

| Prefix | Review |
|---|---|
| `SR1` | First independent security review of R1b (pull request #22) |
| `CR` | Review of the R1b corrections M1, M2 and T1 (pull request #22) |
| `FR` | Final independent review of R1b at its approved head (pull request #22) |
| `INF` | Test and CI infrastructure, found during R1b |
| `R1C` | Local verification of R1c |
| `DEP` | Dependency audit (`pnpm audit`, `pip-audit`) |

Severity uses Critical, High, Medium, Low and Info. Classes: **defect** (should be fixed),
**test** (test quality or determinism), **docs**, **hardening** (no known exploit; reduces risk
or improves robustness), **verification gap** (behaviour not yet confirmed by a test),
**accepted** (deliberate limitation), **dependency** (an advisory in a third-party package) and
**re-triage** (original description not available).

Proposed batches: **M-A**, an R1 maintenance batch (frontend and tests); **M-B**, a backend
batch that needs an API contract decision; **INF**, test infrastructure; **DEP**, a separately
authorized dependency update.

## Open items

| ID | Severity | Area and summary | Class | Source | Dependencies | Proposed batch |
|---|---|---|---|---|---|---|
| SR1-L1 | Low | CSRF cookie handling in the browser: an unexpected cookie value should be handled without an exception | defect | SR1 | None | M-A |
| SR1-L2 | Low | Frontend API requests have no client-side timeout | defect | SR1 | None | M-A |
| SR1-L3 | Low | Password change is not serialised with session refresh across tabs (fails safe: the browser signs out; see SECURITY.md) | defect | SR1; confirmed in CR | None | M-A |
| SR1-L4 | Low | Post-sign-in redirect validation: make its path checks more robust (no bypass found) | hardening | SR1; re-checked in CR | None | M-A |
| SR1-I5 | Info | A backend security test can fail intermittently because of a random request-id value | test | SR1 | None | M-A |
| SR1-T2 | Low | Test-quality finding; original description not available | re-triage | SR1 | Re-review | Re-triage |
| SR1-T3 | Low | Test-quality finding; original description not available | re-triage | SR1 | Re-review | Re-triage |
| SR1-T4 | Low | Test-quality finding; original description not available | re-triage | SR1 | Re-review | Re-triage |
| SR1-I1 | Info | Informational finding; original description not available | re-triage | SR1 | Re-review | Re-triage |
| SR1-I2 | Info | Informational finding; original description not available | re-triage | SR1 | Re-review | Re-triage |
| SR1-I3 | Info | Informational finding; original description not available | re-triage | SR1 | Re-review | Re-triage |
| SR1-I4 | Info | Informational finding; original description not available | re-triage | SR1 | Re-review | Re-triage |
| SR1-I6 | Info | Informational finding; original description not available | re-triage | SR1 | Re-review | Re-triage |
| CR-1 | Low | Every normal sign-out records an `auth.refresh.rejected` security event, which adds noise to a signal used to spot token misuse (SECURITY.md, sign-out) | defect | CR | API contract decision | M-B |
| CR-2 | Low | Sign-out availability when the session-renewal endpoint is rate-limited or failing (nothing is left half-revoked) | hardening | CR | None | M-A |
| CR-3 | Low | Password reset page: an older in-flight submission can mark a newer reset link as unusable (availability only) | defect | CR | None | M-A |
| CR-4 | Low | Some frontend unit tests check that nothing happened after a fixed short wait, so they could pass without exercising the behaviour | test | CR | None | M-A |
| CR-5 | Low | One CSRF browser test makes an assertion inside a response listener instead of the test body | test | CR | None | M-A |
| CR-8 | Info | No automated accessibility check on the reset page's invalid-link state | verification gap | CR | None | M-A |
| CR-9 | Low | Session renewal interrupted mid-request can end the session (fails safe; see SECURITY.md, browsers without Web Locks) | hardening | CR | Owner decision | Separate decision |
| FR-L1 | Low | A dedicated end-to-end sign-in account has no headroom under the per-account login limit when CI retries a test | test | FR | None | M-A |
| FR-L2 | Low | Session restore: order of the identity check relative to accepting the restored session in memory (nothing is displayed or cached before the check) | hardening | FR | None | M-A |
| FR-I1 | Info | A sign-in that completes after the user has left the sign-in page still navigates to the signed-in pages | defect | FR | None | M-A |
| FR-V1 | — | Back/forward-cache restores and duplicated-tab `sessionStorage` copies are not exercised in a real browser | verification gap | FR | None | M-A |
| R1C-1 | Low | After an in-app sign-out, the screen-reader route announcement can keep the previous page's title (the user's own organization) instead of announcing the signed-out page; timing-dependent, and one WebKit sign-out browser test fails intermittently because of it | defect | R1C | None | M-A |
| R1C-2 | Info | Six redesign documents (`docs/redesign/`) still show the status "Proposed (Phase R0, pending review)" although Phase R0 was approved (pull request #13) | docs | R1C review | None | M-A |
| DEP-1 | Low | A development-only linting dependency (`minimatch`, through `eslint-config-next`) has a published Low-severity advisory, GHSA-3924-r96c-gp9w. It is not in the production dependency tree, and it is below both CI audit thresholds (production dependencies: moderate and above; all dependencies: high and above). Dependabot pull request #24 (development tooling) updates it to a patched version (checked by auditing that pull request's lockfile only; #24 itself has not been reviewed); #23 (runtime) does not change it | dependency | `pnpm audit` (R1c) | Review and merge of #24, which needs its own authorization | DEP |
| INF-1 | Low | End-to-end stack start-up race: the backend can start before database grants are complete, making a CI browser run fail before any test runs | defect | INF | Authorization to change `e2e/stack/stack.sh` | INF |

## Accepted limitations

| ID | Severity | Summary | Recorded in |
|---|---|---|---|
| SR1-L6 | Low | The last-organization hint is per browser, not per user | SECURITY.md, known limitations |
| CR-6 | Info | A sign-in expectation can remain when the post-sign-in destination is outside the signed-in pages; it can only make a tab refuse a session | This file |
| CR-7 | Info | Signing out with an already-expired access token leaves that session to expire on the server | This file |
| FR-I2 | Info | A restore more than five minutes after sign-in binds to whoever owns the session cookie | SECURITY.md; ADR-0020 |
| FR-I3 | Info | A browser that blocks site storage cannot sign in to AEMS | SECURITY.md; ADR-0020 |
| FR-I5 | Info | Without Web Locks, out-of-order cookie writes are refused safely | SECURITY.md, known limitations |
| FR-I6 | Info | In the full-page-load browser tests, what the previous document displayed is not recorded after it unloads | This file |

## Resolved

| ID | Severity | Summary | Resolved by |
|---|---|---|---|
| SR1-M1 | Medium | Cross-account sign-out | Pull request #22 |
| SR1-M2 | Medium | In-page navigation discarded a valid reset link | Pull request #22 |
| SR1-T1 | Medium | Cross-tab browser test reloaded a tab during its own renewal | Pull request #22 |
| SR1-L5 | Low | Development StrictMode discarded a valid reset link | Pull request #22 (with SR1-M2) |
| SR1-L7 | Low (raised to Medium in CR) | Simultaneous sign-ins in one browser, including full page loads | Pull request #22 (ADR-0020) |
| FR-L3 | Low | Documentation described best-effort revocation as guaranteed | Documentation corrected in R1c; resolved when R1c is merged |
| FR-I4 | Info | ADR-0020 overstated which orders the network-failure browser case covers | Documentation corrected in R1c; resolved when R1c is merged |

## Re-triage of unavailable descriptions

The descriptions of SR1-T2 to SR1-T4 and SR1-I1 to SR1-I4 and SR1-I6 could not be recovered.
The original review was delivered outside the repository. The pull request has no review comments,
and its description and the later review records list only the identifiers. The identifiers stay
open. They are not reused for new findings, and none is marked resolved without evidence.

A later independent review of the R1b test suite and of its informational findings should
reconstruct this coverage and record its results under new identifiers that refer back to these.
