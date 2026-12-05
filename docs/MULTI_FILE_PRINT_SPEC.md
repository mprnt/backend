# Multi-file print: specification

Status: agreed flow, not yet built.

## 1. Summary

A customer can print up to 10 files in one session. The files may be any mix of PDF, JPG and PNG. The customer arranges them, previews the single merged PDF, chooses one set of print settings, and pays one total. The merged PDF is sent to the printer as one print job.

Keeping one job, one payment and one refund path means most of the existing print pipeline does not change.

## 2. Customer flow

### Step 1: Upload
- The customer adds 1 to 10 files to the session.
- Accepted types: PDF, JPG, PNG. Type is checked from file content, not the file name.
- Each file is checked as it arrives. A file that fails is rejected, and the others stay in the list.
- Files can be added or removed at this step.

### Step 2: Arrange
- Files are listed in print order.
- The customer can move a file up or down, or remove it.
- Continue goes to the preview.

### Step 3: Preview
- The server builds one PDF from the current order. Original page sizes are kept.
- Every page is shown as a thumbnail, labelled with the file it came from and its page number in the merged PDF.
- "Change order" returns to Arrange. Each change rebuilds the preview.
- Continue confirms the order.

### Step 4: Settings (once for the whole PDF)
- Colour mode, paper size, sides, copies and page range.
- Page range is one range across the whole merged PDF, using merged page numbers. File boundaries are marked on the page list.
- Paper check, see section 4.

### Step 5: Review and pay
- One total for the whole PDF, using the existing pricing.
- Back goes to settings. Settings can be revisited to change the order, see section 5.
- Pay creates one print job for the final merged PDF and starts the existing payment flow.
- Once payment starts, settings and order are locked.

### Step 6: Printing
- Unchanged. One job, one payment, one refund path.

## 3. Rules

### Limits (per session)
| Limit | Value |
|---|---|
| Files | 10 |
| Total pages in the merged PDF | 100 |
| Size per file | 25 MB |
| Total size of all files | 50 MB |

### Accepted files
- PDF: not password-protected, not corrupt, has at least one page.
- JPG and PNG: readable image, not corrupt.

### Page size
- Each page is kept at its original size.
- A page smaller than the paper is allowed. It prints at its real size with margins.
- A page larger than the chosen paper blocks the step until fixed. The message names the file and page, and says how to fix it: choose a larger paper, or remove or replace that file.

## 4. Errors shown to the customer

Every error names the file and says how to fix it on the customer's side. The customer re-uploads only the file that failed. Files that passed stay in the list.

| Situation | Message |
|---|---|
| PDF is password-protected | "{file} is password-protected. Remove the password in your PDF app and upload it again." |
| File cannot be read as its type | "{file} could not be read. Re-save it as a {type} file and upload it again." |
| PDF has no pages | "{file} has no pages. Check the file and upload it again." |
| File too large | "{file} is {size}. The limit is 25 MB per file." |
| Too many files | "You can print up to 10 files at a time. Remove a file to add another." |
| Merged PDF over the page limit | "Your files have {n} pages. The limit is 100 pages per print." |
| Total size over the limit | "Your files total {size}. The limit is 50 MB per print." |
| Page larger than the paper | "Page {p} of {file} is larger than {paper}. Choose a larger paper, or remove or replace that file." |

## 5. Going back after settings

- Changing the order after settings keeps the settings.
- The page range is checked again against the new merged PDF. If it no longer fits, it resets to all pages and the customer sees a notice.
- The paper-size check runs again.

## 6. Backend changes

### Data
- Documents: one session can have several source files. Each has its position in the order and the file type.
- A merged document: the single PDF the job prints. Stores page count and its storage key.
- Print job: unchanged. It points at the merged document.

### Merge
- Build the merged PDF from the current order.
- PDF pages are copied as they are. JPG and PNG are placed as one page each, at their original size.
- Each rebuild replaces the merged document for the session.
- The merge runs on the server, using `pdf-lib` (approved and installed, `^1.17.1`).

### Endpoints (to design with the QR frontend)
- Upload: accepts several files in one request, or one file at a time. Returns per-file results, so a failed file is reported by name.
- Order: set the order of source files.
- Preview: returns the merged document's pages and thumbnails for the current order.
- Settings and job creation: unchanged, except that the job uses the merged document.

### Pricing and payment
- Pricing uses the merged PDF's page count. Unchanged otherwise.
- Payment and refunds are unchanged.

## 7. Frontend changes (QR kiosk)

- Upload screen: multi-select picker, per-file error list, remove.
- Arrange screen: ordered list with move up, move down and remove.
- Preview screen: page thumbnails labelled by file.
- Settings screen: one settings set, page range using merged numbers, paper-size warnings.
- Review screen: one total, Back to settings.

## 8. Out of scope

- Per-file settings.
- Scaling pages to fit the paper.
- Word, Excel and PowerPoint files.
- Admin dashboard changes beyond the existing job view.

## 9. Acceptance checks

1. Upload 10 files as a mix of PDF, JPG and PNG. All are accepted.
2. Upload an 11th file. It is refused with the file limit message.
3. Upload a password-protected PDF. It is refused, naming the file. The other files stay.
4. Arrange, preview, reorder, preview again. The merged PDF follows the order each time.
5. Choose a page range. It uses merged page numbers.
6. Choose a paper smaller than a page. The order is blocked and the message names the page and file.
7. Go back from review, change the order. Settings stay, and the page range is checked again.
8. Pay once. One job is created with the merged PDF. One payment is made. Refund works on the job.
9. A merged PDF over 100 pages is refused, with the page-limit message.

## 10. Open items

None. The limits in section 3 are confirmed, and the merge library `pdf-lib` is approved.
