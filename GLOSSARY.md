# Parser Repair Loop

A bounded engineering workflow for diagnosing HTML layout drift on structured search result parsers, verifying candidate patches against regression suites, and handing reviewable changes to a human maintainer.

## Language

### Inputs & Extraction

**SERP Snapshot**:
An HTML capture of a search results page supplied to the **Repair Loop** for inspection.
_Avoid_: Live page, raw fixture, input snapshot

**Extraction Contract**:
The typed schema and page-level expectations defining valid structured output for a **SERP Snapshot**.
_Avoid_: Coverage config, parser rules

**Organic Result**:
An unpaid search result with its position, title, destination URL, domain, and an optional snippet.
_Avoid_: Advertisement, search module

### Triage & Failure Modes

**Triage Verdict**:
The pre-model classification of a **SERP Snapshot** into one of five outcomes: `healthy`, `blocked`, `unsupported`, `drift`, or `unknown`.
_Avoid_: Failure class, error type

**Layout Drift**:
An extraction failure caused by upstream HTML or DOM markup changes on a supported search results page.
_Avoid_: Parser regression, HTTP failure, outage

**Access Block**:
A **SERP Snapshot** containing an anti-bot interstitial, CAPTCHA challenge, or empty script shell instead of search results.
_Avoid_: Layout drift, empty search

**Unsupported Redirect**:
A destination link obfuscated behind an encrypted token (such as `/goto?url=`) that cannot be recovered from HTML alone.
_Avoid_: Layout drift, broken link

**Regression**:
A loss of extraction correctness on a previously supported layout or **Eval Case** introduced by a **Candidate Patch**.
_Avoid_: Layout drift, upstream change

### Repair & Verification

**Repair Loop**:
The bounded workflow that evaluates a **SERP Snapshot**, invokes a **Repair Agent** on **Layout Drift**, runs **Deterministic Verification** and a **Patch Judge**, and hands off a **Run Artifact** or draft pull request to a human.
_Avoid_: Autonomous self-healing, production auto-fix

**Repair Agent**:
The coding agent role that inspects **Layout Drift** inside an isolated workspace and produces a **Candidate Patch**.
_Avoid_: Actor, Patch Judge

**Candidate Patch**:
A parser-only code diff proposed by a **Repair Agent** to resolve **Layout Drift**.
_Avoid_: Production fix, deployed patch

**Deterministic Verification**:
The non-LLM check suite—typechecking, unit tests, and exact expected-output assertions across legacy, target, holdout, and promoted **Eval Cases**—used to detect incorrect values and **Regression**.
_Avoid_: Coverage-only check, oracle

**Patch Judge**:
An independent, fresh-context LLM review role that audits a **Candidate Patch** against a binary pass/fail rubric after **Deterministic Verification** passes.
_Avoid_: Ground truth, Repair Agent

### Handoff & Learning

**Run Artifact**:
The durable record of a **Repair Loop** execution—containing the diff, verification results, **Patch Judge** outcome, token usage, rate-based cost estimate, and final status—persisted whether the run succeeds or fails.
_Avoid_: Console log, ephemeral worktree

**Eval Case**:
A human-reviewed **SERP Snapshot** paired with its expected structured output, permanently added to **Deterministic Verification**.
_Avoid_: Auto-verified fixture, temporary sample
