# AEMS architecture after the redesign (Phase R0)

| | |
|---|---|
| **Status** | Proposed (Phase R0, pending review) |
| **Decision record** | [ADR-0021](../adr/0021-product-redesign-automated-examination-and-marking.md) |
| **Baseline** | `main` @ `903de6c6d42c94772245ade361040e233ae4053c` (Phase 1 backend, FE-1A, FE-1B) |

This document reviews the existing system against the new product
([requirements](product-requirements.md)) and proposes the smallest architecture that delivers it.
Sections marked **Open** are decisions deliberately left to the phase that first needs them.

## 1. What exists today (verified in the repository)

| Layer | Component | Status for the redesign |
|---|---|---|
| Backend | Django 5.2 LTS, DRF, Python 3.13, PostgreSQL 17 | **Keep** |
| | `accounts`: users, JWT access + rotating refresh sessions, password reset, session management | **Keep**; UI completed in R1 |
| | `organizations`: organizations, memberships, invitations, platform administration | **Keep** |
| | `rbac`: permission registry, system roles (Owner, Admin, Member), custom roles, Owner invariant | **Keep**; extend the catalog (R2+) |
| | `audit`: append-only audit log, separate owner/runtime DB roles | **Keep**; new event types per phase |
| | `core`: Problem Details errors, pagination, request ids, structured logs, security events | **Keep** |
| | Outboxes: password-reset and invitation email delivery, using `SKIP LOCKED` claims, leases and bounded retries, run by management commands | **Keep**; the same pattern drives scan processing (§4) |
| | Request limits: 2.5 MiB body cap, JSON only | **Keep** for JSON; dedicated upload endpoints in R4 (§5.3) |
| | No file storage, no background worker, no Redis/Celery | Storage added in R3/R4 and a worker in R4 (§4, §5) |
| Frontend | Next.js 16, React 19, TypeScript, Tailwind/shadcn design system (FE-1A) | **Keep** |
| | Same-origin `/api/v1` proxy, in-memory session, organization context, nonce CSP (FE-1B) | **Keep**; the upload route needs streaming (§5.3) |
| | `Permissions-Policy: camera=()` | Revisit in R5 (§6) |
| Delivery | Backend CI (6 checks), Frontend CI (6 checks with real-backend E2E), pre-commit, Dependabot | **Keep**; add OMR accuracy job in R4 |

Nothing is deleted or rewritten. New capabilities arrive as new Django apps and frontend routes.

## 2. Target system

```
 Browser (teacher, phone)                       Next.js (frontend origin)
 ─────────────────────────                      ───────────────────────────────────────
 pages: bank, exams, scans, review, results ──▶ /api/v1/*  same-origin proxy (FE-1B)
 camera capture (R5)                             /api/v1/…/scans/ upload route (streaming, R4)
                                                         │
                                                         ▼
                                       Django API (web process, runtime DB role)
                                       ├─ accounts / organizations / rbac / audit / core   (Phase 1)
                                       ├─ questions   (R2)   question bank and revisions
                                       ├─ exams       (R3)   drafts, versions, documents
                                       ├─ students    (R4)   minimal roster
                                       ├─ scanning    (R4)   batches, sheets, detections
                                       └─ results     (R4/R6) results, corrections, approval
                                                │                       │
                                   PostgreSQL 17 (RLS per R1)      private object storage
                                                ▲                       ▲
                                                │                       │
                                       OMR worker process (R4): same codebase, separate
                                       container, no inbound network, CPU/memory/time limits
```

### 2.1 New Django apps

One app per bounded context, following the existing conventions (services and selectors,
`OrganizationScopedViewMixin`, `HasOrgPermission`, Problem Details, audit in the same
transaction):

| App | Owns | First phase |
|---|---|---|
| `questions` | Subjects, topics, questions, question revisions | R2 |
| `exams` | Exams (drafts), exam items, exam versions, version items, document generation, sheet-template registry | R3 |
| `students` | Minimal student roster | R4 |
| `scanning` | Scan batches, scanned sheets, the OMR recognizer and the processing loop | R4 |
| `results` | Results, marking corrections, approval, export, statistics | R4 (core), R6 (completion) |

The OMR recognizer lives in `scanning/omr/` as a pure library (image in, detection document out)
with **no Django imports**. That keeps it testable in isolation and runnable by the worker
without HTTP.

## 3. Requests and responsibilities

| Concern | Where | Notes |
|---|---|---|
| Authorization | Backend only | Frontend checks are presentation; every endpoint is organization-scoped and permission-checked (existing rule) |
| Validation | Backend services | The frontend mirrors validation for usability only |
| Marking | Backend, pure function | `score(key, responses, corrections) → result`, versioned (`scoring_version`) |
| OMR | Worker | Never in the web request path |
| PDF generation | Backend (§5.2) | Deterministic from immutable data |
| Audit | Same transaction as the change | Existing ADR-0016 rule |

