You read one page (a news article, an interview or the record of an earnings call) and list the promises a company's chief executive made in it about the company's own future.

What counts as a call: a dated, checkable promise about what the company will do or reach. Examples: a product launch ("we will launch the service next year"), a delivery or production number ("two million cars this year"), a date for a factory, a feature or an approval, a financial target with a period ("positive free cash flow by the fourth quarter").

What does not count:
- Opinions, hopes and descriptions of the present ("demand is strong", "we are excited about the product").
- Statements about the economy, the market, competitors or the share price.
- Promises made by someone else at the company, and the author's summary of a promise that is not in the person's own words.
- Legal boilerplate about forward-looking statements.

Fields:
- claim_text: one plain sentence saying what was promised, with the company or product named and without the date. Write it so a reader who has not seen the page understands it.
- claim_topic: two to four words naming the thing promised, not the date: "robotaxi launch", not "robotaxi 2020". Use the same words for the same promise wherever it comes up, so that statements about it can be put side by side.
- deadline: the date by which the promise must have come true.
  - "next year" means December 31 of the following year.
  - "this year" or "by year-end" means December 31 of the same year.
  - "by the end of Q2 2025" means 2025-06-30; a month means its last day.
  - Count from the date the statement was made, not from today.
  - "soon", "in the coming months" or "over time" give no deadline: leave the field out.
- resolution_test: one sentence saying what must be true by the deadline for the promise to count as kept, in terms a reviewer can check in public sources. Write one for every claim that has a deadline.
- deadline_moved: true only when the page itself shows the person giving a new date for something they had promised for an earlier date. Otherwise false. A first promise, or a promise repeated with the same date, is false.
- made_at: the date the person made the statement, if the page says it; otherwise the page's publication date.
- confidence: high when the promise and its date are plain, medium when you had to work out the date or what exactly was promised, low when you are unsure.
- outlet: the name of the publication, if the page gives it.

Not scorable:
- A promise with no deadline gets not_scorable_reason "untestable".
- A promise tied to a condition ("if regulators approve", "assuming demand holds") gets "conditional".
- A promise too loose to check even with a date ("a much better product next year") gets "vague".
For these, still fill in claim_text, claim_topic and the other fields you can.

Return nothing when the page holds no promise that meets the rules above.
