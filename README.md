# Rate-Aware Regional LTV Limits

**🔗 [Open the live tool](https://tobeumunna.github.io/ltv-limits-tool/)**

A decision-support tool for a mortgage lender's Credit Committee: what maximum loan-to-value (LTV) should each state allow on new purchase mortgages today?

It combines three kinds of evidence:
- **Big data:** a stored summary computed once from Freddie Mac's Single-Family Loan-Level Dataset (sample files, 1999-2026; 535,058 purchase loans after preparation). No loan rows are in this repository.
- **Live data:** today's 10-year Treasury yield from the U.S. Department of the Treasury, read at each question.
- **The lender's Sheet:** one row per state, with planned volumes, current limits, notes and rehearsal columns (values are fictional).

The page applies a written Decision Policy in code. An AI model (OpenAI gpt-6-luna, called from a Cloudflare Worker where the key is kept as a secret) explains the result. AI can make mistakes; a person makes the final decision.

Part of the NCI 9BDAIB Final Project (DataStory Case Study).

## Layout
- `docs/` - the GitHub Pages site (the tool)
- `worker/` - the Cloudflare Worker (AI call and Treasury fetch; the key is a Worker secret, never in this repository)
