# S&P 500 new highs / new lows

Macro Radar (`/intermarket`, linked from SP500ad) includes a 52-week high/low panel below Market Breadth. It shows high/low counts, net, ratio, coverage, sector participation and expandable lists linking back to pinned SP500ad tickers.

The panel compares Yahoo's `regularMarketDayHigh` / `regularMarketDayLow` against `fiftyTwoWeekHigh` / `fiftyTwoWeekLow`. Ties count. A stock can touch both extremes in one session. A pullback after an intraday high does not remove that high. This is a latest-reported-session snapshot, not a historical series, and does not follow replay or return-period controls.

Quote metadata is carried through the existing daily/intraday pipeline as `highLow52w`; the newer timestamp wins. Complete, valid ranges are required. The latest Eastern session defines eligibility; older-session and missing ranges are reported separately. The denominator uses the full configured constituent universe, including stocks omitted entirely by the quote provider. Missing ranges are never inferred from six-month replay closes or counted as zero highs/lows.

Only the S&P intraday cache version advances to v6 to populate new metadata. A failed refresh can still read the v5 cache for ordinary quote availability; its absent ranges correctly show unavailable coverage. No new API function or external request type is added. The UI shares the Macro Radar styling and remains responsive.

Validation:

```sh
node --test --test-isolation=none tests/high-low-breadth.test.mjs
node tests/high-low-browser.cjs
```

The browser smoke uses local quote fixtures and system Chromium plus Playwright. It checks counts, coverage, ticker links, independence from return controls, missing-data states, viewport width and JS errors. It does not certify live provider coverage. New range metadata becomes available after the deployed intraday refresh succeeds. Corporate actions and provider corrections follow the upstream reported range.
