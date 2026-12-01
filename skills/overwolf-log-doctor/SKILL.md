---
name: overwolf-log-doctor
description: Use when an Overwolf app support-log bundle is in scope in ANY capacity — one bundle or many, as the main subject ("triage this user's logs") or as side evidence in a broader investigation (crash spikes, version regressions, missing or scarce log uploads). A bundle is a .zip from an app's "send logs" feature (filename like <complaint>_<YYYY-MM-DD>_<HH-MM-SS>_<appVersion>_<id>.zip) or its extracted folder. An ow-electron app's own log file (.log / .log.gz) counts too. Covers syncing, login/auth, game events (GEP), crashes, updates, network, "it says X but it isn't working". Invoke BEFORE unzipping, listing, or reading any bundle contents by hand. Works for any Overwolf app.
---

# Overwolf Log Doctor

Diagnose an Overwolf app's support-log bundle and turn it into a ranked, actionable
report. The heavy lifting is done by a zero-dependency parser in this plugin; your
job is to run it, interpret the signals, and recommend next steps.

## Privacy first

A bundle contains a real end user's data (email, account id, game handle, file
paths). **Never paste raw log content or un-redacted identifiers into anything that
leaves the developer's machine** (tickets, chat, issues). Use the `--redact` flag for
anything shareable, and mask identifiers yourself when quoting lines.

## Steps

1. **Get the bundle path, the complaint, and WHICH app is the developer's.** A bundle
   usually contains several apps — the developer's app, Overwolf's own helper apps, and
   unrelated third-party apps. You must know which app the developer owns, because the
   bug is usually in *their* app and they don't care about other apps' bugs. Determine
   it from context (the repo/conversation), or run once without `--app` to see the app
   list (`bundle.apps` / `otherApps`) and confirm with the user. Also note the complaint
   and any app version/timestamp in the zip filename.

   An ow-electron app writes its own log instead of an Overwolf bundle: a `.log`,
   `.log.gz` or a folder of them goes to the same command, read as a flat log of `--app`
   (`bundle.layout: "flat"`; `references/bundle-anatomy.md`, last section).

2. **Run the parser, scoped to the developer's app.** It extracts the zip itself and
   prints a structured diagnosis. Pass `--app` so it focuses on their app + Overwolf and
   ignores other apps:

   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/engine/cli.mjs" "<path-to-zip-or-folder>" --app "<AppName>" --json
   ```

   - Add `--rules <path>` if the app team has an external rule pack of app-specific
     detectors (see `references/extending-detectors.md`).
   - Use `--report` instead of `--json` for a quick human-readable view.
   - The JSON has: `bundle`, `ownedApp` (which app was scoped to, and whether it was
     inferred), `environment`, `topErrors` / `topWarnings` (the developer app's distinct
     messages, clustered + counted, **background/main window weighted** — the headline),
     `platformErrors` (Overwolf's own errors — could be the source), `otherApps` (counts
     for apps the developer doesn't own — ignore these), `signals`, `correlations`,
     `gep` (what Overwolf's Game Events Provider actually delivered per game session, its
     version history, and `dropouts`: keys it stopped delivering), and `timeline` (the
     most recent notable events).

3. **Ground yourself in the platform model.** If you're unsure what a window, the
   Game Events Provider, or the bundle layout means, load the primer:
   @${CLAUDE_PLUGIN_ROOT}/references/overwolf-platform-primer.md

4. **Interpret the signals** using the playbook (what each signal means and what to
   do about it):
   @${CLAUDE_PLUGIN_ROOT}/references/signal-playbook.md

   Bundle anatomy (what each file is) if you need it:
   @${CLAUDE_PLUGIN_ROOT}/references/bundle-anatomy.md

5. **Rank by relevance, with these rules of thumb:**
   - **Their app vs. Overwolf.** Lead with `topErrors`/`topWarnings` (the developer's
     app). Use `platformErrors` to decide if the root cause is actually **Overwolf**
     (e.g. GEP shutdowns, failed downloads to apps.overwolf.com, updater issues) rather
     than their code — say so explicitly when it is. **Ignore `otherApps`** entirely
     (just mention they were present and skipped).
   - **Background/main + recent first.** The background/main window holds the business
     logic (Overwolf best practice), so weight those errors highest — the parser already
     does this — and prefer the **most recent** occurrences (check each cluster's
     `lastTs`; the current, un-rotated `background.html.log` is where a freshly-reported
     bug lives). Treat launcher/in-game UI-window noise (autoplay/fullscreen/CSP) as
     usually secondary unless the complaint is about the overlay/UI.
   - **Game data missing or wrong? Decide who lost it first.** For complaints about match
     results, stats, kills or roster, read `gep` before the app's errors: a `dropouts`
     entry, a `gep-did-not-deliver` correlation, or `values: 0` for the needed key in the
     complaint's session means **GEP never sent the data** — an Overwolf/GEP issue, even
     when the app then did something wrong with the gap (e.g. recorded a default). Say
     so, name the GEP version before/after, and draft the Overwolf report from the
     playbook's "Reporting a GEP problem" checklist. If GEP *did* deliver the values, the
     data was lost in the app. When asked which GEP version a given match ran on, match
     its timestamp to `gep.sessions[].start`/`end`.
   - **Match the complaint.** The filename complaint is the user's *guess*. A reported
     bug is often **low-frequency** (it just happened once), so don't assume the most
     frequent error is the reported one — scan `topErrors` (especially recent
     background-window entries) for something matching the complaint, and also report the
     dominant issues you find even if the user didn't mention them.

6. **Write the report.** Structure it as:
   - **Summary** — one or two sentences: most likely cause(s), confidence.
   - **Environment** — app/Overwolf version, OS, last session window.
   - **Findings** — ranked, each with: what the logs show (a masked example line),
     what it means, and how confident you are.
   - **Recommended next steps** — split into *developer checks* (what to investigate
     or instrument) and *what to tell the end user*.

7. **Offer a redacted ticket summary.** Produce a short, copy-pasteable summary safe
   to attach to a support ticket. Generate it with `--redact` and double-check no PII
   remains before sharing.

## Multiple bundles / fleet-level investigations

The skill applies just as much when bundles are *evidence* rather than the subject —
a crash spike, a version regression, "why are so few logs being uploaded". Run the
parser once per bundle (independent runs, so they can go in parallel) and compare
across the results: same top error in every bundle? Same version, OS, or game?
Signals that line up with the spike timeline?

Absence of bundles is itself a signal: a bundle only exists when the app's own
log-upload path got to run. A crash that kills the process (native crash, the
background/main window dying) never produces one — so "crashes up, uploads flat"
usually points at native-level crashes or a broken uploader, not a quiet fleet.

## Notes & limits

- Detectors are **generic** (keyword/pattern based) and best-effort — absence of a
  signal is not proof something is fine. Read the `timeline` for context; it holds the
  most recent 80 notable events, so for an older incident read the evidence
  timestamps instead.
- `gep` only covers sessions whose GEP provider logs are still in the bundle (they rotate
  like app logs). A rule-pack hit outside every session is counted in `signal.gep.unplaced`.
- If the app team's rule pack declares `gepKeys` on its "didn't get X from the game"
  detectors, the doctor ties those symptoms to GEP delivery automatically
  (`references/extending-detectors.md`).
- Timestamps are the user's local wall-clock time, as written in the logs.
- This skill never modifies the bundle and never uploads it anywhere.
- Found a recurring pattern worth detecting automatically? Add a detector
  (see `references/extending-detectors.md`) and open a PR — that's how this improves.
