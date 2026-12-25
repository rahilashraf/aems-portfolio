# Development roadmap R0–R7 (Phase R0)

| | |
|---|---|
| **Status** | Accepted with Phase R0 ([ADR-0021](../adr/0021-product-redesign-automated-examination-and-marking.md), merged in PR #13). Phase status notes are added as phases progress |
| **Replaces** | The forward-looking parts of the [Phase 1 plan](../phase-1-plan.md) ("Phase 2" and later). The Phase 1 record itself is unchanged |
| **Related** | [Requirements](product-requirements.md) · [Architecture](architecture.md) · [Domain model](domain-model.md) · [OMR design](omr-design.md) · [Security](security-and-tenancy.md) · [Scope](scope-and-migration.md) |

## 1. How every phase runs

The established workflow is unchanged:

```
Backend ─▶ Frontend ─▶ Integration and testing ─▶ Independent review ─▶ Explicit approval
```

- **Batches.** Each phase is delivered as one or more reviewed pull requests (backend first, then
  frontend, matching Phase 1 and FE-1). Large phases are split into batches named in the phase
  (for example R4a and R4b).
- **No automatic advance.** A phase starts only after the previous phase's approval **and** an
  explicit authorization for the new phase. Nothing advances automatically.
- **Standing rules:**
  - CLAUDE.md attribution;
  - no merge, deploy, force-push or settings change without approval;
  - dependency revalidation (14-day rule, exact pins, licence review);
  - backend tests run against PostgreSQL;
  - all CI checks green.
- **Definition of done for every phase:**
  1. The acceptance criteria below are met, with evidence.
  2. Tenant-isolation matrix and route-coverage tests are extended to every new endpoint.
  3. Audit events are implemented and tested.
  4. The OpenAPI document is regenerated and the frontend contract tests are updated.
  5. Documentation and ADRs are updated.
  6. Independent review findings are resolved.

## 2. Phases at a glance

| Phase | Theme | Main output | Gate before it |
|---|---|---|---|
| R0 | Product redesign and architecture | These documents, ADR-0021 | This authorization |
| R1 | Security prerequisites and essential account UI | RLS decision and implementation; sign-in, sign-out and password UI; product rename | R0 approved |
| R2 | Question bank | Subjects, topics, questions with revisions; UI | R1 approved (RLS gate) |
| R3 | Exam builder and PDF generation | Drafts, immutable versions, question paper, key and sheets | R2 approved |
| R4 | OMR engine and uploaded scans | Students, batches, worker, recognizer, marking, review basics, accuracy corpus | R3 approved |
| R5 | Phone-camera scanning | Mobile capture workflow | R4 approved |
| R6 | Results and finalization | Review completion, approval, export, statistics, retention | R5 approved (R6 can start after R4 if R5 is deferred; owner decides) |
| R7 | Final integration and release readiness | Performance, reliability, security and accuracy evidence; release report | R6 approved |

---

## R0 — Product redesign and architecture documentation

- **Objectives.** Agree the new product, its scope, architecture, domain model, OMR strategy,
  security prerequisites and this roadmap. Documentation only.
- **Backend.** None.
- **Frontend.** None.
- **Deliverables:**
  - `docs/redesign/*` (7 documents);
  - ADR-0021;
  - README, ADR index and SECURITY.md updates;
  - superseded-plan notices.
- **Testing.** Link and consistency checks; existing CI stays green.
- **Acceptance:**
  - The documents are internally consistent.
  - Open decisions are listed with recommendations.
  - No application code, model, migration, dependency or infrastructure change.
- **Dependencies.** None.
- **Gate.** The owner reviews and approves the draft PR, and separately authorizes R1.

## R1 — Security prerequisites and essential account UI

**Objectives:**
- resolve the PostgreSQL RLS decision required before sensitive data;
- make AEMS usable by real users through the product's own UI;
- rename the product in code.

**Batches:** R1a (RLS backend), R1b (account UI), R1c (rename and integration).

**Backend:**
- Security review and **ADR: RLS decision** ([security](security-and-tenancy.md) §2), choosing
  option A, B or C. Accepted as [ADR-0022](../adr/0022-postgresql-row-level-security.md) (R1a
  decision checkpoint, 2026-12-04): Option B. R1a implementation requires its own authorization
  and follows its plan and acceptance criteria.
- **R1a status (2026-12-06):** backend implementation authorized and submitted as a draft pull
  request; it awaits an independent security review before merge authorization. R1b and R1c
  have not started. See the implementation notes in ADR-0022.
- **R1a status (2026-12-12):** reviewed, corrected and merged (pull request #17).
- **R1b status (2026-12-12):** the account UI below (except product name in metadata, which is
  R1c) is implemented as a draft pull request awaiting review, with no backend change. See
  [ADR-0020](../adr/0020-frontend-architecture.md) part 3. R1c has not started.
- **R1b status (2026-12-22):** corrected after independent security reviews and merged (pull
  request #22).
- **R1c status (2026-12-23):** the product rename (backend description strings, regenerated
  OpenAPI document, frontend metadata) and the R1 integration close-out (the interpretation
  under *Integration* below) are implemented and submitted as a draft pull request. It awaits CI,
  an independent review and merge authorization; R1c is not complete until it is merged.
- **R1 phase status:** R1 is **not yet approved**. After R1c is merged, R1 needs the independent
  review and owner approval in its *Gate* below. R2 has not started and is not authorized.
- If adopted:
  - a transaction-scoped tenant context: a dispatch-level request boundary for protected views
    (not middleware; ADR-0022 §5.1) and a worker helper;
  - policy migrations and a template for future tenant tables;
  - fail-closed behaviour;
  - narrow audited bypasses where needed;
  - verification of the actual database state: table inventory, catalog checks and enforcement
    tests (ADR-0022 §11);
  - a performance check.
- No new product tables.
- Product description strings: the OpenAPI title and description, and the settings description.

**Frontend:**
- Sign-in page (email and password; generic errors; throttling messages using `Retry-After`).
- Sign-out (all tabs; uses the FE-1B session end).
- Password reset request and confirm (the token read from the URL fragment).
- Change password.
- Session list with "sign out other sessions" (existing APIs).
- The signed-out page gains its sign-in action.
- Product name in metadata.

**Integration:**
- The real-backend E2E suite signs in through the UI instead of the API helper.
- Mailpit-driven password reset E2E.
- **Interpretation (owner decision D1, R1c, 2026-12-23).** The two items above are met by the
  real-backend account suite delivered in R1b (`frontend/e2e/account.spec.ts`), which signs in
  through the sign-in form and resets a password through the e-mail delivered to Mailpit, in
  desktop Chromium, mobile Chromium and desktop WebKit. Two kinds of test are distinguished:
  - **Testing authentication itself** (the sign-in form, sign-out, password reset and change,
    sessions) goes through the UI against the real backend.
  - **Establishing a signed-in precondition for an unrelated feature** (organizations, the
    session lifecycle, CSRF, security headers, screenshots) keeps using the API helper
    (`signIn` in `frontend/e2e/backend.ts`), which performs the same login request as the form.
    Driving the form there would test nothing new, slow the suite and spend the per-account
    login rate limit.

  The other specs are therefore deliberately not converted to UI sign-in.

**Security:**
- RLS proof tests (filters removed and the database still isolates).
- Existing CSRF and session behaviour is unchanged.
- No token in storage or URLs (existing tests extended to the new pages).
- Account enumeration stays impossible through the UI.

**Testing:**
- Backend RLS tests on PostgreSQL.
- Frontend unit and component tests.
- Axe in both themes.
- WebKit and mobile.

**Acceptance:**
1. The RLS ADR is accepted, and either RLS is implemented with proof tests (B/C) or the
   alternative is justified and accepted by the owner.
2. A user can sign in, sign out, reset and change a password and manage sessions entirely in the
   UI.
3. Every Phase 1 and FE-1 test is still green.

**Dependencies.** R0 approved.

**Gate.** Independent review, then the owner approves R1 and authorizes R2. **No sensitive data
model may be introduced before this gate.**

## R2 — Question bank

**Objectives.** Requirements QB-1 to QB-10.

**Backend:**
- `questions` app: `Subject`, `Topic`, `Question`, `QuestionRevision`
  ([domain model](domain-model.md) §3.1–3.2).
- Immutability triggers.
- Full-text search.
- APIs: list/search/filter, create, revise, duplicate, archive, unarchive, delete-if-unused;
  subjects and topics CRUD.
- Permission codes `questions.view` and `questions.manage`; the **Teacher** system role seeded;
  Admin and Owner grants with a data migration.
- Audit events.
- RLS on the new tables per the R1 decision.

**Frontend:**
- Question bank list with search, filters and pagination.
- Editor: stem, 2–5 choices, a single-correct radio; validation mirroring the backend.
- Revision history view; duplicate; archive.
- Subject and topic management.

**Integration.** Real-backend E2E for the full question lifecycle; contract tests for the new
schemas.

**Security:**
- Isolation matrix and route coverage for every endpoint.
- Permission matrix (Teacher, Member, Admin, Owner, custom).
- Input limits (stem and choice lengths).
- No HTML rendering of question text.

**Testing.** Constraint tests (exactly one correct; 2–5 choices); revision immutability; search;
concurrency (two editors: last-write-wins via revisions, or an optimistic version check, decided
in R2).

**Acceptance:** QB-1 to QB-10 demonstrated; finalized-exam immutability is proven in R3 with the
data built here.

**Dependencies:** R1 (RLS gate).

**Gate.** Independent review, then the owner approves and authorizes R3.

## R3 — Exam builder and PDF generation

**Objectives.** Requirements EX-1 to EX-9 and SH-1 to SH-6; **decide D-3** and, if accepted, EX-10.

**Backend:**
- `exams` app: `Exam`, `ExamItem`, `ExamVersion`, `ExamVersionItem`.
- Finalize: validation, version snapshot, form token and key digest.
- **Decision gate D-3** (answer-key amendment). Present the mechanism in
  [domain model](domain-model.md) §3.4 for owner approval in this phase. If accepted, implement
  EX-10:
  - key versions sharing the form's original version and QR token;
  - version-owned `correct_index_override` items;
  - the insert-time amendment rules;
  - a reason, actor, previous and new key digest;
  - `exam.key_amended` audit.

  Re-marking of results follows in R4 (when results exist) and R6 (approval). If rejected, EX-10
  and RE-9 are removed, and a wrong key requires a new exam and a reprint.
- Template registry (`mc25`, `mc50`, `mc100`; A4) with pinned geometry hashes.
- Deterministic PDF rendering for the question paper, answer key and sheet, with QR generation.
- `answer_keys.view` enforced separately.
- New dependencies, each approved in this phase: PDF library (decision A-2) and QR generator.

**Frontend:**
- Exam list.
- Draft builder: pick questions from the bank with search, drag/keyboard reordering, marks,
  validation feedback.
- Finalize confirmation explaining immutability.
- Version view with downloads (paper, key and sheet; the key only with permission).
- If D-3 is accepted: an "Amend answer key" flow (positions, corrected answers, required reason)
  and a key-version history.

**Integration.** E2E: build, finalize, download; verify that PDFs are deterministic (identical
bytes or digest) and that editing a bank question does not change the version. If D-3 is
accepted, also:
- an amendment leaves the original version, its key PDF and the question revisions unchanged;
- the amended version's paper and sheet PDFs are byte-identical to the original's (same QR token);
- only the key PDF differs.

**Security.** Key confidentiality tests; download audit; `no-store` headers; RLS on the new
tables.

**Testing:**
- Snapshot immutability.
- Template geometry tests: rendered marker and bubble positions match the template within
  tolerance.
- **Print tests**: physical printouts on at least two printers checked against the tolerances in
  [OMR design](omr-design.md) §2.4. The evidence is recorded, and the geometry is frozen only
  after it.

**Acceptance:**
- EX-1 to EX-9 and SH-1 to SH-6 met.
- Template version 1 frozen with print evidence.
- D-3 decided by the owner, with EX-10 met if it was accepted.

**Dependencies:** R2.

**Gate.** Independent review, then the owner approves and authorizes R4.

## R4 — OMR engine and uploaded scans

**Objectives:** SC-1, SC-3 to SC-14, ST-1 to ST-4, and review basics (RE-2 to RE-4) so that
uploaded scans produce correct, reviewable provisional results.

**Batches:**
- R4a: students, storage, upload and worker plumbing.
- R4b: recognizer and corpus.
- R4c: marking and review UI.

**Backend:**
- `students` app with CSV import.
- `scanning` app: `ScanBatch`, `ScannedSheet` (queue fields), detection documents; streaming
  upload endpoint with limits; storage backend (decision A-3).
- `process_scans` worker command: claim, lease, retry and idempotent completion
  ([architecture](architecture.md) §4).
- `scanning/omr` recognizer, a pure library with versioned constants.
- `results` core: `ExamResult` and `MarkingCorrection`; scoring function; duplicate rules.
- New dependencies approved in this phase: OpenCV (headless), NumPy, `pypdfium2`, the storage
  library.
- docker compose and CI: a worker service, plus MinIO if decision A-3 requires it.

**Frontend:**
- Student roster: list, add, import, archive.
- Batch upload with drag-and-drop and per-file progress.
- Batch status with live updates by polling.
- Rejected-sheet reasons and retake.
- Review queue: response, student and duplicate review with crops. Required items (uncertain
  responses, unknown or duplicate students) are separated from optional flagged items (multiple
  responses), per SC-10.
- Provisional results list.

**Integration:**
- The proxy streams the upload route with a byte cap.
- E2E: sheets generated by R3 are filled programmatically, rasterized (and also run through
  print-scan corpus samples), uploaded, processed by the real worker, reviewed and given a result.

**Security:**
- Upload validation with malicious samples (polyglots, decompression bombs, encrypted or
  JavaScript PDFs, oversized files).
- Worker isolation (no inbound network, limits, tmpfs, non-root).
- RLS context in the worker.
- Storage access only through permission-checked endpoints.
- Duplicate and replay tests.

**Testing:**
- **Accuracy corpus** built and baseline measured ([OMR design](omr-design.md) §8).
- The CI job runs the corpus and checks determinism.
- Scoring property tests.
- Queue concurrency tests (two workers, expired leases).

**Acceptance:**
1. End-to-end upload to provisional result works.
2. The SC-10 policy holds end to end:
   - confidently detected multiple responses score 0, stay visible in the result details and do
     not block approval;
   - uncertain responses award no marks and keep the result in `needs_review` until resolved.
3. If D-3 was accepted in R3: an amendment re-marks existing provisional results as new results
   under the new key version, keeps the previous ones as superseded, and requires no
   reprocessing of sheets (RE-9, re-marking part).
4. The baseline metrics are reported (not assumed).
5. **The owner sets the release accuracy thresholds** (open decision O-7) from the baseline.
6. Zero silent misreads on the printed and scanned subset, or a documented, approved exception
   with a fix plan.

**Dependencies:** R3 (templates and PDFs), R1 (RLS) and the storage decision.

**Gate.** Independent review (including the OMR evaluation report), then the owner approves and
authorizes R5.

## R5 — Phone-camera scanning

**Objectives.** SC-2: capture sheets with a phone and get immediate quality feedback.

**Backend:**
- Camera batch mode (`open` batches).
- A fast quality-gate result per uploaded photo.
- Recognizer adjustments for photos (perspective and lighting), released as a new recognizer
  version with a corpus re-run.

**Frontend:**
- Mobile-first capture flow (native capture first, decision A-6): guidance, per-photo status,
  retake, sheet count.
- Works on iOS Safari and Android Chrome.

**Integration.** The corpus is extended with phone captures; E2E on mobile viewports with
captured images.

**Security.** The same upload limits; EXIF stripped from stored normalized images (location
metadata); `Permissions-Policy` unchanged unless the live viewfinder is approved.

**Testing.** Phone corpus metrics; device matrix (at least two Android and two iOS devices,
documented); accessibility of the capture flow.

**Acceptance.** Phone captures meet the agreed thresholds for the phone subset; poor captures are
rejected with actionable reasons.

**Dependencies:** R4.

**Gate.** Independent review, then the owner approves and authorizes R6.

## R6 — Results and finalization

**Objectives.** RE-1 to RE-8 complete, plus RE-9 if D-3 was accepted; retention in place.

**Backend:**
- Approval and reopen (audited).
- Recomputation endpoint (the same result, proven).
- CSV export with injection neutralization.
- Statistics.
- Retention settings and the `purge_scans` command.
- If D-3 was accepted: re-marking approved results after an amendment (they become superseded; the new results require approval again), with `results.remarked` audit (RE-9).

**Frontend:**
- Results table per exam form, showing the current key version, with earlier key versions' (superseded) results available for inspection.
- Answer-level detail with crops.
- Approve (single and bulk); reopen with a reason.
- Export.
- Statistics view: distribution and per-question difficulty and choice distribution.
- Retention settings for Owner and Admin.

**Integration.** E2E: review to approval to export, and verification that the exported numbers
equal the API's.

**Security.** Export permission and audit; read-only approved results; purge audit; data
minimization in exports.

**Testing.** Recomputation determinism; statistics against hand-computed fixtures; export
encoding and injection tests; retention job idempotency.

**Acceptance.**
- RE-1 to RE-8 met, plus RE-9 if D-3 was accepted.
- Approval is blocked only by required review items, never by flagged multiple responses (SC-10).
- Retention defaults agreed by the owner and implemented.

**Dependencies:** R4 (R5 optional).

**Gate.** Independent review, then the owner approves and authorizes R7.

## R7 — Final integration and release readiness

**Objectives.** Evidence that the whole product is correct, secure, accessible and reliable
enough to release.

**Work:**
- **Performance:** measured throughput of the worker and of uploads; budgets set from data;
  database query review.
- **Reliability:** worker crash and restart tests; storage outage behaviour; backlog recovery.
- **Security:** a full security review (as Batch 8 did) of every new surface; dependency audit;
  an RLS review; a threat-model update; penetration-style tests of upload, processing and access
  paths.
- **OMR:** a final corpus run against the agreed thresholds; a release accuracy report with
  method, corpus composition and limitations.
- **Accessibility and usability:** a full axe pass; keyboard-only review flow; mobile capture.
- **Documentation:** user guide (printing instructions, scanning tips), operations guide
  (worker, storage, retention, backups), updated SECURITY.md, final report.
- **Deployment readiness** (no deployment): the FE-1B networking gate and the new storage and
  worker requirements documented as a deployment checklist.

**Acceptance.** Every phase's acceptance still holds; all reports are complete; no open
high-severity findings.

**Dependencies:** R6.

**Gate.** The owner approves the release-readiness report. **Deployment is a separate decision.**

---

## 3. Open decisions by phase

| Phase | Decisions (see the linked documents) |
|---|---|
| R1 | RLS option A, B or C (security §2). Resolved: Option B, [ADR-0022](../adr/0022-postgresql-row-level-security.md) |
| R2 | D-1 topic structure; D-2 bank visibility; A-8 exam visibility; seeding the Teacher role; edit concurrency |
| R3 | A-2 PDF library; **D-3 key amendment (decision gate)**; D-5 marks; O-1 paper size; O-2 bubble geometry; O-3 student-number length |
| R4 | A-3 storage; A-4 upload limits; A-5 rasterizer; D-4 per-sheet serials; D-6 detection history; O-5 thresholds; O-7 accuracy targets |
| R5 | A-6 / O-6 live viewfinder |
| R6 | A-7 retention defaults |
