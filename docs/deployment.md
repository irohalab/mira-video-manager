# Video processing deployment and operations

For service operators. See the [README](../README.md#deployment) for process
roles and base configuration. The [rule guide](./rule-guide.md) covers the
controls available to administrators.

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

### Models and timeouts

- **Normal executor:** Planning and text translation share `LLM_API_BASE_URL`
  and `LLM_API_KEY`. Translation uses `LLM_TRANSLATION_MODEL`, then
  `llm.translationModel`, then the configured planning model
  (`LLM_PLANNING_MODEL` / `llm.planningModel`, default `gpt-6-luna`).
  The [runtime image](../Dockerfile)
  includes FFmpeg, ffprobe, CJK fonts and `unrar`.
- **Optional audio comparison:** Set `LLM_LISTENER_MODEL` to check every
  dialogue scene using short WAV clips. By default it uses the text endpoint.
  For a separate OpenAI-compatible endpoint, set `LLM_LISTENER_API_BASE_URL`
  and its own `LLM_LISTENER_API_KEY`. Leave all listener settings unset for
  text-only translation. Once configured, incomplete checks fail the job
  after retries rather than silently skipping audio.
- **Scheduler:** Set `llm.agentExtraJobProcessMinutes` to accommodate observed
  planning and translation latency. A paused job can reuse matching private
  checkpoints on resume; a rescheduled job starts fresh.

### Translation logs

The executor writes translator replies under `jobLogPath/<jobId>/translator/`.
These files contain translations and review comments. Keep the log volume
private. The API server needs read access as the same filesystem user as the
executor (directory mode `0700`, file mode `0600`). Job cleanup removes the
transcripts. Older jobs without recorded replies cannot be reconstructed.

### Optional Bangumi context

Set `MIRA_BANGUMI_PROVIDER_API_BASE_URL` on normal executors or configure
`BangumiProviderAPIBaseUrl` in their YAML. Use the Bangumi provider's API
base URL, including any deployment path prefix but not `/public`. The Mira
SDK reads the public item and relation endpoints without credentials.
Executors do not need a route to the streaming platform for this lookup.

Deploy the [provider ID message changes](./design/llm-subtitle-translation-agent.md#provider-ids-and-translation-context)
in the streaming platform, Download Manager and Video Manager. Older messages
without `itemId` still work. If the provider is not configured or unavailable,
translation continues with the guide, mapped episode number and episode evidence.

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
