# Context-aware subtitle translation agent

**Status: implemented, opt-in.** This is the Phase 2 subtitle workflow for
the [video conversion agent](./llm-video-conversion-agent.md). Follow the
[deployment prerequisites](../deployment.md#before-enabling-ai-subtitle-translation) before
enabling it. Static rules and metadata jobs do not run the translator.
See [component contracts and UI flows](#7-component-contracts-and-ui-flows)
for the changes outside the executor. [Retranslation](#10-retranslation)
is a separate operation for an existing AI subtitle.

The common case is a Japanese episode with a complete English subtitle track
and no Chinese subtitles. **The English track is the primary translation
source and determines which cues exist and when they appear.** Even accurate
localizations can lose nuance. An optional listener supplies details from the
original dialogue for the translator to consider during drafting and review.

For example, suppose two English cues both say "Haruka, wait!" The cast list
identifies Haruka as 水野春香. Early in the episode a classmate says
「水野さん、待って」; after a turning point the same classmate says
「春香、待って」. With a user preference for 同学 in this setting, the lines
could be **“水野同学，等等！”** and **“春香，等等！”**. A glossary can fix the
name's spelling. A global replacement would erase the change in their relationship.

## 1. When to translate

Translation requires [AgentConfig](../../src/domains/AgentConfig.ts)
`allowAiTranslation: true` on an Agent-mode `NORMAL_JOB`. The
[planner](../../src/agent/ConversionPlanningAgentImpl.ts) inspects the media
and the [compiler](../../src/agent/PlanGraphCompiler.ts) rejects
`translate_subtitle` without a verified translation policy.

| Input and policy | Result |
| --- | --- |
| A usable target-language track exists | Keep the native burn-in path, including bitmap subtitles. By default prefer Simplified Chinese, then Traditional Chinese. |
| Target missing, AI allowed, complete timed text available | Translate one selected track. Default new translation to `zh-Hans`; honor `targetSubtitleLanguage` when specified. Keep the video free of the source and translated subtitles. |
| A rule explicitly requests AI even with native subtitles | Require `allowAiTranslation: true` **and** an explicit conversion requirement. Use the translation path instead of overlaying two languages. |
| AI not allowed, or no usable text source | Keep the existing missing-stream/raw-output policy. Fail with `MISSING_REQUIRED_STREAM` when the required subtitle cannot be supplied. Do not generate a script from sound or run OCR. |

`subtitleRequired` specifies the required **result**, not permission to spend
money. A valid AI sidecar satisfies it. Allowing AI does not make subtitles
mandatory on an otherwise acceptable subtitle-free input. Once translation is
planned, a failed translation must not be reported as a successful video-only job.

Example rule fragment:

```json
{
  "useAgent": true,
  "actions": null,
  "agentConfig": {
    "allowAiTranslation": true,
    "subtitleRequired": true,
    "translationFormat": "vtt",
    "translationPrompt": "Use concise spoken Chinese. Preserve changes between surnames and given names."
  }
}
```

`translationFormat` defaults to `vtt` and also accepts `srt`. The optional
`translationPrompt` (up to 4,000 characters) is a translator's note,
separate from `requirement` for conversion planning. Neither a prompt nor media
content can grant translation permission, select a provider, or change output
constraints.

## 2. Parallel branches, one final validator

Keep [JobScheduler](../../src/JobScheduler.ts) responsible for rule matching and
dispatch. The normal executor plans after downloading the files. The planner
chooses media inputs and an output contract, **not** the Chinese dialogue.
Each vertex in a translation plan has **at most one downstream vertex**.
Multiple roots can read the same downloaded file. That does not require a
shared extraction vertex or a special link to `KeepContainer`.

```mermaid
flowchart LR
    V1["V1 Extract(KeepContainer)"] --> V2["V2 Convert (no burn)"]
    V2 -->|video| V3["V3 Validate (MP4)"]
    S1["S1 Extract(English text)"] -->|subtitle| S2["S2 TranslateSubtitle (VTT or SRT)"]
    R1["R1 Extract(Japanese text, optional)"] -->|referenceSubtitle| S2
    A1["A1 Extract(AudioStream, listener only)"] -->|audio| S2
    S2 -. wait only .-> V3
```

**Translation inputs.** `S2` takes one primary text extraction (`S1`), at
most one distinct text reference (`R1`), and a dedicated audio extraction
(`A1`) if and only if a listener is configured. `A1` uses the existing
[AudioExtractor](../../src/processors/extractors/AudioExtractor.ts) with
`extractFrom: VideoFile` and `extractTarget: AudioStream`. Its output is
private to `S2`, even when playback uses the same stream. The listener is
a pass inside `TranslateSubtitleProcessor`, not another vertex. It reads
`A1`'s output, never `V1`'s path or the converted MP4.

**Validation dependencies.** Conversion and translation run concurrently.
The compiler adds a scheduling dependency from `S2` to the one final `V3`,
including when it inserts `V3` automatically. The model need not describe
this edge. For the graph above, the compiled validator has:

```json
{
  "upstreamActionIds": ["V2", "S2"],
  "inputBindings": { "video": "V2" },
  "downstreamIds": []
}
```

Both parents list `V3` as their only child. [VertexManagerImpl](../../src/JobManager/VertexManagerImpl.ts)
already waits for **all** parents to finish. `V3` probes only the `video`
binding; `S2` validates its own subtitle before finishing. A translation
failure prevents validation and publication. The tradeoff is that even a
fast remux waits for translation before the full video check.

**Passthrough.** For an already playable, streamable MP4 with no embedded
subtitles and an external script, omit `V2`. Bind `V3`'s video input to
`V1` and still wait for `S2`. [FileExtractor](../../src/processors/extractors/FileExtractor.ts)
returns the original path. This ordering prevents an early rename while
extraction is reading it. Use the validator's upstream link/copy behavior
to preserve `V1` for resume, without re-encoding. Standalone root validation
for jobs without translation is unchanged.

### Compiler and executor changes

* The [subtitle policy](../../src/agent/translation/SubtitlePolicy.ts) checks
  rule permissions and the listener setting outside the LLM. Reject
  missing or duplicate inputs, a second child, translation feeding `Convert`,
  or any validation parent other than the single video producer and `S2`.
  Include the wait edge in graph validation and symmetric adjacency lists.
* The [compiler](../../src/agent/PlanGraphCompiler.ts) and
  [validator](../../src/processors/LocalVideoValidateProcessor.ts) use
  `inputBindings.video` on [ValidateAction](../../src/domains/ValidateAction.ts).
  Resolve the upstream
  by **action ID** as [LocalConvertProcessor](../../src/processors/LocalConvertProcessor.ts)
  does, not by array position, parent count or filename. Reject a missing
  binding on a join. Preserve existing zero- and one-parent plans.
* In `compile_and_dry_run_plan`, verify audio selection against the probed
  media, parse the source and render deterministic sample text. Check the
  scratch subtitle even though `S2` is not terminal. Use the same video
  binding for the video dry-run. Do not request translation context, call
  the translator or listener, or write memory during planning.

The [migration](../../src/migrations/Migration20261226170000.ts) adds the
guide table and extends `vertex_actionType_check`. The
[processor](../../src/processors/TranslateSubtitleProcessor.ts) is registered in
[ProcessorFactory](../../src/processors/ProcessorFactory.ts) and the normal
executor branch of [main](../../src/main.ts). No LLM work runs
in the scheduler, API server, or `META_MODE`.

### Keeping the executor responsive

The executor starts a [subtitle worker](../../src/agent/translation/SubtitleWorker.ts)
only when a plan needs script analysis. It reuses that thread across candidate
checks, samples and dry runs. During translation, one job-local thread handles
decoding, parsing, fingerprinting, reference alignment, checkpoint JSON and
rendering. Cues and drafts stay in the worker between model calls.

The executor handles asynchronous file reads and atomic writes, database
access, FFmpeg and model requests. It streams audio to the worker with
backpressure rather than buffering a full track. Cancellation interrupts
the worker and pending I/O. No thread is kept alive between jobs.

## 3. Building a Bangumi guide

### Identity and missing metadata

[JobMessage](../../src/domains/JobMessage.ts) keeps Mira's `bangumiId` and
`videoId` separate from the provider's optional `itemId` and `subItemId`.
The [message flow](#provider-ids-and-translation-context) forwards identifiers,
not a cast list. Only the normal executor loads provider metadata, on a new
translation checkpoint.

1. [TranslationContext](../../src/agent/translation/TranslationContext.ts)
   uses the public Mira SDK to read the item and its character relations by
   `itemId`. Do not substitute a Mira ID, a bgm.tv ID or a title search.
2. Prefer the exact episode `subItemId`. Without it, accept only one match
   for `fileMapping.episodeNo` against provider `sort` or `ep`. Keep the
   series but omit episode details and continuity on a conflicting or
   ambiguous match. Never include summaries of other episodes.
3. If the cast is missing, retain the synopsis and episode details. If the
   item is unavailable, use the mapped episode number when known, the guide
   and episode evidence. Report gaps instead of inventing relationships.

Provider requests send the item ID, not scripts, audio or user prompts.
Treat descriptions, links, filenames, track tags, dialogue and model output
as untrusted data. The translator cannot browse, execute commands or choose
arbitrary files. Exclude future-episode summaries,
unrevealed identities and unnecessary biography details from scene prompts.

### User guidance and continuity

Keep a versioned guide in Video Manager keyed by `(bangumiId, targetLanguage)`,
independent of an expiring job. The API server provides authenticated read/edit
and approve/correct/reject operations with revision checks. No approval is
required to finish an episode.

| Information | Authority and lifetime |
| --- | --- |
| Bangumi prompt and rule-specific `translationPrompt` | Style, register, honorific policy and release notes. More specific notes refine the series style without overriding approved terms or structural constraints. |
| User-approved terms | Binding for the specified entity, alias or phrase and scope. Record the original spelling, readings, aliases, target form and optional speaker/addressee scope. Only a user can change a pin. |
| Bangumi provider metadata | Evidence for identity, original script and established names. A cast entry does not prove who spoke a line or which name they used. |
| Previous translations | Suggestions from successfully completed **earlier** episodes, with source episode, cue IDs and evidence. Consistency is preferred but a better-supported reading may win. Never promote by frequency or model confidence. |
| Episode notes | Scene participants, likely referents, private jokes, temporary titles and unresolved ambiguities. Local unless deliberately proposed as a reusable term. |

For example, if episode 1 rendered "the Watch" as 守夜人 and episode 2 shows
it is a government bureau, the translator may suggest 监察局 and flag the
conflict. If 守夜人 was pinned for that organization, retain it and flag it
for the user. Do not replace every occurrence of the English word "watch".

Freeze a guide revision and the selected suggestions at the start of the
translation. Use reliable episode ordering, not job completion time or string
sorting of episode numbers. If the order is unknown (for example, a special),
use approved terms but omit chronological suggestions. Parallel episodes need
not wait for each other. Publish suggestions idempotently only after job
success; retries or multiple releases must not turn one decision into several
votes. Corrections apply to subsequent runs, not silently to published files.

## 4. Reading the episode before translating it

1. **Choose the right script.** Inspect embedded tracks, sidecars and matching
   archive entries. Use [ffprobe stream information](../../src/utils/VideoProber.ts),
   episode mapping and actual subtitle samples. Check dialogue coverage across
   the episode, not just a language tag or the first few lines. Reject a
   signs/songs-only track, wrong episode or incompatible cut as the dialogue
   source. Prefer a full English track for this case. A complete original-language
   text track can also be the primary source when English is absent.
2. **Build an immutable cue list.** Accept ASS/SSA, SRT and WebVTT; extract
   MP4 `mov_text` as SRT. Decode BOM/UTF encodings and supported legacy
   encodings explicitly; report undecodable text. Keep the original extraction.
   Parse before stripping overrides. Preserve ASS actor/name, style, layer,
   meaningful line breaks and speaker turns as hints. Keep supported WebVTT
   settings and extract vertical placement from ASS/SSA style alignment,
   event alignment and coordinates with a known script height, or SubRip
   alignment overrides. A raised speaker is not necessarily a sign. Exclude
   comments and drawing-only events, not the text beside a drawing. Keep
   dialogue, signs, lyrics and accessibility cues distinguishable.
3. **Own the timeline in code.** Assign stable IDs by source event ordinal,
   not text, timestamp or a possibly duplicated SRT number. Keep integer
   `startMs`, `endMs`, source order, kind and source text. Validate times
   against the media. Preserve intentional overlaps, simultaneous signs and
   repeated lines. A secondary Japanese script is evidence only. Sweep the
   timeline in start-time order, removing expired reference cues and comparing
   only overlapping cues of the same kind. Restore the original script order.
   Require at least 55% overlap of the shorter cue, omit ambiguous matches
   (more than three references), and discard alignment below 30% coverage.
4. **Read through once.** Give the text model the guide and the episode
   script to identify scene boundaries, recurring terms, speaker/addressee
   hypotheses, callbacks and changes in forms of address. Require cue IDs
   supporting each inference; leave unknowns unknown. For a long episode,
   read overlapping sections and reconcile their notes before drafting.
   Track when a fact becomes known: later dialogue can resolve a pronoun
   without exposing a twist early.
5. **Partition by conversation.** Prefer pauses and turns over fixed cue
   counts. Validate that every retained cue belongs to exactly one writable
   scene. Split oversized scenes at cue boundaries with read-only neighbors.
   Keep nearby non-dialogue cues for context; do not mistake a sign for speech.

## 5. Audio is a reference, not a validator

**Audio is required; the listener is optional.** A valid input video has at
least one audio stream. Reject a missing stream during media inspection and
planning; the video dry-run and runtime validation also reject output without
audio. This is not a translator fallback. With no listener configured, omit
`A1` and use text only. With one audio model configured independently of
`llm.translationModel`, **listen to every dialogue scene**. Normal executors
validate endpoint configuration and listener settings at startup. A provider
failure never silently disables listening.

### One local extraction, multiple model requests

1. **Select and extract once.** Prefer the original dialogue, normally
   Japanese, independently of the playback default. Check language, title
   and disposition; exclude commentary. Bind `A1` to the verified ffprobe
   index with `selectDefault: false`. If only a dub is available, label it:
   it can clarify delivery but cannot establish omitted Japanese wording.
   `A1` copies the selected audio track locally, not to the model. Preserve
   the mapping from the extracted audio's time origin to the video timeline;
   do not assume a demuxed track starts at video time zero.
2. **Group by dialogue.** `S2` uses ffmpeg to cut roughly **1-2 minute**
   windows from `A1`. Combine adjacent scenes, skip long gaps without
   dialogue and split long scenes at cue boundaries. Pad the edges to avoid
   clipping speech. Assign each dialogue ID to exactly one window even if
   padding overlaps. Keep the window's video start time and send cue times
   relative to the clip. Do not send one continuous recording from the
   first timestamp to the last or make a request per line.
3. **Supply linguistic context.** Each independent request includes the
   clip, timed source cues, relevant names and any aligned Japanese text.
   Ask for details that help translation: changes in honorifics or register,
   implicit meaning, negation, cultural references, wordplay, sarcasm or
   hesitation. Do not grade the subtitles, flag ordinary paraphrases,
   transcribe dialogue, translate lines or change timing. If speech is
   indistinct or cannot be matched confidently, omit the note rather than
   guessing.

The [audio comparison client](../../src/agent/translation/AudioComparison.ts)
works alongside the text-only
[LlmClient](../../src/agent/LlmClient.ts). Use an approved audio endpoint,
send only the clip bytes and relevant context, and discard clips after use.
Keep the local extraction available for retries and resume until job cleanup.

Example response for one window:

```json
{
  "windowId": "w3",
  "checkedIds": ["c41", "c42", "c43"],
  "speechEvidence": [
    {"id": "c41", "status": "matching_speech"},
    {"id": "c42", "status": "no_matching_speech"},
    {"id": "c43", "status": "uncertain"}
  ],
  "observations": [
    {"id": "c41", "kind": "address", "detail": "说话人用姓氏加「さん」称呼对方。"}
  ]
}
```

`checkedIds` records **coverage, not agreement**. Both `checkedIds` and
`speechEvidence` must cover every assigned dialogue ID exactly once in the
same window response. Match the meaning of each cue, not simply whether
someone speaks during its interval. A paraphrase can match. Use `uncertain`
for indistinct or ambiguous speech; dubbing is always treated as uncertain
for this purpose. `no_matching_speech` is not a translation error or proof of
visible text. `observations` may be empty for an entire
window. Each note must refer to a distinct assigned ID. A specific ambiguity
can be marked `unclear`; it is not evidence for a correction. Discard any
legacy `mismatch` verdicts after validating their structure and IDs, before
saving notes or sending them to the translator. Differences between speech
and subtitles never trigger a second listen or veto translation.

Like the text client, the listener accepts plain JSON or a single Markdown
code block with an optional `json` label. Remove only the enclosing fence
before parsing. The same coverage and observation checks apply in both cases.
An empty clip, missing IDs, refusal, invalid response or failed request is
not valid coverage. Retry only the affected window, up to three attempts
total, then fail the vertex if coverage is still incomplete.

## 6. Draft, review and publish

The translator and audio listener use Simplified Chinese instructions.
`targetLanguage` controls the language and script of the **subtitles**,
independently of the prompt language. Keep JSON fields, IDs, original
dialogue, series instructions and rule notes unchanged.

**Draft by scene.** Use `llm.translationModel` and structured text output.
Supply the relevant guide entries, episode and scene notes, adjacent source
lines, prior translated boundary lines, and any listener notes. The translator
decides which notes fit the context. Where audio is absent, uncertain or
conflicts with reliable text, use the text. Translate naturally across split
sentences without guessing a subject, relationship or name. Return only
`{id, text, kind}` for writable IDs. Do not insert uncaptioned speech or copy
notes into the subtitles.

Keep source classifications unless both the original-language listener
reports `no_matching_speech` for a dialogue cue and the translator identifies
it as a `sign` from context (for example, two team names above overlapping
commentary). Neither overlap nor an absent observation is enough. Without
the listener, keep source classifications. Store the resolved kind with the
draft; repairs, final text corrections and resume retain it.

For Chinese targets the draft, repair, review and recheck **system
instructions** request one line per cue by default. Do not inherit hard
wrapping from the source. Retain meaningful speaker turns and structured
on-screen text within a cue. Do not merge separate IDs.

**Review the assembled episode.** Give a fresh review pass the source/target
pairs and evidence, not just the draft. Check omissions, reversals, numbers,
speaker changes, recurring phrases, jokes, address changes, unnatural wording,
line breaks and reading speed. Ignoring an audio suggestion is not itself
an error. Without a listener, review the text alone.
Compare recurring terms across the episode, but restrict both issue IDs and
term citations to the current section's `pairs`, including on recheck.
Require one issue at most per ID with a nonempty reason and correction.
Retry an invalid review once with specific feedback, logging the cue range
and validation reason without the model's text. Repair only the affected
IDs with adjacent context. Recheck changed lines and their neighbors once.
Each final finding includes a complete replacement for that cue. Validate
and apply those replacements, including fixes to neighboring lines, without
another model pass. A nonempty recheck is not itself a failure. Check
approved terminology before saving the final draft and publishing suggestions.

Glossary suggestions are advisory. Once the response structure and issues
are valid, discard individual suggestions with invalid fields or unsupported
citations and report the count. They do not invalidate the review or prevent
repairs. Only keep suggestions supported by the source and final translation.

**Enforce structure outside the model.** Validate responses locally even if
the provider offers JSON Schema. Require exactly one nonempty translation per
retained cue, no unknown or duplicate IDs, no markup/control payloads and no
timestamp fields. Check approved forms in their applicable scope. Flag
untranslated prose and overly dense lines for review without rejecting names,
sound effects or legitimate overlaps by a language heuristic alone. A bounded
repair cannot leave unresolved structural errors or binding-term violations.

Render UTF-8 WebVTT or SRT deterministically from the original order and
timestamps. Source line placement takes precedence; otherwise put signs at
`line:5%` in WebVTT. For SubRip, map top placement to `{\an8}`. The model
never writes formatting tags. Escape format syntax, reparse the result, compare cue count,
order, times and text, then atomically finalize the local file. `V3` is the
only terminal vertex. The compiler must mark **both** `S1` and `S2` with
[OutputArtifactMeta](../../src/domains/OutputArtifactMeta.ts) so the job
exports all three files after video validation:

| Artifact | Metadata | Consumer |
| --- | --- | --- |
| `V3` Validated MP4 | `kind: video`, `clientPlayable: true` | Player and video metadata generation |
| `S1` Untranslated English extraction | `kind: subtitle`, `origin: source`, `language: en`, actual format, `clientPlayable: false` | Private archive for future retranslation |
| `S2` Chinese subtitle | `kind: subtitle`, `origin: ai`, `language: zh-Hans`, `format: vtt` or `srt`, text model ID, `clientPlayable: true` | Switchable, replaceable client subtitle |

[VertexRepository](../../src/repository/VertexRepository.ts) selects terminal
and explicitly marked vertices with an output path. The plan determines the
outputs; delivery and replay do not require a fixed file count. Do not mark
`A1` or `R1` for export.
[JobManager](../../src/JobManager/JobManager.ts)
waits for all vertices, and [metadata generation](../../src/JobManager/JobMetadataHelperImpl.ts)
selects the video. Keep [delivery](../../src/JobExecutor.ts) and
[reconciliation](../../src/services/JobReconciliationService.ts) consistent.
The archive preserves the timed source, not the audio. The
[retranslation job](#10-retranslation) uses both the archived script
and the saved video.

## 7. Component contracts and UI flows

`mira-video-manager` owns translation rules, the guide and execution.
`mira-streaming-platform` owns Bangumi and episode identity, the association
between a video and its subtitles, and what players may access. `mira-ui`
uses the core service for both administration and playback. These changes
require a coordinated rollout across the repositories.

### Admin: configure a rule and maintain the guide

Reuse the authenticated `POST /admin/video-process/proxy` in
`mira-streaming-platform` with `{ method, url, body?, params? }` and the
existing `admin_video_process` permission. The paths below are relative to
Video Manager's API server, not the executor.

1. **Bangumi detail → Video processing rules.** In `mira-ui`, extend the
   Agent rule editor's load, create and save paths with an opt-in switch
   (off by default), format and translator's note
   alongside the existing target language and subtitle requirement. Explain
   that requiring subtitles does not enable AI. Round-trip the
   [rule fields](#1-when-to-translate) through `GET /rule/bangumi/:id`,
   `POST /rule` and `PUT /rule/:id`. Keep the manual action editor unchanged.
   Model credentials and listener configuration stay on the server.
2. **Bangumi detail → Translation guide.** Select a target language. A new
   `GET /rule/bangumi/:id/translation-guide/:language` returns
   `{ status: 0, data: { revision, prompt, approvedTerms, suggestions } }`.
   Show pinned terms separately from suggestions, with the source episode
   and cue references. The guide belongs to the Bangumi, not to one rule.
   `PUT` to the same path accepts `{ revision, prompt, approvedTerms, decisions }`;
   each decision has a suggestion ID, `approve`, `correct` or `reject`, and
   a replacement target for a correction. Return the updated guide. Preserve
   validation errors (`400`) and revision conflicts (`409`) through the proxy
   so the editor can retain edits and offer a reload. Changes affect future
   runs; no review step blocks a job.
3. **Job detail.** Show planner replies and the final summary in **AI Planner
   Chat Log**. The `TranslateSubtitle` vertex has its own **AI Translator Chat
   Log**. Show its structured replies by stage, cue range and attempt, including
   review reasons and corrections. Keep the existing vertex progress log and
   token counts separate. Label the edge to `Validate` as wait-only.

### Provider IDs and translation context

* Core adds `bangumi.itemId` to the existing AMQP download task. A single
  unmapped file carries `episode.subItemId` on the task. For mapped files,
  each `fileMapping` entry carries its own `subItemId` and can override
  `bangumiId` and `itemId` when a torrent spans multiple series.
* Download Manager retains the original task as JSON. On completion or
  resend, it matches the original entry by `videoId` and forwards the
  release's `itemId` and `subItemId` on `DownloadMQMessage`. Manual
  reprocessing passes the same IDs via the existing admin action.
* [JobScheduler](../../src/JobScheduler.ts) copies the IDs into the saved
  and queued job. All added fields are optional for older messages.
* The executor uses `@irohalab/mira-sdk-fetch` without credentials for
  `getMainItemById` and `getRelationsOfItem`. The requests run in parallel
  with a shared five-second timeout. No executor-to-core HTTP route or
  shared token is needed. The [missing metadata policy](#identity-and-missing-metadata)
  applies when data is incomplete.

### Completion: keep the file and its role together

Use the `@irohalab/mira-shared` definitions of `OutputArtifactMeta` and
`RemoteFile.artifactMeta` across the producer and consumers. The two storage
paths must deliver the same [outputs selected by the plan](#6-draft-review-and-publish):

* **S3:** `mira-video-manager` sends `VideoManagerMessage` directly to core
  on `video_complete`. Pair each `processedFiles[].fileUri` with that file's
  `artifactMeta`, including on reconciliation.
* **Filesystem:** `mira-download-manager` receives the same processed files
  and forwards `mira-shared`'s `VideoFileCompleteMessage` with optional
  `artifacts?: { filePath: string; artifactMeta: OutputArtifactMeta }[]`.
  Pair each final relative path with its metadata when copying, and publish
  on `video_file_complete` only after all copies succeed. For translated jobs,
  keep only the MP4 in the legacy `filePathList`.

Both handlers in core's `VideoFileCompleteService` use the same role check.
For typed results, require exactly one `kind: video` regardless
of order. Keep it in `VideoFile.filePath` and persist the subtitle locations
and metadata against **that VideoFile**, not the episode: two releases can
have different timings. Save the complete set before marking it downloaded.
Replayed completions replace the same entries rather than appending duplicates.
Preserve the existing single-video behavior for legacy untyped messages.

Keep the source in private storage outside the served filesystem tree or
under a non-public S3 location. Delivery and reconciliation must use that
location. `clientPlayable: false` alone is not access control.

### Playback: core → SDK → `mira-ui`

The existing `GET /episode/{id}` response includes optional
`videoFiles[].subtitleTracks` in the public `VideoFile` schema, the `mira-sdk`
streaming contract and the UI's local type. Example fragment for one release:

```json
{
  "url": "/video/series-1/episode-04.mp4",
  "subtitleTracks": [
    { "language": "zh-Hans", "origin": "ai", "format": "vtt", "url": "/video/series-1/episode-04.zh-Hans.vtt" }
  ]
}
```

Core returns playback URLs only for `kind: subtitle`, `origin: ai`,
`clientPlayable: true` and `vtt` or `srt`. Never return archive paths,
executor URLs or raw storage URIs. The player offers **Off** and a
language label marked **AI** for the active video's tracks. Load WebVTT
with `<track>`; parse SRT into WebVTT in memory for browsers. Serve VTT
as `text/vtt` and allow the player origin to load cross-origin tracks.
On release or episode change, remove old tracks and revoke temporary URLs.
Hide the selector for absent or empty lists, including native burn-in.
If a track fails to load, notify the viewer and keep the video playing.

## 8. Resume, failure and token usage

* Persist the guide snapshot, scene ownership, listener coverage and notes,
  and accepted drafts as private job checkpoints. Key them by job ID and **action ID**:
  [VertexManagerImpl](../../src/JobManager/VertexManagerImpl.ts) recreates
  canceled vertices with new vertex IDs. Match source and track fingerprints,
  provider IDs, guide revision, target, model and prompt versions before reuse. Invalidate
  affected work and its dependents on mismatch. Never reuse a different job's
  partial script as translation memory.
* Propagate cancellation to context requests, ffmpeg and model calls. Discard
  late results and partial files. Keep valid checkpoints on pause; skip
  finished branches on resume. A failed required pass uses the normal vertex
  failure path, with stage, window and affected IDs. No partial publication
  or glossary updates on failure. Keep transient data under job cleanup;
  retain the guide independently of [JobCleaner](../../src/JobManager/JobCleaner.ts).
* Bound request duration, concurrency, retries and repair passes. Account for
  measured translation latency in the existing scheduler's
  `agentExtraJobProcessMinutes`; a rescheduled job is not a same-job resume.
* Log only the existing [LlmUsage](../../src/agent/LlmClient.ts) counts
  (`promptTokens`, `completionTokens`, `totalTokens`) when reported by the
  provider. Keep prompts, dialogue, audio, credentials and provider payloads
  out of progress logs.
* The planner log masks verbatim echoes of private instructions, input paths
  and sampled dialogue on translation-enabled jobs. Store the translator's
  structured replies separately in `translator/<vertexId>.json` under the
  job's log directory. `listen` entries include the exact assistant text
  before removing Markdown fences or parsing JSON, grouped by window,
  cue range and attempt. Do not store requests, audio or raw provider envelopes
  there. The authenticated vertex log stream checks the job, vertex and action
  type before serving replies. Delete the private transcripts on job cleanup.

## 9. Validation and rollout

1. **Contract tests first.** Use fake Mira context, a fake listener and scripted
   text responses. Exercise native Chinese bypass, disabled translation,
   English-only extraction, misleading tags, signs-only and bitmap-only input,
   missing cast, mismatched release IDs, conflicting pins, out-of-order episodes,
   duplicate lines, overlapping ASS events and corrupt responses. Require
   100% retained cue coverage, zero timestamp changes and zero foreign IDs.
2. **Exercise the join and both audio modes.** For conversion and passthrough,
   finish the parents in either order. Verify one child at most per vertex,
   one validation after both parents finish, the same video binding with
   reversed parent order, and exactly the three expected artifacts. Reject
   a second video input. Test missing audio, a non-default Japanese track,
   a dub, offset audio and a scene spanning windows. Require 100% dialogue
   coverage when configured and no `A1` or listener calls otherwise. Test
   window retries, empty notes, conflicting audio, cancellation, resume with
   new vertex IDs and token counts. A failed translation must not start validation,
   publish a partial sidecar or update memory.
3. **Measure translation quality.** On authorized episodes with trusted Chinese
   subtitles, hide that track and any derived memory from all candidates.
   Compare (A) English sliding windows, (B) the contextual text workflow,
   and (C) the same workflow with audio assistance. Hold the text model and
   source cues fixed. Have bilingual reviewers judge randomized outputs against
   the original dialogue; the existing subtitles are a reference, not an
   exact-string answer key. Count major meaning errors per 100 cues, name and
   address inconsistencies, false audio corrections and readability issues.
   Include sparse casts, wordplay, overlapping voices and late revelations.
4. **Verify the contracts.** Round-trip an Agent rule and a guide correction,
   including a stale revision. Test both completion paths with the subtitle
   first, replay the message, and verify one playable track, no public source
   and the correct MP4. Switch between releases with different tracks and a
   legacy video without any. Exercise both VTT and SRT in the browser.
5. **Enable deliberately.** Deploy shared types and both completion consumers
   before enabling multi-file output. Roll out the player and admin controls
   before opting rules in. Benchmark a low-cost listener first. Compare
   quality gains, latency, retries and token counts before selecting a
   deployment model. Require structural checks and a demonstrated reduction
   in translation errors before wider rollout. Review existing rules
   with the previously inert `allowAiTranslation` flag before enabling paid work.

## 10. Retranslation

Replace one published AI subtitle for one VideoFile, using the current rule
and translation guide. Keep the existing track playable until its replacement
is published. The original download is not required. This flow targets S3
storage and requires an audio listener.

### Admin UI (`mira-ui`)

* Add a separate **Retranslate subtitles** button beside **Re-process** in
  the VideoFile detail panel. **Re-process**, **Re-process All** and Download
  Manager's resend retain their existing behavior. Neither manual conversion
  graphs nor the AI conversion planner receive the archived subtitle.
* For a saved, downloaded VideoFile, show the action when the admin response
  identifies a replaceable AI track and a private source. Show the target
  language in the confirmation. If there are several AI tracks, identify the
  one to replace; the selection cannot override the rule's target.
  Explain that this runs AI translation again using the saved audio and the
  latest guide, without changing the video. No new rule editor or bulk action.
* Disable repeat submission while the request is pending. Report **Retranslation
  requested** only after the server accepts it, not **Subtitle replaced**.
  Refresh the linked job for the selected VideoFile and surface request or
  job failures. Label the job **Retranslation** in the list and detail view.
  Show the two vertices and the existing private **AI Translator Chat Log**
  on the translator. Neither render nor subscribe to the planner log.

### Request and rule selection (`mira-streaming-platform`, `mira-shared`, `mira-video-manager`)

1. Expose only `retranslatableLanguages` in the admin VideoFile response,
   not the hidden `subtitleFiles` array. The admin endpoint
   `POST /admin/video-process/video-file/:id/retranslate` accepts only
   `{ "language": "zh-Hans" }` (use the existing track's language). It
   requires `admin_video_process` and returns `202` with `requestId` to
   match the queued job. Resolve the saved video,
   private source and current AI track from the same VideoFile on the server.
   Reject missing or ambiguous inputs. Never accept storage paths from the UI.
2. Send an explicit `operation: 'retranslate'` request to the scheduler via
   the existing download-message exchange and routing key, without asking
   Download Manager to resend anything. Carry the saved MP4 in `videoFile`,
   the private original script and its language/format in `otherFiles[0]`,
   `targetSubtitleLanguage`, `bangumiId`, `videoId` and available provider
   `itemId`/`subItemId`. Only this operation supplies the archived script.
   Keep private storage locations out of browser-facing job responses and logs.
3. [JobScheduler](../../src/JobScheduler.ts) uses the existing rule precedence:
   a VideoFile rule overrides Bangumi rules, otherwise use the first matching
   Bangumi rule by priority. Require an Agent rule with `allowAiTranslation`
   and the same target language. Take the output format and translator's note
   from that rule. The explicit request replaces an existing translation;
   it does not need `[force-ai-translation]`. Report an ineligible rule as a
   failure, never fall back to conversion, metadata processing or another rule.
4. Persist the operation on the [JobMessage](../../src/domains/JobMessage.ts).
   Use `NORMAL_JOB` and the existing normal executor queue. Keep `useAgent`
   and the authorized rule configuration for translation, but distinguish
   retranslation from conversion planning. Missing operation means unchanged
   legacy behavior.

### Fixed execution graph (`mira-video-manager`)

```text
Saved MP4 --------> [Extract audio] ----> [Translate subtitle] ---> New VTT/SRT
                                                   ^
Archived timed script (downloaded input) -----------+
```

* In [JobManager](../../src/JobManager/JobManager.ts), recognize retranslation
  before deciding whether to plan or create vertices. Reuse `prepareFiles`
  for both downloads. Probe the saved MP4 for duration and use
  [selectListeningTrack](../../src/agent/translation/SubtitlePolicy.ts) for
  the audio index and timing offset. Do not reuse stream indexes from the
  original download. Fail if the listener or a usable audio track is missing;
  do not silently switch to text-only translation.
* Construct and persist the fixed action map once, then use the existing
  vertex creation and resume paths. Exactly two vertices: audio extraction
  and terminal translation. No planner, conversion dry-run, subtitle extraction,
  conversion or video validation vertex. The audio is temporary, not an output
  artifact. No changes to manual rule permissions or the conversion compiler.
* [TranslateSubtitleProcessor](../../src/processors/TranslateSubtitleProcessor.ts)
  accepts the downloaded private source directly **only for retranslation**.
  Verify its role, format and language; keep normal translation's extraction
  bindings intact. Reuse the audio listener, provider context, latest guide,
  review, subtitle integrity checks, checkpoints and cancellation behavior.
* Once both vertices finish, skip video metadata generation for this operation
  only. Finish the job without thumbnails or keyframes. Keep normal completion
  checks for all other jobs.

### Result delivery and replacement

Use a separate completion method in [JobExecutor](../../src/JobExecutor.ts).
Upload only the new playable sidecar under a new object key. After upload,
publish on `VIDEO_MANAGER_EXCHANGE` with routing key and queue
`subtitle_complete`. Define the contract in `mira-shared`:

```ts
interface SubtitleCompleteMessage extends MQMessage {
    bangumiId: string;
    videoId: string;
    subtitle: RemoteFile;
}
```

`subtitle.fileUri` is the new storage URI. `subtitle.artifactMeta` carries
`kind: 'subtitle'`, `origin: 'ai'`, `clientPlayable: true`, language, format
and model. Do not send the source, MP4 or video metadata. Preserve translation
suggestion publication after successful notification. Reconciliation must
replay the subtitle message from the uploaded artifact without requiring video
metadata or displacing a full video job from video reconciliation. Pass
`operation: "retranslate"` with `videoFileIds` to `POST /job/reconcile`
to replay the latest retranslation per language, not a video completion.

In `mira-streaming-platform`, keep three handlers in `VideoFileCompleteService`:

* `onVideoFileComplete` parses Download Manager's filesystem result.
* `onVideoCompleted` parses Video Manager's S3 video result. Neither video
  handler calls the other. Share only the common video and episode updates
  in a private method after each handler resolves its own input.
* `onSubtitleCompleted` handles `subtitle_complete` independently. Check the
  URI and playable AI metadata, look up the completed VideoFile by `videoId`
  and `bangumiId`, and replace only the existing AI entry for that language
  in `subtitleFiles`, including its metadata. **Last received result wins.**
  Repeated delivery replaces the same entry, never appends a duplicate.
  Do not require an expected previous URL or rank jobs by creation time.

Preserve the private source, other languages, video URL, metadata, images,
VideoFile and episode statuses, and episode update time. No public playback
API change or player change is needed. The next episode fetch
returns the replacement through the existing `subtitleTracks` projection.

### Retiring a replaced AI subtitle

In the same transaction as the replacement, queue the displaced AI subtitle
URI in `pending_subtitle_deletion` for deletion seven days later. Identical
URLs do not schedule a deletion. If a restored track is replaced again, its
grace period starts over. This is measured from replacement, not upload.

The streaming platform's `SubtitleCleanupService` claims due rows one at a
time with `FOR UPDATE SKIP LOCKED`. Delete only subtitle objects in the
configured video bucket. Check all VideoFiles, including every subtitle
language and source, before deleting. A live reference cancels the deletion;
storage failures leave the entry queued for retry. The source archive and
other tracks are never cleanup targets.

### Acceptance checks

* Verify only the new button submits retranslation. Check file-specific rule
  precedence, disabled translation, target mismatch and missing archives.
  Existing reprocessing must not fetch an archived script.
* Assert exactly two vertices, listener input from the saved video, no planner
  call or video metadata work, one subtitle upload and one `subtitle_complete`
  notification. Failed or canceled translation must leave playback untouched.
* Exercise both existing video handlers, subtitle-only replay and two results
  for the same language received in reverse job order. Verify the last result
  is visible, other tracks and video/episode fields are unchanged, and no
  private source URI reaches the UI.
* Check the seven-day boundary, duplicate delivery, reactivation, shared
  references, rollback, concurrent cleanup and retries after storage errors.
