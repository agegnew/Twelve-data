# Open questions and external gates

**Last reviewed:** 11 December 2026. These are specific unresolved inputs, not missing sections of the documentation. Resolve them at the appropriate gate and update the referenced contracts if answers change assumptions.

| ID | Question | When / evidence needed | Default action until resolved |
|---|---|---|---|
| OQ-01 | What advance code, templates, libraries and design materials are permitted? | Organizer guidance before reusing prepared competition code | Treat this archive as a design/specification package; AI allowance alone does not establish preparation-code permission |
| OQ-02 | What exact live payload, timestamps and instrument IDs are supplied? | Inspect actual task/feed at release | Adapt only the provider boundary; do not assume ready-made candles |
| OQ-03 | What historical data and finer intervals are available? | Actual entitlement/sample requests | Promise only verified backfill and granularity |
| OQ-04 | Which instruments, intervals and sessions are required? | Final acceptance brief | Implement mandatory coverage first; start with one verified series |
| OQ-05 | What are the credit, subscription and connection limits? | Supplied key/account documentation | Server-owned connection, capped requests and cached history |
| OQ-06 | Is a specific agent protocol/client required? | Final brief | Built-in actual tool consumer plus documented REST by default; replace with mandated protocol if necessary |
| OQ-07 | What are the deployed URL, code and submission requirements? | Submission instructions | Deploy a shell early; preserve final 45-minute buffer |
| OQ-08 | Which compatible model/SDK combination works with available credentials? | Real function-call preflight | Answered 2026-12-12 by the owner: no single provider. The user chooses Gemini, Anthropic or OpenAI in Settings and supplies a key; models are listed live from the provider and "Test connection" makes a real tool call (ADR-20) |
| OQ-09 | Which hosting account/domain and persistent volume are available? | Deployment preflight | Use familiar persistent hosting; avoid ephemeral feed ownership |
| OQ-10 | Are interval ends and market calendars authoritative for required assets? | Provider capabilities and sample boundary checks | Restrict replay/completeness claims when calendar information is unknown |
| OQ-11 | May supplied data be retained/exported/shared beyond the event? | Supplied-feed/account terms | Keep retention/export capability scoped; do not infer broad redistribution permission |
| OQ-12 | Which exact patches and license notices ship? | Lockfile/container preflight | Pin compatible packages and record required notices |
| OQ-13 | If F15 is selected, which host and auth flow are proven? | Real embedded UI + follow-up + network test | F15 remains conditional; do not advertise universal compatibility |

## What is already supported by public organizer pages

The event pages describe solo participation, any stack/AI tools, online participation, a seven-hour build, task/feed release at 12:12 Dubai time, production freeze at 19:12 and demos at 19:45. They were rechecked on 11 December 2026. They do not settle the exact payload, all acceptance details or advance-code policy. [Event](https://luma.com/5zttjw0j) · [Organizer](https://twelvedata.com/hackathon).

## Resolution record

For each answer, record date/time, source or organizer text, decision, affected requirement/feature/contract, and whether the build schedule changes. Do not convert a planning assumption into a verified organizer rule without evidence.
