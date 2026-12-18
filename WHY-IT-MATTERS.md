# Why Ironclad Claims matters

> **Thesis.** Insurance fraud costs the US hundreds of billions a year, and organized rings only show up when near-duplicate identities are linked across claims. AI agents can run that investigation, but infrastructure runs each step *at least once*, so a crash can strand a claim, bill LLM work twice or pay a claimant twice; Ironclad Claims keeps finished work and payouts to a single outcome, and keeps an audit trail.

**[S]** sourced fact · **[M]** our measurement, Dec 11, 2026 (reproduce via [README](README.md)) · **[E]** estimate, formula shown.

## The problem today

| # | Problem | Evidence [S] | Consequence |
|---|---|---|---|
| P1 | Fraud is expensive | US insurance fraud: **≥ $308.6B/yr**, of which **$45B** property & casualty ([CAIF, 2022][1]) | Paid by honest policyholders via premiums |
| P2 | Rings are invisible one claim at a time | Record-by-record checks miss rings that share phones and addresses ([Neo4j, 2016][2]); insurers rank link analysis a top-two anti-fraud investment ([CAIF/SAS via III, 2019][3]) | Ring claims paid one by one |
| P3 | Infrastructure repeats work | Dapr activities run **at least once** ([Dapr][4]); SQS can redeliver messages ([AWS][5]); payment APIs use idempotency keys so retries are safe ([Stripe][6]) | A retried settlement pays twice |
| P4 | LLM calls fail and get retried | Claude API returns 429, 504 and 529 errors; the SDK retries them by default ([Anthropic][7]) | Re-run agent steps are billed again |
| P5 | Checkpoints are not recovery | Checkpoint-based agent frameworks don't resume: "Your workflow is simply dead until something external notices." ([Diagrid, 2026][8]) | Investigations stuck or lost |
| P6 | Agent projects die on cost and risk | **Over 40%** of agentic AI projects canceled by end-2027, citing cost, unclear value or weak risk controls ([Gartner, 2025][9]) | Investment written off |
| P7 | Regulators expect auditable AI | NAIC bulletin covers AI in claims, payment and fraud detection, and lists documentation regulators may request ([NAIC, 2023][10]); **24 states** adopted by March 2025 ([Quarles, 2025][11]). EU AI Act: life/health pricing AI is high-risk; claims fraud detection is not listed ([Annex III, 2024][12]) | Unexplained denials become exam findings |

## How Ironclad fixes it

