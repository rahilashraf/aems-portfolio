# AEMS product requirements (Phase R0)

| | |
|---|---|
| **Product** | AEMS — Automated Examination & Marking System |
| **Status** | Proposed (Phase R0, pending review) |
| **Decision record** | [ADR-0021](../adr/0021-product-redesign-automated-examination-and-marking.md) |
| **Related** | [Architecture](architecture.md) · [Domain model](domain-model.md) · [OMR design](omr-design.md) · [Security and tenancy](security-and-tenancy.md) · [Roadmap](development-roadmap.md) · [Scope and migration](scope-and-migration.md) |

## 1. Purpose

AEMS lets schools, universities, training providers and individual teachers run **paper-based
multiple-choice examinations end to end**:

1. Keep a reusable multiple-choice question bank.
2. Build an examination from it.
3. Print the question paper and a standardized bubble answer sheet.
4. Scan the completed sheets (PDF/image upload, or a phone camera).
5. Read the bubbles automatically with Optical Mark Recognition (OMR).
6. Mark them against the finalized answer key.
7. Review anything ambiguous, then approve and export the results.

It replaces the earlier, broader "Assessment & Examination Management System" direction (online
and paper-based assessment of many kinds). The narrower product is deliberate: one complete,
reliable workflow is more valuable — and more demonstrable as engineering work — than many
partial ones.

## 2. Users and personas

| Persona | Goals | Notes |
|---|---|---|
| **Owner / Admin** | Set up the organization, invite staff, assign roles, see everything | Existing Phase 1 roles; unchanged |
| **Teacher** | Write questions, build and finalize exams, print, scan, review and approve results | New default role (R2); the main user |
| **Marking reviewer** (optional) | Resolve ambiguous scans and correct detections, without editing exams | Optional role an organization can create; see [security](security-and-tenancy.md) §6 |
| **Platform administrator** | Provision organizations | Existing; grants no tenant access |

Students are **not users**. They exist only as minimal records for identifying answer sheets
(§3.6). There are no student accounts, logins or portals in this product.

## 3. Functional requirements

**Terms.**
- An **exam version** is an immutable snapshot of an examination.
- The first version, created at finalization, defines the printed **exam form**: the question
  paper, the answer sheet and the QR token.
- An answer-key amendment (EX-10) creates a further **key version** of the same form. Uploads,
  results and statistics are per form, marked with the form's current key version
  ([domain model](domain-model.md) §3.4).

Requirement identifiers (`QB-1`, `EX-1`, …) are referenced by the roadmap's acceptance criteria.

### 3.1 Question bank (R2)

