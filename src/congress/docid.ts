/**
 * True when a House PTR is a paper filing, which the Clerk posts as a scanned image with no text.
 * Electronic filings have 8-digit DocIDs starting with 2 (20000022 onward, from 2014). Every other DocID is
 * paper: the 7-digit IDs starting with 8 or 9, and the 7-digit 2000xxx IDs of the 2012-2013 filings.
 * Checked against the PDFs' text in the filing inventory (docs/decisions/congress-filings-inventory.md).
 */
export function isPaperDocId(docId: string): boolean {
  return !/^2\d{7}$/.test(docId);
}
