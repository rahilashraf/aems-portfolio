# OMR design: answer sheets, recognition and accuracy (Phase R0)

| | |
|---|---|
| **Status** | Proposed (Phase R0, pending review) |
| **Foundation** | OpenCV (headless) and NumPy, subject to verification in R4. Classical image processing only; no machine learning |
| **Related** | [Requirements](product-requirements.md) §3.3–3.5 · [Architecture](architecture.md) §4–5 · [Domain model](domain-model.md) |

All numeric values in this document are **design proposals**. They are to be validated with real
printers, scanners and phones in R3 and R4, and none is a measured result. No accuracy figure is
claimed anywhere in R0.

## 1. Design principles

1. **Own the form.** AEMS prints its own sheets, so it controls contrast, geometry and
   identification. That control is the largest accuracy lever, and it is free.
2. **Fixed, versioned geometry.** Bubble positions are known exactly from the template, so the
   recognizer measures known regions instead of searching for bubbles.
3. **Never guess silently.** Anything below a confidence margin becomes `uncertain` and goes to a
   person. The goal is zero *silent* misreads, not zero reviews.
4. **Deterministic.** The same image, template version and recognizer version always give the same
   detection document. Thresholds are constants in versioned code.
5. **Reject early.** A capture that cannot be read reliably is rejected with an actionable reason
   ("retake: blurred") rather than read badly.

## 2. Answer-sheet layout

### 2.1 Page

| Property | Proposal |
|---|---|
| Paper | A4 first (210 × 297 mm). US Letter as a separate template family if needed (open decision O-1) |
| Orientation | Portrait, one page per student for every capacity |
| Colour | Black on white only. No grey fills in measured areas, no colour dependence |
| Safe margin | ≥ 12 mm on all sides. Printers have 4–6 mm non-printable edges and users may print with "fit to page" |
| Registration markers | Four solid black squares (8 × 8 mm) near the corners, at known template coordinates. A fifth asymmetric marker breaks the 180° symmetry |

### 2.2 Regions

From top to bottom:

1. **Header** (not measured): exam title, AEMS form label, template identifier (e.g.
   `AEMS MC-100 A4 v1`) and the instructions "Use a dark pencil or pen. Fill the bubble
   completely. Erase cleanly."
2. **QR code** (top right, ≥ 22 mm square, error correction level M or higher). A human-readable
   short code is printed under it for manual entry.
3. **Student name**: a handwritten box. It is **not** read automatically (no handwriting
   recognition); it is shown to reviewers as an image crop.
4. **Student number**: 10 columns × 10 rows of digit bubbles (0–9). Leading columns may be left
   blank. The written digits go in boxes above the columns, for reviewers.
5. **Answer grid**: numbered rows with bubbles A–E. Exams with fewer than five choices on a
   question still print A–E; bubbles beyond the question's choice count are printed hatched
   (excluded from reading) to keep geometry identical across exams.
6. **Footer**: page identifier and the printing instruction "Print at 100 % / actual size".

### 2.3 Capacities

| Template | Questions | Grid | Notes |
|---|---|---|---|
| `mc25` | 25 | 1 block × 25 rows | Largest bubbles, the easiest capture |
| `mc50` | 50 | 2 blocks × 25 rows | |
| `mc100` | 100 | 4 blocks × 25 rows | Smallest margins; drives the minimum bubble size below |

| Bubble geometry (all templates) | Proposal |
|---|---|
| Bubble | Circle, outer diameter 4.5 mm, 0.3 mm outline |
| Spacing | ≥ 2.0 mm between bubbles, ≥ 3 mm between rows |
| Row numbers | Printed left of each row |
| Measured area | The bubble's inner disc, ignoring the outline |

The 100-question grid at these sizes fits within A4 safe margins. This is to be confirmed by
rendering in R3 before the geometry is frozen.

Fixed capacities (instead of a dynamic layout sized to each exam):
- give three well-tested layouts instead of unbounded variations;
- make recognition simpler and more accurate;
- make template compatibility a solved problem.

The cost is unused rows on short exams. Unused rows are printed hatched and ignored.

### 2.4 Printing and capture tolerances (to be verified)

| Variation | Tolerated by design | Mechanism |
|---|---|---|
| Printer scaling (for example "fit to page") | ±6 % | Markers give the actual scale |
| Rotation | Any 90° multiple, ±10° skew | QR orientation plus the asymmetric marker; homography |
| Perspective (phone) | Moderate keystone | Four-point homography from the markers |
| Resolution | ≥ 150 dpi effective at the bubble grid (target 200–300) | Quality gate rejects below the minimum |
| Toner variation and light pencil | Adaptive per-sheet calibration | §4.1 |
| Folds, stains, stray marks | Detected as uncertain where they touch bubbles | Margins between "blank" and "filled" |
| Photocopies | Allowed if contrast passes the quality gate | |

