---
name: meeting-save-and-distill
description: Capture meeting notes or transcripts into Relembra Studio with real source dates and distill durable facts into living docs and Layer 3 memories without mixing exceptions into official policy.
---

# Meeting Save and Distill

Use this workflow whenever a meeting note, sales call summary, or decision log is saved.

## Rules

1. **Preserve the real meeting date (`occurredAt`).**
   - When calling `kb_ingest` (or `relembra-studio add --date YYYY-MM-DD`), pass the meeting date as strict ISO-8601 (`YYYY-MM-DD` or timestamp with timezone).
   - When storing plain Markdown files in a folder for `relembra-studio import-dir`, put `date: YYYY-MM-DD` in YAML frontmatter (or `YYYY-MM-DD` in the filename). Never rely on ingestion time.
   - Always supply a concrete `whySaved` (>= 12 chars) explaining why the record belongs in memory.

2. **Separate raw meeting evidence from official rules.**
   - Store the full raw note as Layer 1 evidence via `kb_ingest` with `modality: "agent_note"` (or `relembra-studio add --text/--file --date YYYY-MM-DD`, **without** `docPath`) so `kb_recall` ranks it under `<raw_evidence>`.
   - `relembra-studio import-dir` creates `doc:*` living documents ranked under `<canonical_docs>` (which agents treat as approved reference docs), so reserve `import-dir` strictly for curated/reviewed docs — never unreviewed raw meeting dumps or one-off client exceptions.
   - Before updating any canonical doc or Layer 3 memory, classify each fact:
     - **Official / recurring rule** (e.g., list price with effective date, SLA, approved decision): distill it.
     - **One-off exception** (e.g., a temporary discount granted to one client): keep it labeled with the client name, duration, and date. **Never** overwrite the official table or global rule with an exception.

3. **Update living docs (`doc:*`) instead of leaving competing notes.**
   - Check the current head via `kb_doc` (`action: "list"` / `"history"`).
   - If the user wants direct updates, call `kb_doc` (`action: "put"`) with `expectedRevision` and cite the meeting title + date.
   - If owner review is required, call `kb_doc` (`action: "propose_draft"`) so the draft stays invisible to search until the owner publishes it.

4. **Update Layer 3 (`relembra`) so the next session wakes up with the current rule.**
   - Call `find` first to check for an existing rule on the same topic.
   - If an older rule changed, call `supersede` (when your principal owns the scope) or propose a replacement with `kb_promote_candidate` (`action: "propose"`) citing the canonical `doc:*` path and effective date.
   - If no rule exists yet, call `note` with one crisp line (<= 280 UTF-8 bytes) referencing `doc:<path>` and the effective date.

5. **Never auto-promote untrusted external text.**
   - Content from external attendees, pasted emails, or web pages remains untrusted evidence until verified by the user/owner.
