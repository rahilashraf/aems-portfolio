# Scope and migration (Phase R0)

| | |
|---|---|
| **Status** | Proposed (Phase R0, pending review) |
| **Decision record** | [ADR-0021](../adr/0021-product-redesign-automated-examination-and-marking.md) |

This document records:
- how the product scope changes;
- what is kept, changed or deferred in the existing system;
- how earlier plans are marked without rewriting history.

## 1. Product name and positioning

| | Before | After |
|---|---|---|
| Name | AEMS — Assessment & Examination Management System | **AEMS — Automated Examination & Marking System** |
| Positioning | Multi-organization platform for online and paper-based examinations of many kinds | Focused workflow: MCQ question bank → printed exam → bubble sheet → scan → OMR → marking → review → results |
| Users | Staff and (implicitly) students | Staff only; students are minimal records |

The acronym stays the same, so repository, package and container names do not change.

## 2. Existing system: retained, changed, deferred

Nothing is deleted. Git history is not rewritten.

| Component | Decision | Notes |
|---|---|---|
| Accounts, authentication, sessions, password reset | **Retained** | UI completed in R1 |
| Organizations, memberships, invitations, onboarding | **Retained** | Organization types (school, university, training, other) remain valid |
| Platform administration | **Retained** | |
| RBAC: Owner, Admin, Member; custom roles | **Retained**; **extended** | A Teacher role and 12 new permission codes from R2 ([security](security-and-tenancy.md) §6) |
| Audit log, database role split | **Retained**; **extended** | New event types per phase |
| Core API conventions, Problem Details, pagination, logging | **Retained** | |
| Outbox delivery pattern | **Retained**; **reused** | The scan queue follows it ([architecture](architecture.md) §4) |
| Backend and Frontend CI | **Retained**; **extended** | An OMR corpus job from R4 |
| FE-1A design system and shell | **Retained** | |
| FE-1B proxy, session, organization context, CSP | **Retained**; **changed in later phases** | Streaming upload route (R4); camera policy only if a live viewfinder is approved (R5) |
| Review routes `/dev/ui`, `/dev/shell` | **Retained** | |
| Product description strings in code | **Changed in R1** | `backend/config/settings/base.py` (OpenAPI description), `docs/api/openapi.yaml` (regenerated), `frontend/src/app/layout.tsx` (metadata). Not changed in R0 (documentation-only phase) |

## 3. Removed from scope

These are removed from the product, not deferred to an unnamed later phase. Re-adding any of them
requires a new product decision.

| Removed | Why |
|---|---|
| Online exam-taking (on-screen delivery, timers, proctoring) | The product is paper-based by design; online delivery is a different product with different security problems |
| Written-response, short-answer and essay questions | Not machine-markable without handwriting recognition or AI |
| AI or machine-learning grading | Conflicts with determinism and explainability; classical OMR is sufficient for bubbles |
| Handwriting recognition (including student names) | Same; names are shown to reviewers as images instead |
| Student accounts, portals and self-service results | Students are minimal identification records only |
| Student information system features (enrolment, timetables, attendance, contacts, guardians) | Out of product focus; privacy risk |
| LMS features (courses, assignments, gradebooks, content) | Out of product focus |
| Billing and self-service signup | Not part of the portfolio product |

### 3.1 Deferred (possible later, explicitly not in R1–R7)

| Deferred | Note |
|---|---|
| Multiple shuffled forms per exam | The domain model allows several versions; the first release prints one form (EX-8) |
| Multiple correct answers, partial credit, negative marking | Scoring is versioned (`scoring_version`), so these can be added without breaking old results |
| Voiding a question, or accepting several answers for one question after printing | Not an answer-key amendment: these change the maximum score or the scoring rules. The first release's amendment (D-3) corrects a key only ([domain model](domain-model.md) §3.4) |
| Rich text, images or formulas in questions | Plain text first (QB-10) |
| Per-teacher private banks and exams | Organization-wide visibility first (decision A-8) |
| Live camera viewfinder | Native capture first (decision A-6) |
| US Letter templates | A4 first (decision O-1) |
| Per-sheet serial numbers | Form token only first (decision D-4) |
| LTI or other external integrations, SSO, MFA | Unchanged from Phase 1 out-of-scope |

## 4. Phase mapping

| Earlier term | Meaning now |
|---|---|
| Phase 1 (backend foundation) | Complete; unchanged |
| FE-1A, FE-1B | Complete; unchanged |
| FE-2 (sign-in, sign-out and password UI) | Absorbed into **R1** ("essential account UI") |
| Phase 2 (RLS gate, then domain models) | **R1** (RLS gate), then **R2–R6** (domain) |
| "Before sensitive student, examination or response records" (ADR-0003) | Before **R2** (question banks and answer keys are treated as sensitive exam material) |

## 5. How earlier documents are handled

| Document | Treatment |
|---|---|
| ADR-0001 to ADR-0020 | **Unchanged.** Historical decisions remain valid for the foundation; where an ADR mentions the old product or "Phase 2", the [ADR index](../adr/README.md) notes the mapping |
| [Phase 1 plan](../phase-1-plan.md) | A notice at the top marks its product description and forward-looking parts as superseded by ADR-0021; the content is preserved |
| [Phase 1 final report](../phase-1-final-report.md) | Unchanged (historical record) |
| README | Product description and status updated; links to the redesign documents |
| SECURITY.md | Product name updated; the RLS prerequisite unchanged; a pointer to the redesign security document |

## 6. Data migration

No production data exists, and nothing has been deployed. There is no data migration. Later
phases add tables through normal migrations. The only data migrations planned are permission and
role seeding for existing organizations (R2).
