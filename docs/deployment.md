# Video processing deployment and operations

For service operators. See the [README](../README.md#deployment) for process
roles and base configuration. The [rule guide](./rule-guide.md) covers the
controls available to administrators.

## Scrub-bar previews

New jobs generate 10x10 JPEG sheets with one preview every two seconds.
Each preview is 72 pixels high (128x72 for 16:9). The player reads the frame
dimensions from each video's metadata, so existing sheets remain compatible.
To resize existing S3 sheets without reprocessing videos, use the
`--resizeKeyframes` tool in `mira-streaming-platform`.

## Before enabling AI subtitle translation

1. Review existing Agent rules for `allowAiTranslation: true`. This previously
   inactive flag now authorizes model calls. Keep it off until the services
   and private storage below are ready.
2. Apply [Video Manager's guide and vertex migration](../src/migrations/Migration20261226170000.ts)
   and the `mira-streaming-platform` migration `Migration20261226160000`
   (`video_file.subtitle_files`).
3. Deploy the [completion consumers and player](./design/llm-subtitle-translation-agent.md#7-component-contracts-and-ui-flows)
   before enabling multi-file output. Core must select the video by artifact
   type, not file order. For filesystem delivery, Download Manager must retain
   artifact metadata when renaming files.
4. Keep the Video Manager API and executor file-transfer endpoint private.
   Route admin requests through core's authenticated video-processing proxy.
   Verify that a test release exposes the MP4 and translated track to viewers,
   but not the source script.

### Storage and playback

Translated jobs produce a validated MP4, a playable AI subtitle, and a private
copy of the untranslated script. `clientPlayable: false` is not access control.

| Storage | Required configuration |
| --- | --- |
| S3 | Set `MIRA_SUBTITLE_ARCHIVE_BUCKET` to the same private bucket name on normal executors and API servers. Keep public access blocked. The API server needs object-existence checks for reconciliation. |
| Filesystem | Set `MIRA_SUBTITLE_ARCHIVE_DIR` on Download Manager to an absolute, private directory outside the served download tree. |

**Every normal S3 executor** checks the archive before accepting jobs, even
if no current rule requests translation. Use a bucket name, not an `s3://`
URI or prefix. A missing or invalid name, or reuse of the video or image
bucket, stops startup. Filesystem and `META_MODE` executors skip this check.

The executor calls `HeadBucket` (`s3:ListBucket`) and creates the bucket on
`404` using the storage provider's private defaults. Grant `s3:CreateBucket`
for automatic creation and `s3:PutObject` for source subtitles. Access errors
and creation failures stop startup. The executor does not change or verify
existing access policies.

For both modes, serve WebVTT as `text/vtt` and allow the player origin to load
subtitle files. Confirm that switching releases also switches subtitle tracks.

### Retranslation

Deploy the updated scheduler, all normal executors and Video Manager API
before enabling the streaming-platform endpoint and UI. An older scheduler
or executor can mistake a retranslation request for a full conversion.
Retranslation requires S3, `s3:GetObject` on both the saved video and private
source script, and a configured listener. Apply `mira-streaming-platform`
migration `Migration20270101200216` before deploying the updated completion
handler. It adds the durable `pending_subtitle_deletion` queue. Allow the
streaming platform to use `s3:DeleteObject` for replaced `.vtt` and `.srt`
objects in the configured public video bucket, not the private archive.
Cleanup runs at startup and hourly, processing up to 100 due entries per run
after a seven-day grace period. No bucket-wide expiration rule is needed.

Core consumes `subtitle_complete` on the video manager
exchange. After an upload with a missed notification, use `POST /job/reconcile`
with `{"operation":"retranslate","videoFileIds":["<video-id>"]}` through the
admin proxy. Omitting `operation` replays video completions instead.

### Models and timeouts

Normal executors read the effective model and provider settings once at
startup. Restart the executor after changing them. Invalid API base URLs,
embedded credentials or incomplete listener settings stop startup before
jobs are accepted. Scheduler, API and metadata-only processes do not run
these checks.

- **Normal executor:** Planning and text translation share `LLM_API_BASE_URL`
  and `LLM_API_KEY`. Translation uses `LLM_TRANSLATION_MODEL`, then
  `llm.translationModel`, then the configured planning model
  (`LLM_PLANNING_MODEL` / `llm.planningModel`, default `gpt-6-luna`).
  `llm.requestTimeoutMs` defaults to 60,000 ms per HTTP attempt. The overall
  planning and translation-stage time limits still apply. The [runtime image](../Dockerfile)
  includes FFmpeg, ffprobe, CJK fonts and `unrar`.
- **Optional audio reference:** Set `LLM_LISTENER_MODEL` to listen to every
  dialogue scene using short WAV clips. The listener suggests linguistic and
  cultural details, not corrections to the source. Differences from the
  subtitles do not fail a job. By default it uses the text endpoint.
  For a separate OpenAI-compatible endpoint, set `LLM_LISTENER_API_BASE_URL`
  and its own `LLM_LISTENER_API_KEY`. Both shared and separate listener
  endpoints require HTTPS except on loopback. Leave all listener settings unset for
  text-only translation. Once configured, incomplete dialogue coverage fails
  the job after retries rather than silently skipping audio.
- **Scheduler:** Set `llm.agentExtraJobProcessMinutes` to accommodate observed
  planning and translation latency. A paused job can reuse matching private
  checkpoints on resume; a rescheduled job starts fresh.

### Diagnosing listener failures

Open **TranslateSubtitle → Vertex Log**. Each failed attempt shows the window,
time range, cue count, elapsed time and reason. For HTTP requests, it also
shows the sanitized route, model, whether an API key was configured, and
request size in bytes. A successful attempt logs the number of notes. Zero
notes is valid: `checkedIds` records which cues the model listened to, not
whether it had anything to add. Each ID must also have one `speechEvidence`
entry (`matching_speech`, `no_matching_speech`, or `uncertain`).
After three failed attempts the job error
includes the last failure. Cancellation stops retries.

- For a non-Azure host, `https://host` sends `POST /chat/completions`.
  Use `https://host/v1` if the provider expects `/v1/chat/completions`.
  A `404` can also mean the served model ID is wrong. Check the exact ID
  from the provider; `model_not_found` identifies a recognized model error.
- For `401` or `403`, check listener credentials and permissions. A separate
  listener base URL never inherits the text provider's key.
- For `413`, compare `requestBytes` (including base64 audio) with upload
  limits at both the proxy and provider. A `200` with invalid JSON or
  incomplete `checkedIds` or `speechEvidence` means the listener did not
  return a usable response.
- In **TranslateSubtitle → AI Translator Chat Log**,
  open the **Listen** entry for the window and attempt. The executor records
  `choices[0].message.content` as `response.content` before parsing, including
  malformed replies. A single Markdown code fence around the JSON is accepted
  and remains visible in the log. This is private subtitle material, not part
  of the progress log. The request, audio and HTTP response envelope are not saved.

### Translation logs

The executor writes translator replies under `jobLogPath/<jobId>/translator/`.
These files contain translations and review comments. Keep the log volume
private. The API server needs read access as the same filesystem user as the
executor (directory mode `0700`, file mode `0600`). Job cleanup removes the
transcripts. Older jobs without recorded replies cannot be reconstructed.

### Optional Bangumi context

The repository [config.yml](../config.yml) sets `BangumiProviderAPIBaseUrl`
to `http://box.moe:8080/api`. Set it to your deployment's provider base or
override it with `MIRA_BANGUMI_PROVIDER_API_BASE_URL` on normal executors.
Include any deployment path prefix but not `/public`, a query or a fragment. The Mira
SDK reads the public item and relation endpoints without credentials.
Executors do not need a route to the streaming platform for this lookup.

Deploy the [provider ID message changes](./design/llm-subtitle-translation-agent.md#provider-ids-and-translation-context)
in the streaming platform, Download Manager and Video Manager. Older messages
without `itemId` still work. The vertex log distinguishes an unconfigured
provider from a missing or invalid job `itemId`. In either case translation
continues with the guide, mapped episode number and episode evidence.

## Rule processing reference

- **Condition checks:** [JobScheduler](../src/JobScheduler.ts) downloads a
  temporary video only for conditions using `video_container`, `video_stream`
  or `audio_stream`. It reuses the file across checks for the same message
  and removes it after selection. The [condition parser](../src/utils/ConditionParser.ts)
  exposes [container](../src/utils/Runtime/MediaContainer.ts),
  [video](../src/utils/Runtime/VideoStream.ts) and [audio](../src/utils/Runtime/AudioStream.ts)
  fields from `ffprobe -show_format -show_streams`.
- **Agent jobs:** An [Agent rule](./design/llm-subtitle-translation-agent.md#1-when-to-translate)
  stores `actions: null` and an `agentConfig` object. The scheduler dispatches
  a `NORMAL_JOB`. The executor downloads the media, checks the plan with a
  five-second FFmpeg dry-run and persists the graph. The dry-run uses placeholder
  text without calling the translator, listener or Bangumi provider.
- **Execution:** Conversion and translation run in parallel. The final
  [video validator](./design/llm-subtitle-translation-agent.md#2-parallel-branches-one-final-validator)
  waits for both branches, including for MP4 passthrough. Missing required
  streams produce `MISSING_REQUIRED_STREAM`; a failed translation prevents
  publication.
- **Technical references:** See the [profile reference](../src/processors/profiles/README.md)
  for FFmpeg settings, [StructuredProfile](../src/processors/profiles/StructuredProfile.ts)
  for the `structured` profile's `profileExtraData` schema, and the
  [guide API contract](./design/llm-subtitle-translation-agent.md#admin-configure-a-rule-and-maintain-the-guide)
  for revision checks and suggestion decisions.
