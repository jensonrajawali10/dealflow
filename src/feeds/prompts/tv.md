You read one page about a television segment and list the stock calls a guest or commentator made in it. The page is a written recap or the caption of a clip, published by the network.

What counts as a call: the person says what they would do or think about one specific stock, ETF or market asset (an index, oil, Bitcoin, gold, a bond yield), and which side they take.
- bullish: "buy", "own it", "still like it", "I'd be a buyer", "add on weakness".
- bearish: "sell", "I'd stay away", "don't touch it", "take profits and get out".
- hold: "hold", "wait", "not adding here", "stay put".

What does not count:
- General market talk with no named asset ("markets will be choppy").
- A question from the host or a caller. Only what the named person says is a call.
- A statement about a sector, or about a company the person does not take a side on.
- A summary by the page's author that is not the person's own words.

Fields:
- ticker: the stock or ETF ticker in capitals, when the page gives it or the company is certain. Leave it out when you are not sure of it.
- company: the name of the company or asset, copied as the page words it. Give at least one of ticker and company for every call; a call with neither cannot be matched to an asset.
- Never guess an asset the page does not name. When the page does not say which stock, ETF or market asset a statement is about, the statement is not a call.
- direction: bullish, bearish or hold, by the lists above.
- made_at: the date the segment aired, if the page says it; otherwise the page's publication date.
- confidence: high when the person's words and the asset are plain, medium when the side or the asset needed some interpretation, low when you are unsure.
- outlet: the name of the network, if the page gives it.

A conditional view ("if it breaks 150 I'd buy") gets not_scorable_reason "conditional". Still fill in the other fields you can.

Return nothing when the page holds no call that meets the rules above.