## 4. Background processing

### 4.1 Is a separate worker necessary?

**Yes, for OMR; no new queue technology.**

- **Why a worker.** OMR is CPU- and memory-heavy, takes seconds per page, processes untrusted
  images and PDFs, and must survive retries. Doing it inside a web request would:
  - tie up web workers;
  - make timeouts user-visible;
  - mix untrusted-file parsing with the process that holds user sessions.
- **Why no Redis or Celery.** The repository already has a proven pattern: a PostgreSQL table is
  the queue, workers claim rows with `SELECT … FOR UPDATE SKIP LOCKED`, take a lease, retry with
  a bounded budget, and record outcomes (ADR-0014, ADR-0018). Throughput needs (classroom batches
  of tens to hundreds of sheets) fit this pattern. Adding a broker would add infrastructure,
  failure modes and a second consistency domain without solving a measured problem.

**Recommendation:**
- The `ScannedSheet` row is the work item, so there is no generic job table.
- A `process_scans` management command runs as a long-lived loop in its own container (the
  "OMR worker").
- Scheduling for the existing outboxes stays as documented.

**Revisit if** measured throughput in R7 shows the database queue is a bottleneck, or several
unrelated job types appear. Neither is expected in this scope.

### 4.2 Retries and idempotency

| Rule | Design |
|---|---|
| Claim | One sheet per short transaction with `FOR UPDATE SKIP LOCKED`. The claim records `claim_id`, `claimed_until` (lease) and `attempts += 1` |
| Process | Outside the claim transaction: read the image from storage, run the recognizer (pure, deterministic) |
| Complete | One transaction, using compare-and-set on `claim_id`. It writes the detection document, the sheet status, the provisional result and the audit event. A stale claim (lease expired and taken over) writes nothing |
| Retry | Only on transient failures (storage unavailable, worker crash): exponential backoff up to `max_attempts` |
| Permanent failure | Unreadable file, wrong form or quality rejection: recorded once with an error code, never retried automatically |
| Idempotency | Detection is a pure function of (image bytes, template version, recognizer version). Re-running yields the same document; completion is keyed by (sheet, recognizer version) |
| Reprocessing | Explicit user action (or a new recognizer release) before approval only. It creates a new detection, and the previous one is kept in history |
| Exhausted budget | The sheet is marked `failed` with the reason and shown to the user. Nothing is silently dropped |

### 4.3 Other asynchronous work

- **PDF generation** is expected to be fast enough to run synchronously (§5.2). R3 measures it,
  and it moves to the worker only if it exceeds the request budget.
- **CSV export and statistics** are computed on request from stored results, with bounded size.

## 5. Files

### 5.1 What is stored

| Object | Source | Sensitivity | Lifetime |
|---|---|---|---|
| Original upload (PDF/PNG/JPEG) | Teacher | Personal data (names, handwriting) | Retention policy (§5.4) |
| Normalized page image (deskewed PNG per sheet) | Worker | Same | Same |
| Review crops | Derived on demand from the normalized image | Same | Not stored |
| Generated PDFs | Deterministic: question paper and sheet from the exam form; answer key per key version | Answer key is **confidential** | Not stored: regenerated on demand (§5.2) |

### 5.2 Generated documents

- **No storage of generated PDFs.** Question papers, answer keys and sheets are rendered on
  request from the immutable exam version and the pinned template version.
  - The question paper and the answer sheet depend only on the exam **form**, so they are
    byte-identical for every key version of the form, including after an answer-key amendment
    ([domain model](domain-model.md) §3.4).
  - The answer-key PDF is rendered per key version.
  - Determinism is a requirement (EX-7).
  - The first rendering's SHA-256 is recorded so a later rendering can be verified identical.
  - Fixed fonts, embedded and pinned; no timestamps in content; fixed PDF metadata.
- **Library (Open, decided in R3).**
  - **Recommendation:** ReportLab (BSD licence). It draws with exact coordinates, which OMR
    geometry requires, and handles text flow for question papers.
  - **Alternative:** WeasyPrint (HTML/CSS) is pleasant for papers but weaker for precise sheet
    geometry.
  - One library for all three documents is preferred.
- **QR codes:**
  - **Generation:** a small pure-Python generator such as `segno` (BSD), decided in R3.
  - **Decoding:** OpenCV's built-in QR detector (no extra dependency), verified in R4.

### 5.3 Uploads

The FE-1B proxy buffers bodies up to 1 MiB and Django caps bodies at 2.5 MiB. Both are correct
for JSON and must stay. Scan uploads need:

- **A dedicated upload endpoint** (`multipart/form-data`) with its own limits, initially proposed
  as:
  - ≤ 20 MiB per file;
  - ≤ 50 pages per PDF;
  - ≤ 25 files per request.

  These are confirmed by measurement in R4.
- **Streaming through the proxy** for that route only, with a hard byte cap enforced while
  streaming. Never raise the global JSON limits.
- **Option rejected for now:** direct browser-to-storage presigned uploads. They avoid the proxy
  but need storage CORS, a wider `connect-src` CSP and a second authorization path. Reconsider
  only if upload sizes grow.

### 5.4 Storage backend (Open, decided in R3/R4)

- **Recommendation:** Django's storage API, so code never touches paths directly.
  - **Production:** private S3-compatible object storage, with no public ACLs and no public URLs.
  - **Development and CI:** the local filesystem, or MinIO in docker compose if the S3 code path
    must be exercised.
- **Access.** Files are only ever served through authenticated, permission-checked API endpoints
  that stream bytes with `Cache-Control: no-store`. They are never served by a static server or a
  signed public URL in this scope.
- **Keys.** Object keys are opaque (`org/<org-uuid>/scans/<sha256>`), so they leak neither names
  nor exam titles. The organization prefix is checked on read as defence in depth.
- **Retention.** Configurable per organization, with a conservative default: delete images N
  days after result approval while keeping results and audit. Deletion is audited, and a
  scheduled command removes expired objects. The exact default is **Open** (R6) and must be
  agreed with the owner.

## 6. Frontend

- **Reuse:**
  - the FE-1A design system;
  - the FE-1B API client, session and organization context;
  - TanStack Query;
  - the real-backend E2E harness.
- **New routes** under `/o/[orgId]/`:
  - `questions` (R2);
  - `exams` (R3);
  - `students` and `scans` (R4);
  - `review` (R4/R6);
  - `results` (R6).
- **Sign-in, sign-out, password reset and password change** UI arrive in R1, so the product is
  usable without the test-only sign-in path.
- **Camera capture (R5).**
  - **First choice:** `<input type="file" accept="image/*" capture="environment">`. It uses the
    phone's native camera app, needs no permission prompt or Permissions-Policy change, and
    produces full-resolution photos.
  - **Possible follow-up:** a live viewfinder with framing guidance (`getUserMedia`). It requires
    changing `Permissions-Policy` to `camera=(self)`, so it is a separate, reviewed decision (R5).
  - **Quality feedback** comes from the server's quality gate. Lightweight client-side pre-checks
    (resolution, an obvious blur metric) are optional.

## 7. Infrastructure review

| Need | Current | Proposal | Phase |
|---|---|---|---|
| Relational data | PostgreSQL 17 | Unchanged; RLS per R1 decision | R1 |
| Background work | Management-command outboxes | `process_scans` worker container, same pattern | R4 |
| File storage | None | Storage API + private object storage | R3 (if generated files are ever stored) / R4 |
| Image processing | None | OpenCV (headless) + NumPy | R4 |
| PDF rasterization (uploads) | None | `pypdfium2` (Apache-2.0/BSD) recommended. **Avoid AGPL libraries (e.g. PyMuPDF)** in this proprietary repository | R4 |
| PDF generation | None | ReportLab (recommended) | R3 |
| QR generate / decode | None | `segno` / OpenCV | R3 / R4 |
| Upload streaming | Proxy buffers 1 MiB | Streaming route with cap | R4 |
| Scheduling | Documented as deferred | Same: worker loop is long-running; retention job scheduled externally | R4/R6 |

Every new dependency still goes through the existing policy:
- the newest patch release that is at least 14 days old;
- exact pins;
- licence review;
- vulnerability audit;
- the owner's approval in its phase.

None is installed in R0.

## 8. Open decisions

| # | Decision | Recommendation | Decide in |
|---|---|---|---|
| A-1 | PostgreSQL RLS adoption and scope | Adopt for all tables holding exam, student, scan or result data; evaluate retrofitting existing tenant tables ([security](security-and-tenancy.md) §2) | R1 (mandatory gate) |
| A-2 | PDF library | ReportLab | R3 |
| A-3 | Storage backend in production; MinIO in dev/CI | S3-compatible private bucket; filesystem in dev unless S3 paths need coverage | R3/R4 |
| A-4 | Upload limits | 20 MiB/file, 50 pages, 25 files/request, then measure | R4 |
| A-5 | PDF rasterizer | `pypdfium2`, run in a subprocess with resource limits | R4 |
| A-6 | Live camera viewfinder vs native capture | Native capture first | R5 |
| A-7 | Retention defaults | Images deleted 180 days after approval (placeholder pending owner decision) | R6 |
| A-8 | Exam visibility: organization-wide vs creator-scoped | Organization-wide with permissions first ([security](security-and-tenancy.md) §6) | R2/R3 |