| # | Mechanism | Our proof [M] |
|---|---|---|
| P2 | Relate by Neo4j links near-duplicate people, phones, IBANs, shops and addresses (`SAME_AS`), then searches multi-hop | `CLM-1017`: exact match **2 claims, score 0.17**; resolved **5-claim ring, score 0.83, $97,050 exposure** (0.97 once every claim's identities are resolved); look-alike decoys don't merge |
| P5 | One Diagrid workflow per claim, caller-chosen instance id; finished steps replay from history | `claim-CLM-1017-r1`: worker killed 8 s into `investigate`; same instance resumed; Diagrid history shows each step scheduled and completed **once** |
| P4 | Relate step ledger keyed `<wf>:investigate`; the agent finishes in Nasiko and saves its result; the re-executed step reuses it | Durable `claim-CLM-1017-r1`: **1** investigator turn (31,778 tokens); run **39,159 tokens, $0.218**. Naive `claim-CLM-1017-n1`: **2** turns (43,277); run **50,198 tokens, $0.277**. Per Nasiko |
| P3 | `MERGE (p:Payout {claimId})` + uniqueness constraint; a repeat increments `duplicateAttempts` | `CLM-1011` ($35,200): killed, resumed, approved, **exactly 1** payout record |
| P7 | Adjuster gate (`wait_for_external_event` vs escalation timer); decision → evidence → ring provenance in the graph | Approval wait survived a kill and completed (`spike-kill-1`); unanswered, the timer escalated (`spike-timeout-1`) |

## Impact

**[M]** Same claim, same crash: the ledger cut the run by 11,039 tokens (**−22%**) and $0.059 (**−21%**).

| [E] Estimate | Formula | Result |
|---|---|---|
| One duplicate payout vs. our run cost | $35,200 ÷ $0.218 | ≈ **161,000** durable investigations |
| LLM spend saved per year | claims × crash rate × $0.059 | 1,000,000 × 1% × $0.059 ≈ **$590** (assumed inputs). Tokens aren't the headline; payouts and rings are |
| Fraud in reach (illustrative, not a forecast) | 0.1% × $45B | **$45M/yr** |

**Limits.** One run per mode (n=1). If the agent dies with the worker, its tokens are spent twice; the payout still happens once. Data is fictional; payments are simulated.

## Sources

1. Coalition Against Insurance Fraud & Colorado State University Global, *The Impact of Insurance Fraud on the U.S. Economy* (2022). <https://insurancefraud.org/wp-content/uploads/The-Impact-of-Insurance-Fraud-on-the-U.S.-Economy-Report-2022-8.26.2022.pdf>
2. Neo4j, *Improving first-party bank fraud detection with graph databases* (2016). <https://neo4j.com/blog/fraud-detection/first-party-bank-fraud-detection-graph-databases/>
3. Insurance Information Institute, *Background on: Insurance fraud* (citing CAIF/SAS survey, 2019). <https://www.iii.org/article/background-on-insurance-fraud>
4. Dapr, *Workflow features and concepts* (accessed 2026). <https://docs.dapr.io/developing-applications/building-blocks/workflow/workflow-features-concepts/>
5. AWS, *Amazon SQS at-least-once delivery* (accessed 2026). <https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/standard-queues-at-least-once-delivery.html>
6. Stripe, *Idempotent requests* (accessed 2026). <https://docs.stripe.com/api/idempotent_requests>
7. Anthropic, *Claude API errors* (accessed 2026). <https://platform.claude.com/docs/en/api/errors>
8. Diagrid (Y. Schneider), *Checkpoints Are Not Durable Execution* (2026). <https://www.diagrid.io/blog/checkpoints-are-not-durable-execution-why-langgraph-crewai-google-adk-and-others-fall-short-for-production-agent-workflows>
9. Gartner, *Gartner Predicts Over 40% of Agentic AI Projects Will Be Canceled by End of 2027* (2025). <https://www.gartner.com/en/newsroom/press-releases/2025-06-25-gartner-predicts-over-40-percent-of-agentic-ai-projects-will-be-canceled-by-end-of-2027>
10. NAIC, *Model Bulletin: Use of Artificial Intelligence Systems by Insurers* (2023). <https://content.naic.org/sites/default/files/inline-files/2023-12-4%20Model%20Bulletin_Adopted_0.pdf>
11. Quarles & Brady, *Nearly Half of States Have Now Adopted NAIC Model Bulletin on Insurers' Use of AI* (2025). <https://www.quarles.com/newsroom/publications/nearly-half-of-states-have-now-adopted-naic-model-bulletin-on-insurers-use-of-ai>
12. Future of Life Institute, *EU AI Act Explorer: Annex III* (Regulation (EU) 2024/1689, 2024). <https://artificialintelligenceact.eu/annex/3/>

[1]: https://insurancefraud.org/wp-content/uploads/The-Impact-of-Insurance-Fraud-on-the-U.S.-Economy-Report-2022-8.26.2022.pdf
[2]: https://neo4j.com/blog/fraud-detection/first-party-bank-fraud-detection-graph-databases/
[3]: https://www.iii.org/article/background-on-insurance-fraud
[4]: https://docs.dapr.io/developing-applications/building-blocks/workflow/workflow-features-concepts/
[5]: https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/standard-queues-at-least-once-delivery.html
[6]: https://docs.stripe.com/api/idempotent_requests
[7]: https://platform.claude.com/docs/en/api/errors
[8]: https://www.diagrid.io/blog/checkpoints-are-not-durable-execution-why-langgraph-crewai-google-adk-and-others-fall-short-for-production-agent-workflows
[9]: https://www.gartner.com/en/newsroom/press-releases/2025-06-25-gartner-predicts-over-40-percent-of-agentic-ai-projects-will-be-canceled-by-end-of-2027
[10]: https://content.naic.org/sites/default/files/inline-files/2023-12-4%20Model%20Bulletin_Adopted_0.pdf
[11]: https://www.quarles.com/newsroom/publications/nearly-half-of-states-have-now-adopted-naic-model-bulletin-on-insurers-use-of-ai
[12]: https://artificialintelligenceact.eu/annex/3/
