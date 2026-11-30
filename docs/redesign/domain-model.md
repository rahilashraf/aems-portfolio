# AEMS domain model (Phase R0)

| | |
|---|---|
| **Status** | Proposed (Phase R0, pending review). Names and fields are candidates, not final |
| **Related** | [Requirements](product-requirements.md) · [Architecture](architecture.md) · [OMR design](omr-design.md) · [Security and tenancy](security-and-tenancy.md) |

No model in this document exists yet. R0 does not change models or migrations.

## 1. Principles

1. **Tenant scoped by construction.**
   - Every new table has a non-null `organization_id` (the existing `TenantScopedModel`) and is
     reached only through organization-scoped querysets.
   - References between tenant rows use **composite foreign keys** on
     `(organization_id, id)`, as `rbac.MembershipRole` and `InvitationRole` already do. A
     cross-tenant reference therefore cannot be stored, even through the ORM.
2. **Immutable where it matters.** Question revisions, exam versions and their items, detection
   documents and correction records are insert-only.
   - The database enforces it with triggers, as for the audit log (ADR-0016).
   - The runtime role cannot `UPDATE` or `DELETE` those rows, except retention deletion, which
     runs through an audited, narrow path.
3. **Snapshot by reference to immutable rows, not by copying text.** An exam version points at
   question *revisions*. Because revisions never change, the version is a true snapshot without
   duplicating question text.
4. **Derived data is recomputable.** Scores are a pure function of stored inputs and are stored
   for querying, together with the versions of the functions that produced them.
5. **Fewer tables.**
   - Store a value as a JSON document when it is always read and written as a whole and never
     queried relationally.
   - Use rows when the data is filtered, joined, constrained or individually audited.

## 2. Entity overview

```
Organization (existing) ─┬─ Subject ── Topic
                         │       │
                         │       └──── Question ──< QuestionRevision (immutable)
                         │                                  ▲
                         ├─ Exam (draft) ──< ExamItem ──────┘ (references Question)
                         │      │
                         │      └──< ExamVersion (immutable) ──< ExamVersionItem ──▶ QuestionRevision
                         │                 │
                         ├─ Student        │ template_key (code registry, not a table)
                         │      ▲          │
                         │      │          ▼
                         ├─ ScanBatch ──< ScannedSheet ──▶ (detection document, immutable per attempt)
                         │                       │
                         └─ ExamResult ◀─────────┘ (accepted sheet)
                                  │
                                  └──< MarkingCorrection (immutable)
```

## 3. Entities

Types are PostgreSQL types. Every entity also has:
- `id` (UUID);
- `organization_id`, except where noted;
- `created_at` and `updated_at`, where the row is mutable.

### 3.1 `Subject` and `Topic` (R2)

| Field | Notes |
|---|---|
| `Subject.name` | Unique per organization, case-insensitive (`Lower(name)`) |
| `Subject.archived_at` | Archive instead of delete once used |
| `Topic.subject_id` | Composite FK to the same organization's subject |
| `Topic.name` | Unique per subject, case-insensitive |

**Why tables and not free text:** consistent filtering, renaming in one place, and no
near-duplicate spellings. Two small tables are the smallest structure that gives that. Tags, a
hierarchy deeper than two levels and cross-subject topics are out of scope.

### 3.2 `Question` and `QuestionRevision` (R2)

`Question` (mutable head):

| Field | Notes |
|---|---|
| `subject_id`, `topic_id` (nullable) | Composite FKs; the topic must belong to the subject |
| `status` | `active` · `archived` |
| `current_revision_id` | The latest revision |
| `created_by_id` | User (audit and display; not an authorization boundary, see [security](security-and-tenancy.md) §6) |
| `search_vector` | Generated `tsvector` over the current stem, GIN-indexed (QB-7) |

`QuestionRevision` (immutable):

