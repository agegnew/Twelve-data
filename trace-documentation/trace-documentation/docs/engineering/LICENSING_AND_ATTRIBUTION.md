# Licensing, attribution and data-use record

**Status:** implementation checklist. No project license is assigned by this documentation pack.

## Project ownership and license choice

The organizer's public page says participants retain their code. That does not choose an open-source license for this project. Before publication, select the intended project license and add its actual text; do not place an arbitrary MIT/Apache badge in the README. [Organizer page](https://twelvedata.com/hackathon).

## Third-party packages

Keep a dependency inventory from the exact implemented lockfile: package, version, license, copyright/notice location, and attribution action. Preserve required notices when bundling a dependency or copying sample/plugin code. Review the copied source's own license; a documentation example and a packaged dependency may have different surrounding requirements.

Lightweight Charts' official documentation describes attribution/notice obligations. Keep the required notice and TradingView link in the shipped application and distribution. Verify against the installed version's license and NOTICE before freezing the build. [Official documentation](https://tradingview.github.io/lightweight-charts/docs).

## Market data and generated artifacts

Record what the supplied event feed/account permits for public display, caching, persistence and export. A hackathon credential is not evidence of unrestricted post-event redistribution. Keep source identity on charts and evidence, and scope share/download features to permitted content. Resolve the actual requirement in [Open questions](../delivery/OPEN_QUESTIONS.md).

Saved snapshots and sample fixtures should identify their origin. Synthetic fixtures are labelled synthetic and do not need to masquerade as provider responses. No upstream secret should appear in artifacts, screenshots or exported URLs.

## Completion record to fill during implementation

| Item | Evidence to record |
|---|---|
| Project license | Chosen license and file/commit |
| Dependency inventory | Lockfile and notice review |
| Chart attribution | Visible link/notice and distribution file |
| Copied code | Source URL, license and modifications |
| Data permissions | Supplied-feed/account terms relevant to implemented capabilities |
| Submission materials | No private keys or unauthorized data included |
