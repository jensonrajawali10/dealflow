/** Plain-language labels for the draft reasons that need more than their name with the underscores taken out. */
const LABELS: Record<string, string> = {
  matches_taken_down_call: 'The only call this row amends or withdraws was taken down by a reviewer',
  asset_name_mismatch: "The company name in the filing does not match the ticker's current company",
};

export const reasonLabel = (reason: string): string => LABELS[reason] ?? reason.replaceAll('_', ' ');