| Field | Notes |
|---|---|
| `question_id`, `number` | Unique `(question_id, number)` |
| `stem` | Text, length-limited (for example 4,000 characters) |
| `choices` | `jsonb` array of 2–5 non-empty strings (each length-limited) |
| `correct_index` | 0-based; `CHECK (correct_index >= 0 AND correct_index < jsonb_array_length(choices))` |
| `created_by_id`, `created_at` | Who made the edit |

**Why choices are JSON and not a `Choice` table:**
- Choices are always read and written together as part of one immutable revision.
- They are never queried individually.
- "Exactly one correct answer" becomes a single integer with a check constraint. A `Choice`
  table would need a partial unique index plus a deferred "exactly one" rule.

Item statistics address choices by index, which is stable within a revision.

**History (QB-3):** every edit inserts a revision and moves `current_revision_id`, so earlier
revisions remain readable. Deleting a question is allowed only if no `ExamItem` or
`ExamVersionItem` references it; otherwise the question is archived.

### 3.3 `Exam` and `ExamItem` (R3)

`Exam` is the editable draft container.

| Field | Notes |
|---|---|
| `title`, `subject_id`, `instructions` | Instructions are plain text |
| `template_key` | Sheet capacity and template family, e.g. `mc100-a4` (§3.5) |
| `status` | `draft` · `finalized` · `archived` |
| `created_by_id` | |

`ExamItem` holds the draft membership.

| Field | Notes |
|---|---|
| `exam_id`, `question_id` | Composite FKs; unique `(exam_id, question_id)`, so a question appears once |
| `position` | Unique `(exam_id, position)`; deferrable so reordering works in one transaction |
| `marks` | `smallint`, `CHECK (marks BETWEEN 1 AND 100)` |

A draft item references the **question**, not a revision. Finalization pins whatever revision is
current at that moment (§3.4).

### 3.4 `ExamVersion` and `ExamVersionItem` (R3)

The immutable snapshot created by **finalize** (EX-5, EX-6). Two terms keep the rest of this
document precise:

- **Exam form:** the printed artefact (question paper and answer sheet). It is defined by the
  **original version** created at finalization, and identified by that version's QR `form_token`.
  The first release has one form per exam (EX-8).
- **Key version:** any `ExamVersion` of a form. The original version is key version 1. Each
  **answer-key amendment** (EX-10, decision D-3) creates a new immutable key version of the **same
  form**, so the same printed sheets are marked with the corrected key.

`ExamVersion` (immutable once inserted):

| Field | Notes |
|---|---|
| `exam_id`, `number` | Unique `(exam_id, number)`. 1 = the original version; amendments are 2, 3, … |
| `kind` | `original` · `key_amendment` |
| `form_version_id` | The form's original version (self-reference). An original version points to itself; every amendment points to the same original version |
| `previous_version_id` | Amendments only: the key version being amended (the latest at that moment). Null for the original |
| `template_key`, `template_version` | The exact sheet layout printed (OMR design §3.4). Identical across all key versions of a form |
| `form_token` | Original versions only (null on amendments). Random 128-bit token, base32, unique **globally** so the QR code resolves without knowing the organization, but resolved only inside the uploader's organization ([security](security-and-tenancy.md) §4). Amendments share their original version's token through `form_version_id` |
| `question_count`, `total_marks` | Denormalized for validation and reporting. Identical across all key versions of a form |
| `key_digest` | SHA-256 over this version's canonical **effective** answer key (below). Results record it to prove which key marked them |
| `previous_key_digest` | Amendments only: `key_digest` of `previous_version_id` |
| `amendment_reason` | Amendments only: required, non-empty, length-limited |
| `document_digests` | `jsonb` SHA-256 of the first rendering of each PDF (verification only) |
| `created_by_id`, `created_at` | The finalizer (original) or the amending user (amendment) |

`ExamVersionItem` (immutable):

| Field | Notes |
|---|---|
| `exam_version_id`, `position` | Unique; positions 1…`question_count` with no gaps |
| `question_revision_id` | Composite FK; the snapshot |
| `marks` | Copied from the draft item (original) or the previous version (amendment) |
| `correct_index_override` | Nullable `smallint`. **Always null on an original version.** On an amendment, the corrected answer for this position; must be within the pinned revision's choice count |