| ID | Requirement |
|---|---|
| QB-1 | Authorized users create multiple-choice questions with a stem and **2 to 5** answer choices. |
| QB-2 | Exactly **one** choice is correct. The backend rejects zero or several correct choices. |
| QB-3 | Questions can be edited. Every saved edit creates a new immutable **revision**; earlier revisions remain readable. |
| QB-4 | Questions can be duplicated (a new question whose first revision copies the source's current revision). |
| QB-5 | Questions can be archived and unarchived. Archived questions cannot be added to new exams but stay valid wherever already used. Questions referenced by a finalized exam cannot be deleted. |
| QB-6 | Questions are categorized by **subject** and an optional **topic** within that subject. |
| QB-7 | Questions can be searched (stem text) and filtered (subject, topic, status, author), with pagination. |
| QB-8 | A question can be used in any number of examinations. |
| QB-9 | Editing a question never changes an examination that is already finalized (see EX-6). |
| QB-10 | Question text is plain text with line breaks in the first release (no rich text, images or formulas; see [scope](scope-and-migration.md) §3). |

### 3.2 Examination builder (R3)

| ID | Requirement |
|---|---|
| EX-1 | Create a **draft** examination with a title, subject, optional instructions and an answer-sheet capacity (25, 50 or 100 questions). |
| EX-2 | Add questions from the question bank, remove them and reorder them. |
| EX-3 | Set marks per question (positive whole numbers; default 1). |
| EX-4 | Validation before finalization: at least one question; no more questions than the sheet capacity; no archived or duplicate questions; every question still valid (QB-1/QB-2). |
| EX-5 | **Finalize** a draft into an immutable **exam version**: the exact question revisions, their order, the marks and the answer key are fixed. |
| EX-6 | A finalized version never changes. Later edits to the draft or to bank questions do not affect it. |
| EX-7 | Generate, for a finalized version: the **question paper** (PDF), the **answer key** (PDF) and the **OMR answer sheet** (PDF). Generation is deterministic: the same version always produces the same documents. |
| EX-8 | One form per exam in the first release: every student receives the same questions in the same order. |
| EX-9 | No online exam delivery: AEMS never shows questions to students on screen. |
| EX-10 | **Answer-key amendment** (subject to decision D-3, made in R3). If a finalized key is wrong, an authorized user records a corrected key with a reason. This creates a new immutable key version of the **same printed form**: same questions, order, marks, template and QR token, with version-owned corrections to the key. The original version and its key are preserved, and question-bank revisions are never changed ([domain model](domain-model.md) §3.4). |

### 3.3 OMR answer sheets (R3)

| ID | Requirement |
|---|---|
| SH-1 | AEMS generates its own standardized sheets; no proprietary hardware or preprinted commercial forms. |
| SH-2 | Each sheet carries: exam title and identifier, form/template identifier, a handwritten **student name** box, a bubbled **student number**, numbered **answer bubbles** (A–E as needed), registration (alignment) markers and a **QR code** identifying the exam form. |
| SH-3 | Fixed-capacity templates for **25, 50 and 100** questions. |
| SH-4 | The QR code identifies the exam form only. It never encodes a student's identity, the answer key or anything secret. |
| SH-5 | Templates are versioned. A sheet printed for an exam version can always be read by the template version it was printed with. |
| SH-6 | Layout, tolerances and identification are specified in [OMR design](omr-design.md) §2–3. |

### 3.4 Scanning and marking (R4, R5)

| ID | Requirement |
|---|---|
| SC-1 | Upload scanned **PDF**, **PNG** or **JPEG** files for an exam form (one or many sheets per upload). |
| SC-2 | Capture sheets with a **phone camera** in the responsive web application (R5). |
| SC-3 | Validate every file: type by content (not extension), size, page count, pixel dimensions. Reject anything else with a clear reason. |
| SC-4 | Identify the template and exam form from the QR code and confirm it matches the exam form the upload is for (all key versions of a form share its QR token). |
| SC-5 | Correct rotation and perspective using the registration markers. |
| SC-6 | Reject captures that are too poor to read reliably (blur, glare, missing markers, too small), with a reason the user can act on. |
| SC-7 | Detect every answer bubble and the student-number bubbles. |
| SC-8 | Classify each question's response as **blank**, **single**, **multiple** or **uncertain**. |
| SC-9 | Mark single responses against the answer key of the form's current key version (immutable once created); compute scores deterministically. |
| SC-10 | Never guess silently. Response handling distinguishes a **reliable detection of an invalid response** from an **unreliable detection**:<br>• one confidently detected correct answer: full marks, no review;<br>• one confidently detected incorrect answer: 0, no review;<br>• confidently detected blank: 0, no review;<br>• confidently detected **multiple** answers: 0, **flagged visibly** in the result details. Review is **optional**: a teacher may inspect it and apply an audited correction if the detection was wrong, but it does **not** block approval;<br>• **uncertain** detection: no marks awarded until resolved, and review is **required**, so the result cannot be approved while any uncertain response remains.<br>Unreadable or unknown student numbers and duplicate submissions also **require** review. |
| SC-11 | Detect duplicate submissions: the same image uploaded twice, and a second sheet for a student who already has one for the same exam form. |
| SC-12 | Keep processing status and history: who uploaded what, when it was processed, with which recognizer version, and what happened. |
| SC-13 | Reprocessing the same image with the same recognizer version produces the same detection. |
| SC-14 | No AI or machine-learning grading. Detection is classical image processing with documented thresholds. |

### 3.5 Results and review (R4 review basics, R6 completion)

| ID | Requirement |
|---|---|
| RE-1 | A result per student per exam form, marked with the form's current key version: score, total, percentage and per-question outcome. |
| RE-2 | Answer-level detail: detected response, the key, the outcome, and the sheet image crop for that question. |
| RE-3 | A review queue for everything SC-10 flags: required items (uncertain responses, unknown or duplicate students) block approval, while optional items (multiple responses) are listed for inspection but do not block it. |
| RE-4 | Manual corrections (response or student identity) require a **reason** and are recorded with who, when, before and after. The original detection is never overwritten. |
| RE-5 | Results are **approved** (finalized) explicitly. Approved results are read-only; reopening requires permission and a reason and is audited. |
| RE-6 | CSV export of approved results (safe against spreadsheet formula injection). |
| RE-7 | Basic statistics per exam form (current key version): count, mean, median, minimum, maximum, standard deviation, score distribution, and per-question percentage correct and choice distribution. |
| RE-8 | Recomputing a result from the same detection, corrections and key always gives the same score. |
| RE-9 | After an answer-key amendment (EX-10), every existing result of the form is re-marked with the new key as a new result linked to the new key version. Prior results are preserved unchanged and marked superseded. Re-marked results need approval again, and the amendment and re-marking are audited. |

### 3.6 Student identification (R4)

| ID | Requirement |
|---|---|
| ST-1 | Minimal student records per organization: **student number** (unique in the organization), **name**, optional **group/class** label, active/archived status. |
| ST-2 | Create students manually and by CSV import. |
| ST-3 | Bubbled student numbers are matched to these records; unmatched numbers go to review. |
| ST-4 | No student accounts, contact details, dates of birth, enrolments, timetables or other SIS data. |

## 4. Non-functional requirements

| Area | Requirement |
|---|---|
| **Security** | All Phase 1 guarantees remain (see [security and tenancy](security-and-tenancy.md)). The PostgreSQL RLS decision is resolved **before** student, exam or scan data exists (R1). |
| **Privacy** | Scans contain names and handwriting: private storage only, least-privilege access, configurable retention, audited deletion. |
| **Correctness** | Marking is deterministic and reproducible; every manual change is traceable. |
| **Reliability** | Scan processing is asynchronous, retried safely and idempotent; a failed sheet never blocks the rest of a batch. |
| **Accuracy** | Measured objectively on a labelled test corpus before release ([OMR design](omr-design.md) §8). No accuracy is claimed before it is measured. |
| **Accessibility** | Web UI meets WCAG 2.2 AA (existing standard). Printed sheets use high contrast and large targets. |
| **Performance** | Budgets are set in R4 from measurements; none are assumed here. |
| **Maintainability** | Reuse the Phase 1 foundation; avoid new infrastructure unless it is justified ([architecture](architecture.md)). |

## 5. Explicitly out of scope

Online exam-taking, written/essay/short-answer questions, AI or ML grading, student accounts,
a student information system, LMS features (courses, assignments, gradebooks), multiple correct
answers, partial credit, negative marking, multiple shuffled forms, rich-text/image questions,
handwriting recognition and proprietary scanner hardware. Details and rationale:
[scope and migration](scope-and-migration.md) §3.

## 6. Success measures (to be confirmed with data)

- A teacher can go from an empty question bank to approved, exported results for a printed exam
  using only AEMS.
- Every result can be explained from stored data: the sheet image, the detection, the
  corrections and the key.
- Silent misreads (a wrong answer recorded as confident) on the release test corpus meet the
  threshold agreed in R4 ([OMR design](omr-design.md) §8). The threshold is set after the
  baseline is measured, not assumed here.
