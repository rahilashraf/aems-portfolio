# Security and tenancy for the redesigned AEMS (Phase R0)

| | |
|---|---|
| **Status** | Proposed (Phase R0, pending review) |
| **Baseline** | [SECURITY.md](../../SECURITY.md), ADR-0003 to ADR-0020 |
| **Hard gate** | The PostgreSQL RLS decision (§2) is made and implemented in **R1**, before any student, examination, answer-sheet, scan or result record exists |

The redesign adds the most sensitive data AEMS has handled so far:
- unreleased examinations and their answer keys;
- student names and numbers;
- images of handwriting;
- marks.

Every existing guarantee stays in place; this document adds what the new data needs.

## 1. Guarantees that do not change

| Guarantee | Source |
|---|---|
| Shared schema; `organization_id` on every tenant row; the organization comes from the URL only; membership + permission on every tenant endpoint; the same 404 for "not found" and "not yours" | ADR-0003, ADR-0015 |
| Default-deny permission declarations, a route-coverage meta-test and a tenant-isolation matrix in CI | ADR-0012, ADR-0017 |
| Server-side sessions; short-lived access tokens; rotating HttpOnly refresh cookie; CSRF on cookie endpoints | ADR-0004, ADR-0013 |
| Owner invariant, privilege-escalation protection | ADR-0005, ADR-0017 |
| Append-only audit in the same transaction; separate owner and runtime database roles | ADR-0006, ADR-0016 |
| Problem Details errors with no internals; request ids; structured logs with redaction | ADR-0007, ADR-0009, ADR-0010 |
| Same-origin proxy with header allowlist; access tokens in memory only; nonce CSP | ADR-0020 |

New endpoints use the same building blocks:
- `OrganizationScopedViewMixin`;
- `HasOrgPermission`;
- services and selectors;
- the same test matrices.

No new endpoint may opt out of these.

## 2. Row-Level Security: the R1 gate

ADR-0003 deferred RLS "until a security review … before sensitive student, examination, or
response records are introduced". The redesign introduces exactly those records, so **R1 must end
with an explicit, recorded decision** (a new ADR) and, if RLS is adopted, its implementation and
tests, **before R2 starts**. R2 is included because question banks and answer keys are
confidential exam material.

### 2.1 Options