**Effective answer key** of a key version: for each position,
`correct_index_override` if present, otherwise the pinned revision's `correct_index`.
Consequences:

- `QuestionRevision` is never changed. A key correction is data owned by the amending exam
  version, not an edit to the question bank. (Fixing the question itself for future exams is an
  ordinary new revision in the bank and affects no existing version.)
- An original version's key is exactly its revisions' keys, and it never changes.
- An amendment copies the previous version's items unchanged (same positions, revisions and
  marks), carries forward earlier overrides and adds new ones. Its key therefore differs from
  the previous version's only where an override was added or changed.

**Amendment rules** (enforced by the service and a database trigger on insert):

1. Only a key may change: positions, question revisions, marks, template and question count are
   identical to the previous version's.
2. At least one effective answer differs from the previous version's; `key_digest` ≠
   `previous_key_digest`.
3. Amendments always extend the latest key version of the form (a linear chain; no branches).
4. Voiding a question, accepting several answers or changing marks is **not** an amendment. They
   change the maximum score or the scoring rules, and are deferred
   ([scope](scope-and-migration.md) §3.1).

The **current key version** of a form is its highest-numbered version. New marking always uses
it.

Documents:

- **Question paper and answer sheet.** Rendered from the form, so they are identical for every key
  version of the form, with the same bytes, the same QR token and the same layout. Reprinting
  after an amendment produces sheets indistinguishable from the original print.
- **Answer-key PDF.** Rendered per key version. An amended key is labelled with its version
  number, the amendment reason and the positions changed. Earlier keys remain available (marked
  superseded) for audit.
### 3.5 Answer-sheet templates: a code registry, not a table

Candidate model `AnswerSheetTemplate` is **replaced by a versioned registry in code**:
- `scanning/omr/templates/` contains geometry as data plus a version number;
- the registry is reviewed like code;
- released versions are immutable (a test pins their geometry hashes).

Why not a table:
- Templates are not tenant data.
- They must never be edited after sheets are printed.
- They must ship in lock-step with the recognizer that reads them.

`ExamVersion.template_key` plus `template_version` identify the layout. See
[OMR design](omr-design.md) §3.

### 3.6 `Student` (R4, after the R1 RLS decision)