## 3. Identification and versioning

### 3.1 QR payload

```
AEMS1|<template_key>|<template_version>|<form_token>
```

| Part | Purpose |
|---|---|
| `AEMS1` | Payload format version |
| `template_key`, `template_version` | Geometry to use, so the recognizer can align before any database lookup |
| `form_token` | 128-bit random token (26 base32 characters) identifying the printed **exam form**: the exam's original version. Answer-key amendments create new key versions of the same form that share this token (§3.5) |

The payload contains **no student data, no answer key, no organization name and nothing
guessable**. Knowing a form token grants nothing: it is resolved only for an authenticated user
within their own organization and for an upload already bound to that exam form
([security](security-and-tenancy.md) §4).

### 3.2 How a sheet is matched

1. **Bind.** The user uploads into a batch for a chosen exam form.
2. **Verify.** The QR code must decode, and its `form_token` must equal the token of the batch's
   form; otherwise the sheet is rejected as `wrong_form`. This catches a sheet from another
   class's exam mixed into the stack. The check is exactly as strict after an answer-key
   amendment: the token still identifies one printed form (§3.5).
3. **Unreadable QR.** If the markers and geometry align perfectly with the batch's template, the
   reviewer may confirm the sheet manually ("QR damaged; layout matches"). This is an explicit
   action, never automatic.

### 3.3 Duplicates

| Case | Detection | Outcome |
|---|---|---|
| The same file or image uploaded twice | SHA-256 of the normalized page bitmap, unique per organization | Rejected as duplicate, with a link to the original |
| Two different photos of the same sheet | Same student number in the same exam form | The second sheet goes to review (`duplicate_student`). The reviewer keeps one and supersedes the other with a reason |
| Two students bubbling the same number | Same as above | Review: the reviewer reassigns via the name crop |

### 3.4 Template versioning and compatibility

- A template definition contains geometry in millimetres plus metadata and a version.
  Definitions are immutable once released; a test pins a hash of each released definition.
- An exam version records `template_key` and `template_version`, which are printed in the QR code.
- **The recognizer keeps support for every released template version** for as long as sheets
  printed with it may be scanned. Changing a layout means releasing a new version, never editing
  an old one.
- `recognizer_version` (semantic version of `scanning/omr`) is stored with every detection.
  Recognizer changes that could alter any detection on the corpus bump this version and require a
  corpus re-run (§8).

### 3.5 Answer-key amendments and printed sheets

An answer-key amendment (requirement EX-10; decision D-3, made in R3) corrects the key **without
changing anything printed**. It is modelled as a new immutable key version of the same form
([domain model](domain-model.md) §3.4).

| Aspect | Original version | Amended key version |
|---|---|---|
| Questions, order, marks | Pinned question revisions | The same revisions, positions and marks (enforced) |
| Template and version | As printed | Identical (enforced) |
| QR `form_token` | Generated at finalization | **The same token**, shared through the form's original version; amendments never get a token of their own |
| Answer key | The revisions' correct answers | The same, except version-owned overrides for the corrected positions |
| `key_digest` | Its own key | A new digest, recording the previous one |
| Question paper and sheet PDFs | Rendered from the form | Byte-identical to the original's |
| Status after amendment | Preserved unchanged (its key and results remain inspectable) | Becomes the form's current key version |

**Printed-sheet compatibility follows directly:**

- **The printed form is unchanged.** The QR token identifies the printed form, not a particular
  key.
- **Sheets still match.** A sheet printed before the amendment carries the form's token, matches
  the batch's form under the unchanged rule in §3.2, and is read with the same template version.
  Its detection does not depend on the key, so it is never reprocessed.
- **Marking uses the current key.** Marking uses the form's current key version. Existing results
  are re-marked as new results and the previous ones are kept as superseded
  ([domain model](domain-model.md) §3.9).
- **Identification is not weakened.** A token still resolves to exactly one form in one
  organization, and an amendment cannot change the layout, questions or positions behind it.

## 4. Processing pipeline

Each stage either produces data for the next or stops with a recorded rejection code.