| Option | Description | Pros | Cons |
|---|---|---|---|
| A. No RLS | Keep application-level isolation only | Simplest; no change | A single missing filter or raw query leaks across tenants; the most sensitive data has the weakest layer |
| **B. RLS on new tenant tables** | `ENABLE` + `FORCE ROW LEVEL SECURITY` on every table added from R2 onward | Defence in depth exactly where the sensitive data lives; contained change | Two isolation regimes coexist; existing tables keep application-only isolation |
| C. RLS on all tenant tables | B plus retrofitting memberships, roles, invitations and audit | Uniform model | Larger change touching Phase 1 tables and their cross-tenant flows (listing a user's organizations, invitation acceptance, platform administration) |

### 2.2 Recommendation

**Option B in R1, with C evaluated in the same review.** Retrofit existing tables only where the
cross-tenant bypass design is simple and testable.

> **R1a decision checkpoint:** the full analysis is in
> [ADR-0022](../adr/0022-postgresql-row-level-security.md) (accepted on 2026-12-04). It covers:
> - the evaluation of Options A, B and C;
> - the threat model;
> - the tenant-context transaction design, including the dispatch-level request boundary and its
>   rollback rules (§5.1, revised after review finding R1A-001);
> - the policy template and the security invariants;
> - verification of PostgreSQL's actual enforcement: table inventory, catalog checks, enforcement
>   tests and broken-configuration demonstrations (§11, revised after review finding R1A-002);
> - the implementation plan.
>
> It adopts **Option B**, and evaluates Option C and keeps it as a re-evaluation trigger. The
> requirements in this section are unchanged. "Each request transaction" in item 2 below means
> the request boundary of protected views only; Phase 1 views keep their current transactions.
>
> **R1a implementation status:** the backend infrastructure is implemented (pending independent
> security review and merge authorization): the reader function and transaction-local tenant
> context, the `EnableTenantRowLevelSecurity` migration operation, the dispatch-level
> `TenantTransactionViewMixin`, the table inventory, the `verify_row_level_security` catalog
> checks (in CI) and the enforcement, boundary, fault, migration and performance suites. See the
> implementation notes in ADR-0022. No product table is protected yet; R2 adds the first.

### 2.3 What adoption requires

From ADR-0003, which must be implemented as written:

1. **Roles.** The runtime role has no `BYPASSRLS` and no superuser. This is already true (ADR-0016).
2. **Tenant context.** `SET LOCAL app.current_organization_id` inside each request transaction,
   derived only from the resolved membership. The worker sets it per job from the sheet's
   organization. It is transaction-scoped, so pooled connections cannot leak it.
3. **Policies.** `USING` and `WITH CHECK` on `organization_id`. They fail closed when the setting
   is unset.
4. **Cross-tenant paths.** Narrow, audited bypass functions (`SECURITY DEFINER` or a separate
   role) for the few legitimate paths. In this product the main one is resolving a QR form token,
   which is always done within the uploader's organization, so no bypass is needed (§4).
5. **Proof tests.** Tests remove the application filter and show the database still blocks
   cross-tenant reads and writes.
6. **Performance.** Policies are reviewed against the tenant indexes.

## 3. Confidentiality of examinations and answer keys

| Asset | Who may access | Controls |
|---|---|---|
| Question bank | `questions.view` / `questions.manage` | Organization-scoped; questions are never sent to students |
| Draft exam | `exams.view` / `exams.manage` | Same |
| Finalized version and question paper PDF | `exams.view` | Generated on request; `Cache-Control: no-store`; downloads audited |
| **Answer key** (PDF and API) | `answer_keys.view` only | A separate permission, so staff who print papers need not see keys. Every key download is audited. Results show per-question correctness only to `results.view` holders |
| OMR sheet PDF | `exams.view` | Contains no secrets (the QR token is not a credential) |

Generated documents are never stored in public locations, never emailed by AEMS and never cached
by the proxy.

## 4. QR form tokens

- **Not a credential.** A form token is a 128-bit random identifier. Knowing it grants nothing:
  - it is resolved only inside an authenticated request;
  - it is resolved only within the uploader's organization;
  - it only confirms that a sheet belongs to the batch's exam form.
- **Shared by key versions.** All key versions of a form (the original and any answer-key
  amendments) share the original version's token. An amendment never issues a new token and can
  never change the layout or questions behind one, so a token still identifies exactly one printed
  form ([OMR design](omr-design.md) §3.5).
- **Mismatch handling.** A token from another organization's exam behaves exactly like an unknown
  token (`wrong_form`), so no existence information leaks.
- **Contents.** No student identity, answer key or organization name is encoded
  ([OMR design](omr-design.md) §3.1).

## 5. Files, uploads and processing

### 5.1 Storage

- **Private object storage.**
  - No public ACLs and no public or signed URLs in this scope.
  - Bytes are streamed only through permission-checked endpoints with `no-store`.
  - Object keys are opaque and organization-prefixed; the prefix is re-checked on read.
- **Encryption at rest.** Required in production, provided by the storage service (deployment
  gate).
- **No originals in logs, error reports or audit metadata.** Audit metadata uses digests and ids
  only.

### 5.2 Upload validation (web process, before anything is stored)

| Check | Rule (proposal; final values in R4) |
|---|---|
| Authentication and authorization | `scans.upload`, plus the batch must belong to the organization and an exam form the user may access |
| Size | ≤ 20 MiB per file; ≤ 25 files per request; hard byte cap enforced while streaming through the proxy and Django |
| Type | Magic bytes must be PDF, PNG or JPEG. The extension and `Content-Type` are ignored. Anything else is rejected |
| PDF | ≤ 50 pages; reject encrypted PDFs, PDFs with JavaScript or embedded files, and malformed cross-reference tables (parse in the worker, see §5.3) |
| Images | Pixel dimensions read from the header before decoding; reject above a maximum (for example 40 megapixels) to stop decompression bombs |
| Rate | Per-user and per-organization upload rate limits, using the existing limiter |
| Names | The client file name is stored only as display text, sanitized and length-limited; it is never used in paths |

### 5.3 Processing isolation

| Control | Design |
|---|---|
| Separate process and container | The OMR worker runs untrusted-file parsing; the web process never decodes PDFs or full images |
| No inbound network | The worker exposes no ports |
| Least privilege | Runtime database role (with RLS context per job); storage credentials limited to the scans prefix; no access to email credentials or signing keys |
| Resource limits | Container CPU and memory limits; per-sheet wall-clock timeout; PDF rasterization in a subprocess with `RLIMIT_AS`/`RLIMIT_CPU` and a timeout |
| Non-root, read-only filesystem | Temporary files in a size-limited tmpfs, deleted after each job |
| Library choice | Maintained libraries with a good security record (OpenCV, NumPy, PDFium via `pypdfium2`, Pillow), with pinned and audited versions. Prefer PDFium over parsers with large historical CVE surfaces; avoid AGPL licences |
| Failure containment | A crash or timeout marks one sheet `failed` after its retry budget and never affects other sheets |

### 5.4 Duplicates and replay

| Case | Control |
|---|---|
| Same image twice | Unique `(organization_id, image_sha256)` |
| Same student twice | Unique `(exam_version_id, student_id)` on results; the second sheet goes to review |
| Re-submitting an API request | Idempotent creation keyed by image hash; the batch status prevents uploads into completed batches unless reopened |
| Re-processing | Idempotent per (sheet, recognizer version) ([architecture](architecture.md) §4.2) |
| Answer-key amendment | A new immutable key version of the same form. Results are re-marked as new rows, previous results are kept as superseded, and an audit event is written ([domain model](domain-model.md) §3.4, §3.9; decision D-3 in R3) |

## 6. Roles and permissions

### 6.1 Approach

- **Keep everything.** The existing RBAC stays as it is:
  - the system roles Owner, Admin and Member;
  - custom roles and the permission registry;
  - the Owner invariant and the escalation rules.

  Nothing is removed.
- **New codes.** New permission codes are registered by their owning apps (as the Phase 1 apps
  do).
- **Teacher role.** A new **Teacher** system role is seeded in R2 with the teaching permissions.
  Adding a system role uses the existing seeding mechanism and needs a migration and a decision in
  R2.
- **Reviewer role.** A **Marking reviewer** is an optional custom role that organizations create
  from documented permissions. It is not seeded unless the R2 review asks for it.
- **Owner and Admin.** Owner holds every permission dynamically. Admin is seeded with all new
  codes for new organizations, and existing organizations receive them through a reviewed data
  migration.

### 6.2 Minimum new permission catalog

| Code | Grants | Teacher | Reviewer |
|---|---|---|---|
| `questions.view` | Browse and search the question bank | ✓ | |
| `questions.manage` | Create, edit, duplicate and archive questions, subjects and topics | ✓ | |
| `exams.view` | View exams and versions; download question papers and sheets | ✓ | ✓ |
| `exams.manage` | Create and edit drafts; **finalize**; archive | ✓ | |
| `answer_keys.view` | See and download answer keys | ✓ | |
| `students.view` | View the roster | ✓ | ✓ |
| `students.manage` | Create, import and archive students | ✓ | |
| `scans.upload` | Create batches and upload or capture sheets | ✓ | |
| `results.view` | View results, sheet images and statistics | ✓ | ✓ |
| `results.review` | Make corrections, assign students, supersede sheets, reprocess | ✓ | ✓ |
| `results.approve` | Approve and reopen results | ✓ | |
| `results.export` | Export CSV | ✓ | |

That is 12 codes.

**Finalization** is part of `exams.manage`. A separate `exams.finalize` was considered and
rejected for the first release, because every finalization is audited and its main risk, a wrong
key, is correctable by an audited answer-key amendment (D-3) without changing the finalized
version. Revisit if organizations need sign-off by someone other than the author.

### 6.3 Visibility (open decision A-8)

- **Organization-wide.** Permissions apply organization-wide: a Teacher sees every exam in the
  organization. This keeps authorization simple and matches department-level question sharing.
- **Creator scoping.** Per-teacher scoping (only exams I created or am a collaborator on) can be
  added later as an additional filter. It is not built in the first release.

## 7. Results access and export

- **Access.** Results and sheet images require `results.view`, and statistics follow the same
  rule. There is no public or student-facing access in this scope.
- **CSV export:**
  - requires `results.export`;
  - covers only approved results by default;
  - neutralizes formula injection (cells starting with `= + - @ \t \r` are prefixed);
  - is UTF-8 with a BOM for spreadsheet compatibility;
  - is audited with the row count.
- **Data minimization.** Exports contain the student number, name, group, score and,
  optionally, per-question outcomes. They never contain images.

## 8. Audit events (new)

| Phase | Events |
|---|---|
| R2 | `question.created`, `question.revised`, `question.archived`, `question.deleted`, `subject.*`, `topic.*` |
| R3 | `exam.created`, `exam.updated`, `exam.finalized`, `exam.key_amended` (reason, actor, previous and new key digest, changed positions), `exam.archived`, `exam.document_downloaded` (paper, key or sheet; key downloads always recorded) |
| R4 | `student.created`, `student.imported`, `student.archived`, `scan_batch.created`, `scan.uploaded`, `scan.rejected`, `scan.reprocessed` |
| R4/R6 | `result.corrected`, `result.student_assigned`, `sheet.superseded`, `result.approved`, `result.reopened`, `results.remarked` (after an amendment), `results.exported` |
| R6 | `scan.purged` (retention) |

Each event:
- is written in the same transaction as the change;
- carries allowlisted metadata only (ids, digests, counts, reason text length-limited, no images
  and no answer keys).

## 9. Retention and deletion

| Data | Proposal (the owner decides defaults in R6) |
|---|---|
| Original uploads and normalized images | Deleted N days after all of the exam form's current results are approved (configurable per organization) |
| Detection documents, results, corrections | Kept while the exam exists (needed to explain a mark) |
| Students | Archived, not deleted, while referenced. Hard deletion only via an explicit, audited erasure process that anonymizes the name and keeps the student number hash, decided with the owner |
| Audit log | Unchanged (append-only; external archival remains a documented limitation) |

Purging is done by a scheduled, idempotent command, and each purge is audited.

## 10. Threats specific to the new product

| Threat | Mitigation |
|---|---|
| A student or other unauthorized person obtains the answer key | Separate permission; no-store downloads; audit; no key in QR or sheet |
| Cross-tenant data access through new tables | RLS (R1) + application scoping + composite FKs + isolation matrix |
| Malicious PDF or image (parser exploits, decompression bombs) | Type sniffing, pixel limits, isolated worker with resource limits, maintained libraries |
| Swapped or foreign sheets in a batch | QR must match the batch's exam form; `wrong_form` rejection |
| Grade tampering after approval | Immutable corrections; approval lock; audited reopen; reproducible recomputation |
| Silent misreads altering marks | Uncertain → review; corpus-based thresholds; CI regression job |
| Storage enumeration or leakage | Opaque keys, private storage, no public URLs |
| Denial of service through large uploads | Byte caps while streaming, page and pixel limits, rate limits, bounded worker concurrency |
| Spreadsheet formula injection in exports | Cell neutralization |

## 11. Prerequisites before sensitive data (summary)

1. **R1:** the RLS decision is recorded in an ADR and, if adopted, implemented with proof tests.
2. **R1:** the essential account UI ships, so real users sign in through the product.
3. **R3/R4:** the storage backend is decided, with private access and encryption at rest
   documented as a deployment requirement.
4. **R4:** upload limits, worker isolation and processing limits are implemented and tested with
   malicious samples.
5. **R6:** the retention defaults are agreed and the purge job is implemented.
6. **Before any deployment:** the FE-1B networking gate (SECURITY.md) and the items above.