| Field | Notes |
|---|---|
| `student_number` | Digits only (the sheet's bubble field), normalized; unique per organization |
| `full_name` | Display and review only |
| `group_label` | Optional class or group text, indexed for filtering |
| `status` | `active` · `archived` |

There is nothing else: no email, date of birth, address, guardian, enrolment or account (ST-4).
Alphanumeric institutional identifiers that cannot be bubbled are a known limitation:
- the organization maps them to a numeric student number; or
- the reviewer assigns the student manually.

### 3.7 `ScanBatch` (R4)

One upload session (several files, or a camera session) for **one exam form**.

| Field | Notes |
|---|---|
| `form_version_id` | The form's original version. Every sheet must carry this form's QR token (verified). Unaffected by key amendments |
| `source` | `upload` · `camera` |
| `uploaded_by_id` | |
| `status` | `open` (camera) · `processing` · `complete` |
| `sheet_counts` | Derived; not stored, or cached only for display |

### 3.8 `ScannedSheet` (R4): the work item

One physical sheet image.

| Field | Notes |
|---|---|
| `batch_id`, `form_version_id` | Composite FKs. Sheets belong to the form; detections do not depend on the answer key, so a key amendment never requires reprocessing |
| `original_key`, `page_index` | Original upload object and page (PDFs hold many sheets) |
| `image_sha256` | Of the normalized page bitmap. Unique per `(organization_id, image_sha256)`, so the same image cannot be uploaded twice (SC-11) |
| `normalized_key` | Deskewed image object |
| `status` | `queued` · `processing` · `processed` · `needs_review` · `rejected` · `failed` · `superseded` |
| `rejection_code` | E.g. `blurred`, `markers_not_found`, `wrong_form`, `unsupported_template`, `qr_unreadable` (when the batch cannot disambiguate) |
| `claim_id`, `claimed_until`, `attempts`, `next_attempt_at` | Queue fields (architecture §4.2) |
| `detected_student_number` | Raw, with per-digit confidence in the detection document |
| `student_id` | Matched student or null |
| `detection` | `jsonb` detection document of the **current** attempt (immutable once written; previous attempts are kept in `ScannedSheetDetection` only if reprocessing is used, see below) |
| `recognizer_version`, `template_version` | Which code read it |

**Detections: a document, not `DetectedResponse` rows.**
- A sheet holds up to 100 responses with per-bubble fill ratios.
- Recognition writes them all at once and never updates them.
- They are read as a whole when marking or reviewing.

Row-per-response would cost up to 100 rows per sheet, and the relational shape buys nothing:
statistics come from results (§3.9), which are compact.

**Reprocessing:** if a sheet is reprocessed (new recognizer version or explicit retry), the
previous detection moves to an append-only `ScannedSheetDetection` history row before the sheet
is updated, so every detection that ever produced a result stays inspectable. If reprocessing is
never enabled, this table stays empty.

### 3.9 `ExamResult` (R4 core, R6 approval)

One per student per **key version**. The current results of a form are those of its current key
version.

| Field | Notes |
|---|---|
| `exam_version_id`, `student_id` | Composite FKs. `exam_version_id` is the key version that marked this result. **Unique `(exam_version_id, student_id)`** blocks two results for one student per key (SC-11) |
| `sheet_id` | The accepted sheet |
| `status` | `provisional` · `needs_review` · `approved` · `superseded` (re-marked under a later key version) |
| `superseded_by_id` | The result for the same student under the next key version (set together with `superseded`) |
| `score`, `max_score` | Integers |
| `outcomes` | `jsonb` array per position: response (`A`–`E`, `blank`, `multiple`, `uncertain`), source (`detected` or `corrected`), correct (bool), marks awarded |
| `key_digest`, `recognizer_version`, `scoring_version` | Reproducibility (RE-8) |
| `approved_by_id`, `approved_at` | |

A sheet whose student number matches nobody, or a second sheet for the same student, creates **no
result**. It waits in review until resolved (assign a student, or mark the sheet superseded).

`needs_review` means at least one **blocking** item: an *uncertain* response, or an unknown or
duplicate student. A confidently detected *multiple* response is shown in `outcomes` and flagged,
but does not by itself set `needs_review` or block approval (SC-10, [OMR design](omr-design.md)
§5).

**Re-marking after a key amendment** (EX-10, RE-9). In the same transaction as the amendment:

1. Every non-superseded result of the previous key version is recomputed with the new key from the
   **same** detection and the **same** corrections (corrections describe what the student marked,
   so they are key-independent and carry forward).
2. A new result row is inserted for the new key version, with status `provisional`, or
   `needs_review` if blocking items remain. Results that were approved must be **approved again**;
   the UI highlights changed scores.
3. Each previous result is set to `superseded` with `superseded_by_id`. Its score, outcomes and
   `key_digest` are never changed, so every earlier result stays inspectable and explainable.
4. The amendment and the re-marking are audited (`exam.key_amended` with reason, actor, previous
   and new key digest and changed positions; `results.remarked` with counts).

Sheets still in processing are marked against whichever key version is current when their
processing completes. The amendment and sheet completion serialize on the form's original version
row, so no result is marked with a key that was superseded before it was written.

### 3.10 `MarkingCorrection` (R4/R6), replacing the candidate `MarkingReview`

Immutable. One row per manual change.

| Field | Notes |
|---|---|
| `sheet_id`, `result_id` (nullable) | `response` and `student` corrections belong to the sheet (key-independent, carried across key versions). `reopen_result` refers to a result |
| `kind` | `response` · `student` · `supersede_sheet` · `reopen_result` |
| `position` | For `response` corrections |
| `before`, `after` | `jsonb` values |
| `reason` | Required, non-empty, length-limited |
| `actor_id`, `created_at` | |

A correction never edits the detection. The result is recomputed from
detection + corrections + key. "Review" is a **state** (`needs_review`) plus these records, not a
separate model.

## 4. Candidate list: decisions

| Candidate | Decision |
|---|---|
| Question | Kept, split into `Question` (head) and immutable `QuestionRevision` |
| Exam | Kept (draft container) |
| ExamQuestion | Kept as `ExamItem` |
| ExamVersion | Kept, plus `ExamVersionItem` |
| AnswerSheetTemplate | **Code registry**, not a table |
| Student | Kept, minimal |
| ScanBatch | Kept |
| ScannedSheet | Kept; it is also the queue work item |
| DetectedResponse | **Folded** into the sheet's detection document |
| ExamResult | Kept |
| MarkingReview | Replaced by the `needs_review` state plus immutable `MarkingCorrection` |
| Added | `Subject`, `Topic` (categorization) and optional `ScannedSheetDetection` (history when reprocessing) |

Net new tables: about 13, including the optional history table. The candidate list had 11, but
two of its entries turned into code or JSON.

## 5. Constraints, indexes and lifecycle

| Concern | Rule |
|---|---|
| Tenant isolation | `organization_id` on every row; composite FKs for every tenant reference; RLS per R1 decision |
| Immutability | Triggers block `UPDATE`/`DELETE` on revisions, versions, version items, corrections and detection history. Key corrections are new key versions, never updates |
| Amendments | Insert-time trigger checks the amendment rules (§3.4): same items, revisions, marks and template as the previous version; a different `key_digest`; a linear chain per form |
| Draft ↔ finalized | `Exam.status = finalized` blocks item changes (service rule plus trigger) |
| Version completeness | Positions 1…n contiguous; `n <= template capacity` |
| Indexes | Lead with `organization_id`: questions `(organization_id, subject_id, status)`, GIN on `search_vector`; sheets `(organization_id, status, next_attempt_at)` for the queue; sheets `(form_version_id, status)`; results `(exam_version_id, status)`; versions `(form_version_id, number)`; students `(organization_id, student_number)` unique |
| Deletion | Questions, subjects and topics in use are archived, not deleted. Exams with a version are archived. Students with results are archived |
| Retention | Scan images expire per policy ([architecture](architecture.md) §5.4). Rows referencing them keep `*_key` and a `purged_at` marker; results and corrections remain |
| Audit | Create, update, archive, finalize, upload, reprocess, correct, approve, reopen, export and purge, each in the same transaction as the change |

## 6. Open decisions

| # | Decision | Options | Recommendation | Decide in |
|---|---|---|---|---|
| D-1 | Topic structure | Free text · `Topic` table · tags | `Topic` table under `Subject` | R2 |
| D-2 | Question visibility within an organization | Organization-wide bank · per-teacher banks · shared and private | Organization-wide (reuse is the point); creator recorded | R2 |
| D-3 | Answer-key mistake found after printing | Forbid (a wrong key needs a new exam and a reprint) · key-only amendment | Allow **key-only amendment** as specified in §3.4 and §3.9: a new immutable key version of the same form with version-owned overrides; original version and key preserved; same QR token; all results re-marked as new rows and previous results superseded; audited. **Final decision in R3**; if rejected, EX-10 and RE-9 are dropped and a wrong key requires a new exam | R3 |
| D-4 | Per-sheet serial numbers in the QR | Form token only · form token plus serial | Form token only; duplicates detected by image hash and student. Revisit if duplicate photos of one sheet prove common | R4 |
| D-5 | Marks granularity | Integers · decimals | Integers 1–100 | R3 |
| D-6 | Keeping detection history | Always · only on reprocess | Only on reprocess | R4 |