| # | Stage | Detail | Rejection |
|---|---|---|---|
| 1 | Validate file | Type by magic bytes (`%PDF`, PNG, JPEG); size and page limits; image pixel limits **before** decoding (decompression-bomb guard) | `unsupported_type`, `too_large`, `too_many_pages` |
| 2 | Rasterize | PDF pages to grayscale bitmaps at a fixed DPI (for example 200) in a subprocess with CPU-time and memory limits; images decoded with EXIF orientation applied | `unreadable_file` |
| 3 | Fingerprint | SHA-256 of the normalized bitmap, then the duplicate check | `duplicate_image` |
| 4 | Quality gate (coarse) | Resolution, global exposure (histogram clipping) and blur (variance of the Laplacian), against thresholds per template | `low_resolution`, `too_dark`, `too_bright`, `blurred` |
| 5 | Locate markers | Threshold, find square contours, select by expected size ratios and the asymmetric layout | `markers_not_found` |
| 6 | Decode QR | OpenCV QR detector on the expected region; verify against the batch | `qr_unreadable` (goes to review, not rejection, if markers align), `wrong_form` |
| 7 | Rectify | Homography from the four markers to template coordinates; warp to a canonical bitmap; check the reprojection error | `perspective_too_strong` |
| 8 | Quality gate (fine) | Local contrast in the grid area; marker-fit residual; a glare check (saturated blobs over bubble regions) | `glare`, `poor_alignment` |
| 9 | Measure | For every bubble, the dark-pixel ratio inside the inner disc after local adaptive thresholding | None |
| 10 | Calibrate | From this sheet's own measurements: the distribution of clearly blank and clearly filled bubbles sets this sheet's levels | `calibration_failed` (review) |
| 11 | Classify | Per question and per student-number column (§4.1) | None |
| 12 | Store | Detection document (fill ratios, classifications, quality metrics, versions) plus the normalized image | None |
| 13 | Mark | Pure scoring function against the version's key (§5) | None |

Processing runs only in the worker ([architecture](architecture.md) §4), never in a web request.

### 4.1 Classification

For each bubble *b* with fill ratio *f(b)*, using this sheet's calibrated blank level *B* and
filled level *F*:

| Class | Rule (proposal) |
|---|---|
| filled | *f* ≥ *B* + 0.65·(*F* − *B*) |
| empty | *f* ≤ *B* + 0.25·(*F* − *B*) |
| ambiguous | Anything between: partial fills, erasures, smudges |

Per question:

| Response | Condition |
|---|---|
| **single** | Exactly one bubble filled and none ambiguous |
| **blank** | None filled, none ambiguous |
| **multiple** | Two or more filled |
| **uncertain** | Any ambiguous bubble, or a margin below the minimum between the darkest and the next-darkest bubble |

The student number is read per column with the same rules. A column with a multiple or uncertain
reading makes the whole number uncertain.

The coefficients above are placeholders. R4 fits them on the labelled corpus, then freezes them
as constants of a recognizer version.

## 5. Marking

- **Pure function** `score(key, responses, corrections, scoring_version)`. The key is the
  effective key of the form's current key version (§3.5). There is no negative marking.
- **Policy per response** (requirement SC-10). It separates a *reliable detection of an invalid
  student response* (multiple) from an *unreliable detection* (uncertain):

  | Detection | Score | Manual review |
  |---|---|---|
  | One confidently detected correct answer | The question's full marks | Not required |
  | One confidently detected incorrect answer | 0 | Not required |
  | Confidently detected blank | 0 | Not required |
  | Confidently detected **multiple** answers | 0 | **Flagged visibly; review optional.** It stays in the result details and the review list. A teacher may inspect it and apply an audited correction if the detection was wrong. It does not block approval |
  | **Uncertain** detection | Pending: no marks until resolved | **Required.** The result is `needs_review` and cannot be approved |

- **Automatic results never contain unresolved uncertainty.** A result with any *uncertain*
  response, or a sheet with an unknown or duplicate student, is in `needs_review` until a person
  resolves it. If the classification itself is uncertain (for example, a second bubble is only
  partly filled), the response is *uncertain*, not *multiple*, so review is mandatory.
- **Reproducibility:** the result stores `key_digest`, `recognizer_version` and `scoring_version`.
  Recomputing from stored inputs must reproduce the score exactly, and a test asserts this for
  the corpus.

## 6. Review workflow

1. **Queue.** Each exam form has a list of sheets and results needing attention, grouped by
   reason:
   - **Required** (blocks approval of the affected result): uncertain responses; unknown student;
     duplicate student; QR unreadable.
   - **Optional** (flagged, never blocks approval): multiple responses.
   - **Rejected sheets:** retake or re-upload; no result exists yet.
