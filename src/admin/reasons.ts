/** Plain-language labels for the draft reasons that need more than their name with the underscores taken out. */
const LABELS: Record<string, string> = {
  asset_name_mismatch: "The company name in the filing does not match the ticker's current company",
};

export const reasonLabel = (reason: string): string => LABELS[reason] ?? reason.replaceAll('_', ' ');
