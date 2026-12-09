# Qurio shortlist quality audit

Date: 8 Dec 2026. Run audited: "Qurio pre-seed: full pitch, Dec 2026" (64 shortlisted, 123 graded).

**Verdict: the shortlist is usable now for a first wave, but the scraper should be fixed before the 854.** Of the 64, 14 are rated strong, 35 OK and 15 weak (don't pitch). LLM spend for this audit was about 5 cents (1 cent measured, the rest an estimate for one test grading of 49 firms). Nothing was written to the database, no pipeline code was changed, nothing was committed.

## 1. Portfolio data (scraper)

15 shortlisted firms were compared against their live portfolio pages (977 live companies). A 16th, Heavybit, could not be compared (its page lists descriptions without names).

- **Recall:** we hold 79% of the companies the firms list. Ten firms are at 86–100%. The bad ones: Active Capital 0% (1 of 66), Boldstart 25% (7 of 28), Race Capital 52%, Pebblebed 75%, Abstract 79%, SignalFire 81%.
- **Stored but not on their page:** 14% (125 of 908). The ones checked are real companies from the original import or since removed from the page (exits), not wrong firms' companies.
- **Junk descriptions:** by pattern checks across all 15,303 stored descriptions:
  - 31 are gambling or hijacked-domain text (Abstraction's getoctane.io).
  - 53 are placeholder pages.
  - 185 name a different company. Some are rebrands (fixie.ai → Ultravox), some are wrong (lynq.ai described as "Ciao").
  - 884 are too short to be evidence, such as "AI" or "Media". Sterling Road has 96 of 108 like that.
- **Missing descriptions:** SignalFire has 65 of 101 companies with no description, Abstract 159 of 220.
- **Names:** 55,697 of 69,764 stored company names are bare domains (e.g. "letsdeel.com" instead of "Deel"), which makes name matching harder.

Per-firm sample:

| Shortlist rank | Firm | Live companies | Stored | Recall | Stored, not on page | Described |
|---|---|---|---|---|---|---|
| 1 | Gradient Ventures | 138 | 156 | 98% | 19 | 147 |
| 2 | Abstraction Capital | 36 | 32 | 86% | 1 | 32 |
| 3 | base case capital | 30 (scrape-time list; live page unreadable) | 30 | 100% | 0 | 30 |
| 6 | Active Capital | 66 (scrape-time list) | 1 | 0% | 1 | 0 |
| 9 | Worklife | 34 | 37 | 100% | 4 | 28 |
| 21 | Outset Capital | 16 | 19 | 100% | 3 | 14 |
| 24 | Pebblebed | 32 | 31 | 75% | 7 | 30 |
| 28 | Kearny Jackson | 9 | 19 | 100% | 5 | 18 |
| 31 | Neo | 78 (scrape-time list; page is JavaScript) | 79 | 99% | 2 | 79 |
| 37 | SignalFire | 100 | 101 | 81% | 20 | 36 |
| 40 | Race Capital | 46 (tabs, read in a browser) | 35 | 52% | 11 | 24 |
| 49 | Boldstart Ventures | 28 | 7 | 25% | 0 | 7 |
| 55 | Watertower Ventures | 8 | 27 | 100% | 18 | 19 |
| 61 | Abstract Ventures | 257 | 220 | 79% | 18 | 61 |
| 63 | Sterling Road | 99 | 114 | 98% | 16 | 108 |

### Merge bug

Of 526 firms where the scraper found portfolio companies, 70 lost at least half of them when saving and 27 lost 90% or more. In total 3,433 of 18,299 found companies (19%) were never stored.

Cause: when a firm already has at least one portfolio company from the import, new names are only added if the extraction carries an evidence quote, and the extractor returns none for plain lists (`web/src/lib/firestore/step-writer.ts`, merge call around lines 306–334; logic in `portfolio-merge.ts`).

- On the shortlist: Defy 85→10, Operator Partners 78→5, Active Capital 66→1, Array 79→17, Boldstart 28→7, Redbud 43→36.
- Elsewhere: Precursor 120→14, Serena 114→7, Initialized 105→5, XFactor 98→4, K50 97→27, Bee Partners 95→4, Verissimo 87→2, Vast 65→5, CRV 60→15, Hack VC 55→5, Y Combinator 54→5, One Way 52→2.

### Which failures matter most (of 756 scraped firms)

| Rank | Failure | Firms | Note |
|---|---|---|---|
| 1 | No portfolio link found | 285 (38%) | 28 of the 64 shortlisted never had a portfolio page read |
| 2 | Merge drops | 70 (9%) | Cheapest to fix; hits well-known firms |
| 3 | Homepage scrape error | 92 (12%) | |
| 4 | Pages built by JavaScript or tabs | 3 of 16 sampled | Neo, Race, base case; the fallback reader is broken (returns 401) |
| 5 | Names only, no descriptions | 39 (5%) | Plus partial cases like SignalFire |

138 scraped firms have no stored portfolio at all; 4 of them are on the shortlist.

## 2. Grades (grader)

- **Evidence closeness:** about 14 of 64 cite a company really close to Qurio (Miro, Anytype, Notion, Qatalog, Antispace, Hoop, Gamma). About 25 cite coding-agent or devtools companies, which is adjacent. About 15 cite only generic "AI". 10 cite nothing.
- **Fact errors:**
  - base case: "pre-seed fits", stored stage is seed/series A.
  - Zero Prime: "$100–500k check range", none stored.
  - Recursive: "check fits", none stored.
  - focal: max cheque stored as $750M.
  - Mango: min cheque stored as $1.
  - FullCircle: capped for a $500K minimum, but its thesis says up to $250K.
  - Homebrew: "no similar portfolio", though Warp is stored.
  - Todd and Rahul: the cited Manifold is an NFT company, not Qurio's comparable.
- **False positives: 15 of 64 (23%).**
  - Cheque or stage too big (7): Unusual, SignalFire, Surface, Origin, Mango, Operator Collective, Defy.
  - No real thesis fit (4): Beta Boom, Authentic, Redbud, Amino.
  - Empty or dead record (3): SHL Capital (domain for sale), Jacob Peters, Rei Tran.
  - Wrong model (1): AI2 Incubator co-founds companies from scratch.
- **Noise:** two app runs minutes apart shortlisted 69 and 61 firms.

## 3. Missed firms

All stored portfolios (scraped or not) were searched for Notion, Miro, Anytype, Tana, Mem, Reflect, Raycast, Warp, Coda, Craft, Heptabase, Muse, Kosmik, Superhuman, Browser Company/Arc/Dia, Granola, Lindy, Manus, Replit, Lovable, Bolt, Cursor, Cognition, Windsurf, Nimo, Manifold, Linear, Glean, Rewind, Figma.

- **Scale:** 98 investors hold at least one of these. 76 fit stage, US and cheque. Only 13 of those are on the list, 7 were graded low, and 56 were never graded (34 scraped, 22 not scraped).
- **Cause:** none were lost to filters or missing embeddings. Only the top 150 by text similarity get graded, and that ranking barely looks at portfolios.
- **Test grading:** 49 of the missed ones were graded without saving. 11 scored 65 or more:

| Firm | Grade | Backs | Stage / cheque | Why missed |
|---|---|---|---|---|
| BoxGroup | 78 | Cursor, Warp | pre-seed–A, $250K–1M | Scraped; ranked below top 150 (thesis text talks about consumer) |
| Next Play Ventures | 75 | Notion, Figma, Browser Company, Warp | pre-seed–A, $100K–5M | Scraped; ranked below top 150 |
| Flex Capital | 70 | Replit, Bolt, Superhuman | seed, $500K–2M | Scraped; ranked below top 150 |
| Fuel Capital | 70 | Figma | pre-seed–A, $500K–1M | Scraped; ranked below top 150 |
| Script Capital | 70 | Anytype | pre-seed, $500K–750K | Scraped; ranked below top 150 |
| Long Journey Ventures | 70 | Notion | pre-seed–A, $100K–1M | Scraped; ranked below top 150 |
| LAUNCH | 70 | Superhuman | pre-seed–A, $100K–500K | Not scraped; only 5 companies stored |
| NextView Ventures | 68 | Browser Company | pre-seed/seed, $400K–4M | Scraped; ranked below top 150 |
| S&R Angel Fund | 68 | Replit | pre-seed/seed, from $12.5K | Scraped; only 3 companies stored |
| The 20VC Fund | 65 | Cognition | pre-seed–A, $100K–15M | Scraped; ranked below top 150; Europe HQ |
| Visionaries Club | 65 | Miro, Lovable | pre-seed | No country data stored, so ranked low; Europe HQ |

- **Graded low despite the evidence:** Quiet Capital (Cursor, Lovable, Coda, Cognition) got 50 with "no similar portfolio", because only 3 of its 165 companies have descriptions. Haystack (Granola, Figma) and Greylock (Coda, Figma) got the same remark. Already-graded misses: Craft Ventures 55, South Park Commons 55, Precursor 64, Amplify.LA 60, Conviction 48, Pathbreaker 48, Pear 40.
- **Not gradable:** Betaworks, Designer Fund, Contrary and A.Capital have no stage data stored.
- **Correctly low:** large funds such as Sequoia, Khosla, Coatue, Kleiner Perkins, 8VC (cheques too big).

## 4. Fixes, ranked by impact

| # | Fix | Effort | Cost |
|---|---|---|---|
| 1 | Merge bug: keep companies found on a portfolio page | 1–2 hours | about $1 to re-run the 70 firms |
| 2 | Find portfolio pages: try /portfolio, /companies, sitemap; repair the JavaScript fallback | half a day | about $4 to redo the 285 |
| 3 | Grade any firm holding a comparable company, and show the grader the most relevant portfolio companies | half a day | a few cents per run |
| 4 | Grader facts: take stage and cheque from stored data, reject absurd cheque sizes, don't cap a pre-seed lead whose minimum equals the round | 2 hours | free |
| 5 | Filter junk descriptions and dead websites | 1–2 hours | free |

**Recommendation:** start outreach now with the 14 strong firms plus the 11 above. Do fixes 1 and 2 before scraping the 854 (about $13). Otherwise roughly four in ten new scrapes will again have no portfolio page read.

## The 64, rated

Ratings are a judgement from the stored data plus general knowledge of these firms; each firm's current fund status was not verified.

| # | Firm | Grade | Rating | Why |
|---|---|---|---|---|
| 1 | Gradient Ventures | 88 | OK | One browser-automation company as evidence; top grade not earned |
| 2 | Abstraction Capital | 86 | OK | Right stage and cheque, but thesis is tools for developers |
| 3 | base case capital | 85 | Strong | Solo GP, pre-company, Windsurf and Mastra; stage fact wrong but harmless |
| 4 | Flybridge | 85 | Strong | Pre-seed AI fund, Crew AI |
| 5 | Act One Ventures | 85 | Strong | LA, pre-seed, thesis names AI-native operating systems and agents |
| 6 | Active Capital | 85 | OK | Grade rests on one undescribed company; re-scrape first |
| 7 | Wing | 85 | OK | Enterprise AI; usually leads larger rounds |
| 8 | 43 | 84 | OK | Ideal stage and cheque, evidence generic |
| 9 | Worklife | 84 | Strong | Future of work, Voiceflow, Buildship; small cheques |
| 10 | Bloomberg Beta | 83 | Strong | Future-of-work thesis, Replit backer |
| 11 | Zero Prime | 83 | OK | Infra for engineer-founders; cheque invented by the grader |
| 12 | Dropbox Ventures | 83 | OK | Close to Dropbox Dash, but seed stage and strategic |
| 13 | AltaIR Capital | 83 | Strong | Miro and Anytype, the closest evidence on the list |
| 14 | Operator Partners | 83 | OK | Doesn't lead; 5 of 78 companies stored |
| 15 | 8-Bit Capital | 80 | OK | Fits on paper, one generic agent company |
| 16 | AIX Ventures | 80 | Strong | Antispace, Lovable, Windsurf |
| 17 | Unusual Ventures | 80 | Weak | Leads large enterprise seeds; generic evidence |
| 18 | SHL Capital | 80 | Weak | Domain for sale, no portfolio |
| 19 | TwentyTwo VC | 78 | OK | Seed, small cheques, data-infra evidence |
| 20 | SaaS Ventures | 78 | OK | Enterprise SaaS, small cheques |
| 21 | Outset Capital | 78 | OK | Small non-lead cheques, Browserbase |
| 22 | AI2 Incubator | 78 | Weak | Incubates from scratch; Qurio already exists |
| 23 | Remote First Capital | 77 | Strong | Remote-work tools, Qatalog work hub |
| 24 | Pebblebed | 75 | OK | Wants deep technical infra |
| 25 | Essence VC | 75 | OK | Infra focus, Warp |
| 26 | Array Ventures | 75 | OK | Enterprise data and security focus |
| 27 | OVO Fund | 75 | OK | Right cheque, no relevant evidence |
| 28 | Kearny Jackson | 75 | Strong | Notion and Figma; $200–400K |
| 29 | Glasswing | 75 | OK | Enterprise AI, board-taking lead |
| 30 | Beta Boom | 75 | Weak | Thesis is underserved populations; no match |
| 31 | Neo | 74 | Strong | Cursor, Cognition, Replit, Warp |
| 32 | Oceans | 73 | OK | Leads pre-seed; portfolio leans health |
| 33 | Todd and Rahul's Angel Fund | 73 | Strong | Superhuman founder's fund; cited Manifold is the wrong one |
| 34 | Geek Ventures | 73 | OK | Takes cold outreach; coding-agent evidence |
| 35 | Gelt VC | 73 | OK | Small generalist, 8 companies |
| 36 | Jacob Peters | 73 | Weak | Angel with no portfolio stored |
| 37 | SignalFire | 73 | Weak | Seed and up, large cheques |
| 38 | Recursive Ventures | 73 | OK | Only 2 companies stored; unverified |
| 39 | Lombardstreet | 71 | OK | Browser Use, Mastra, Notion; cheque unknown |
| 40 | Race Capital | 71 | OK | Half infra, half crypto |
| 41 | Surface Ventures | 70 | Weak | B2B infra; minimum is the whole round |
| 42 | Afore Capital | 70 | Strong | Pre-seed specialist, Gamma; the cap undersells it |
| 43 | focal | 70 | OK | Coworker, Brackett; cheque data broken |
| 44 | Chapter One | 70 | Strong | Raycast and Superhuman in portfolio, though grader cited others |
| 45 | Factorial Capital | 70 | OK | Wants founders who code; $500K minimum |
| 46 | Authentic Ventures | 70 | Weak | Generalist, no evidence |
| 47 | FullCircle | 70 | OK | Future of work; wrongly capped |
| 48 | Weekend Fund | 70 | Strong | Product Hunt founder, prosumer products, right cheque |
| 49 | Boldstart | 70 | OK | Developer-first enterprise; 7 of 28 stored |
| 50 | Heavybit | 70 | OK | Devtools only; $500K minimum |
| 51 | Redbud.vc | 70 | Weak | No relevant portfolio |
| 52 | Origin Ventures | 70 | Weak | Seed/Series A, $500K+ |
| 53 | Homebrew | 70 | OK | Warp backer, seed stage |
| 54 | Amino Capital | 68 | Weak | Data and blockchain thesis |
| 55 | Watertower Ventures | 68 | OK | LA, first institutional money |
| 56 | Right Side Capital | 68 | OK | Rules-based pre-seed cheques; no thesis fit needed |
| 57 | Rei Tran | 68 | Weak | No website, no data |
| 58 | Mango Capital | 65 | Weak | Really writes $2–3M cheques |
| 59 | Alpine Ventures | 65 | OK | Thesis fits prosumer software; no portfolio stored |
| 60 | Chingona Ventures | 65 | OK | Future of work, Hoop |
| 61 | Abstract Ventures | 65 | OK | Replit, Lindy, Cognition; usually larger cheques |
| 62 | Operator Collective | 65 | Weak | Seed/Series A, $500K+ |
| 63 | Sterling Road | 65 | OK | Pre-seed coach-investor; descriptions are one-word tags |
| 64 | Defy.vc | 65 | Weak | Really a Series A firm; 10 of 85 stored |
