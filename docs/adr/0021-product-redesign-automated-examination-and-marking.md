# ADR-0021: Product redesign — Automated Examination & Marking System

- **Status:** Accepted (Phase R0 approved; merged in PR #13). The RLS decision it requires is proposed in [ADR-0022](0022-postgresql-row-level-security.md)
- **Date:** 2026-11-29

## Context

- **What exists.** AEMS was planned as a broad "Assessment & Examination Management System" for
  online and paper-based assessment of many kinds. The Phase 1 backend foundation, FE-1A and FE-1B
  are complete on `main` (`903de6c`):
  - identity and sessions;
  - organizations and tenancy;
  - RBAC and audit;
  - API conventions and CI;
  - a secure frontend shell and API proxy.

  No examination domain exists yet.
- **The new direction.** The owner has redirected the product to a focused workflow:
  multiple-choice question banks, printed examinations, AEMS-generated bubble sheets, scanning
  (upload or phone camera), Optical Mark Recognition, deterministic marking, human review and
  results.
- **Why.** The broad scope would produce many shallow features. The focused one can be delivered
  completely, securely and demonstrably.
- **What R0 must settle:**
  - product scope;
  - what the existing foundation keeps;
  - which new architectural choices need formal acceptance before implementation;
  - a gated roadmap.

## Decision

The decisions below are proposed for acceptance as a set. Details are in the linked
`docs/redesign/` documents.

1. **Product.** AEMS becomes the **Automated Examination & Marking System**, scoped by
   [product requirements](../redesign/product-requirements.md).
   - **Removed:** online exam-taking, written or essay responses, AI grading, student accounts and
     SIS or LMS features ([scope](../redesign/scope-and-migration.md) §3).
   - **Kept:** the acronym and repository names.
2. **Foundation retained.** All Phase 1 and FE-1 components stay. New capabilities are added as
   new Django apps (`questions`, `exams`, `students`, `scanning`, `results`) and frontend routes.
   - Nothing is deleted.
   - Git history is not rewritten.
   - Earlier ADRs stay as historical records.
3. **RLS gate kept and moved earlier.** The PostgreSQL RLS decision required by ADR-0003 is made
   in **R1**, before any question-bank, examination, student, scan or result data exists.
   - The recommendation is RLS on all new tenant tables, with retrofitting evaluated
     ([security](../redesign/security-and-tenancy.md) §2).
   - The final choice is a separate ADR in R1.
4. **Immutable snapshots.** Questions are versioned as immutable revisions. Finalizing an exam
   creates an immutable original version that references those revisions. Later edits never
   change a finalized version.
   - **The key.** A version's answer key is derived from its pinned revisions plus
     **version-owned, immutable key overrides**. An original version has none.
   - **Amending a wrong key (decided in R3, D-3).** This creates a new immutable key version of
     the same printed form: same revisions, order, marks, template and QR token. The original
     version and its key are preserved. Results are re-marked as new rows, previous results are
     kept as superseded, and everything is audited.
   - **The question bank is never changed** by an amendment
     ([domain model](../redesign/domain-model.md) §3.4, §3.9).
5. **Fixed, versioned sheet templates in code.**
   - Three fixed capacities (25, 50 and 100 questions).
   - Geometry defined in a code registry, versioned and immutable once released.
   - The recognizer reads every released version, so old printouts always remain readable.
   - Dynamic layouts and database-stored templates are rejected
     ([OMR design](../redesign/omr-design.md) §2–3).
6. **QR identifies the form only.** The QR code carries:
   - a payload version;
   - the template id and version;
   - a random 128-bit form token for the exam **form**, which all key versions of that form share,
     so sheets printed before an answer-key amendment remain valid.

   It never carries student identity, answer keys or secrets, and it is resolved only within the
   uploader's organization ([OMR design](../redesign/omr-design.md) §3.5).
7. **Classical, deterministic OMR.**
   - OpenCV and NumPy, subject to R4 verification.
   - Thresholds are versioned constants calibrated per sheet.
   - Review policy (SC-10):
     - **uncertain** detections award no marks and **require** review before approval;
     - confidently detected **multiple** answers are a valid detection of an invalid response:
       they score 0, are flagged visibly, may optionally be reviewed and corrected with an audit
       record, and do not block approval.
   - No machine learning or AI grading.
   - Every detection and result records the recognizer, template and scoring versions.
8. **Database-backed processing; one new worker process.** Scan processing runs in a separate
   worker container that claims `ScannedSheet` rows with `SELECT … FOR UPDATE SKIP LOCKED` and
   leases, using the same pattern as the existing email outboxes. No Redis or Celery
   ([architecture](../redesign/architecture.md) §4).
9. **Private file storage behind the API.**
   - Uploads and normalized images go to private storage through Django's storage API, and are
     served only through permission-checked endpoints.
   - Generated PDFs are not stored; they are regenerated deterministically on demand.
   - The production backend is decided in R3 or R4.
10. **Uploads.** A dedicated streaming upload route with its own limits. The JSON body limits
    (proxy 1 MiB, Django 2.5 MiB) stay unchanged.
11. **Permissions.**
    - 12 new organization permission codes and a seeded Teacher role (R2), on the existing RBAC.
    - Answer keys get their own permission.
    - Authorization remains backend-enforced
      ([security](../redesign/security-and-tenancy.md) §6).
12. **Accuracy is measured, not assumed.**
    - A labelled test corpus (synthetic, print and scan, phone, negative) and the metrics in
      [OMR design](../redesign/omr-design.md) §8.
    - Release thresholds are set by the owner from the R4 baseline, and a CI job prevents
      regressions.
13. **Roadmap.** Phases R0 to R7 with explicit approval gates
    ([roadmap](../redesign/development-roadmap.md)). The former FE-2 becomes part of R1.

## Alternatives considered

| Alternative | Why not |
|---|---|
| Keep the broad product | Too much scope for the quality bar; many features would stay shallow |
| Start a new repository | Discards a reviewed, secure foundation; no benefit |
| Celery with Redis for processing | New infrastructure and failure modes for workloads the proven database-queue pattern handles |
| OMR in the web request | Ties up web workers; processes untrusted files next to user sessions; no safe retry |
| Dynamic sheet layouts per exam | Unbounded layout variants, harder recognition, fragile compatibility |
| ML or AI bubble detection | Non-deterministic, harder to explain and audit, unnecessary for controlled forms |
| Proprietary scanner forms | Hardware dependency and cost; AEMS controls its own form instead |
| Storing generated PDFs | Storage and confidentiality burden for deterministic artefacts |
| Copying question text into exam versions | Immutable revisions give the same guarantee without duplication |

## Consequences

- **Positive:**
  - A narrow, complete product.
  - The foundation is reused intact.
  - Strong reproducibility (immutable inputs and versioned algorithms).
  - The highest-sensitivity data arrives only after RLS is decided.
- **Negative and costs:**
  - A new worker process and private storage are operational requirements.
  - OMR accuracy depends on the print and capture quality of real users, and must be measured
    with real samples.
  - Several decisions are deliberately left open until the phase that first needs them (listed in
    each document).
- **Follow-up.** Accepting this ADR does not authorize any implementation. R1 starts only after
  explicit authorization, and must begin with the RLS decision ADR.
