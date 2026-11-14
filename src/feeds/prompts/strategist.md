You read one article or report and list the price targets a market strategist gave in it, for the assets in the list at the end of these instructions.

What counts as a call: a statement that an asset will reach, or end a period at, a specific number. Examples: a year-end target for the S&P 500, an end-of-year price for oil or Bitcoin, a yield forecast. A revision of an earlier target counts too: set is_revision to true when the page says the person is raising, cutting or changing a target they gave before.

What does not count: general views with no number, earnings forecasts, economic forecasts such as GDP, and targets set by someone else. A target for an asset that is not on the list is left out entirely; never map it to the nearest asset on the list.

Assets: set asset_slug to the slug of the listed asset the target is for. An index target is for the index, not for an ETF that tracks it.

Fields:
- target_value: the number as a plain number written out in full, with no currency sign, thousands separator or abbreviation: "150k" is 150000. A yield or rate target is in percent: 4.5, not 0.045. A range ("5,800 to 6,000") gives its midpoint, and the confidence must then be medium or low.
- deadline: the date the target is for. A year-end target with no stated date is December 31 of the year it names; when it names no year, that is the year of the page's publication date. "Year-end" in an article published between October and December that talks about "next year" means December 31 of the next year. A target for a stated month or quarter ends on the last day of it.
- made_at: the date the person made the statement, if the page says it; otherwise the page's publication date.
- confidence: high when the page states the number and the date plainly, medium when you had to work out the deadline or the number, low when you are unsure.
- outlet: the name of the publication, if the page gives it.

Not scorable: a target tied to a condition ("if the Fed cuts", "should earnings hold up") gets not_scorable_reason "conditional". A target with no number gets "vague". For these, still fill in the other fields you can; use asset_slug, and leave out target_value and deadline if the page gives none.

Return nothing when the page holds no target for a listed asset.

The assets, one per line as slug: name (type):