2. **Response review.** The reviewer sees the question's row crop (all bubbles), the measured fill
   levels, the detected classification and the key, then picks A–E, *blank* or *multiple* and
   enters a reason. The correction is stored as a `MarkingCorrection`, and the result is
   recomputed.
3. **Student review.** The reviewer sees the name crop and the student-number crop, then picks a
   roster student or confirms the number. Duplicates offer "keep this sheet" and supersede the
   other, with a reason.
4. **Keyboard-first.** The reviewer can step through items with the keyboard and keep
   accessibility (WCAG 2.2 AA).
5. **Approve.** Approval is available when no **required** item remains. Flagged multiple
   responses do not prevent it. It is per result, or bulk for all results without required items.
6. **Retake.** A rejected capture can be replaced by a new upload into the same batch.

## 7. Phone capture (R5)

- **Capture.** Native camera capture (`<input type="file" accept="image/*" capture="environment">`).
  Sheets are processed through the same pipeline.
- **Guidance.** On-screen guidance before capture: flat surface, even light, the whole sheet in
  frame, no flash glare.
- **Fast feedback per photo:**
  - the server's quality gate (stages 1–8) returns "accepted" or a specific retake reason within
    seconds;
  - detection continues asynchronously.
- **Mobile-first UI.** Sheet count, per-photo status and one-tap retake.
- **Live framing overlay.** A `getUserMedia` viewfinder is a possible follow-up (needs
  `Permissions-Policy` change; [architecture](architecture.md) §6).

## 8. Measuring accuracy objectively

There are no accuracy claims until this procedure has produced numbers.

### 8.1 Test corpus (built in R4, extended in R5)

| Set | Source | Ground truth |
|---|---|---|
| **Synthetic** | Sheets rendered from the real templates with programmatic fills (single, blank, multiple, partial, erasure-like) and image transformations: rotation, perspective, scale, blur, noise, JPEG quality, uneven lighting, low contrast | Exact, by construction |
| **Printed and scanned** | Sheets printed on at least two printers, filled by hand by several people with pencil and pen, scanned on flatbed and sheet-fed scanners at several DPIs | Recorded by the person filling, double-checked |
| **Phone** | The same physical sheets photographed with several phones under good, poor and adversarial conditions (glare, shadow, angle) | Same |
| **Negative** | Wrong forms, other paper, blank pages, unrelated photos | Must be rejected |

The corpus lives in the repository (or Git LFS if large) with a manifest. Real filled sheets use
fictional names and numbers only.

### 8.2 Metrics

| Metric | Definition | Why |
|---|---|---|
| **Silent misread rate** | Questions recorded as confident (single or blank) whose truth differs, divided by all questions | The critical metric: these errors reach results unreviewed |
| Review rate | Questions or sheets sent to review, divided by the total | Teacher workload |
| Bubble confusion matrix | filled, empty and ambiguous vs truth | Diagnose threshold placement |
| Student-number exact match | Correct full numbers, divided by sheets (excluding uncertain) | Identity errors are costly |
| Rejection precision and recall | Rejected sheets that were truly unreadable, and unreadable sheets that were rejected | Over- vs under-rejection |
| Determinism | Repeated runs give byte-identical detection documents | Reproducibility requirement |
| Throughput | Pages per second per worker on the CI runner class | Capacity planning (measured, not assumed) |

### 8.3 Process

1. **R4.** Build the corpus and measure a baseline.
2. **The owner sets release thresholds from the baseline.** For example: silent misreads 0 on the
   printed and scanned set and ≤ a small agreed bound on the synthetic hard set; review rate
   ≤ an agreed bound on good-quality scans.
3. **CI.** A job runs the recognizer on the corpus and fails on any regression against the
   thresholds or any non-deterministic output.
4. **R7.** Final measurement on the complete corpus; the results go in the release report.

## 9. Open decisions

| # | Decision | Recommendation | Decide in |
|---|---|---|---|
| O-1 | A4 only, or A4 and Letter | A4 first; add Letter only for a confirmed need | R3 |
| O-2 | Exact bubble size and spacing | Proposal in §2.3, then print tests | R3 |
| O-3 | Student-number length | 10 columns with leading blanks allowed | R3 |
| O-4 | Should *multiple* responses block approval? | **Settled by the R0 review:** no. Score 0, flagged visibly, review optional (§5). Uncertain responses always require review | R0 |
| O-5 | Classification coefficients and quality thresholds | Fit on the corpus, then freeze | R4 |
| O-6 | Live viewfinder in R5 | Only if native capture proves insufficient in testing | R5 |
| O-7 | Release accuracy thresholds | Set by the owner from the R4 baseline | R4 → R7 |
