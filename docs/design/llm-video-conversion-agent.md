# LLM Video Conversion Agent Design

## 1. Overview & Design Goals

This document defines the architecture for an LLM-powered **Video Conversion Agent** in `mira-video-manager` that dynamically plans and executes video/subtitle processing pipelines after a `DownloadMQMessage` arrives.

### Goals

1. **Explicit Agent-mode rules & dynamic planning on `JobExecutor`**: Add an explicit `useAgent: boolean` column (plus `agentConfig`) on [VideoProcessRule](../../src/entity/VideoProcessRule.ts) rather than inferring Agent mode from an empty `actions` map. When `DownloadMQMessage` matches a rule with `useAgent = true`, [JobScheduler](../../src/JobScheduler.ts) dispatches a `NORMAL_JOB` to [JobExecutor](../../src/JobExecutor.ts), where the Agent inspects the downloaded files and generates a concrete [ActionMap](../../src/domains/ActionMap.ts).
2. **Multi-output & external `.srt` / `.vtt` client subtitles**: Support multiple disconnected subgraphs and multiple exported outputs in a single job. Emit AI-translated subtitles exclusively as **separate external SubRip (`.srt`) or WebVTT (`.vtt`) files** alongside the converted `.mp4` rather than burning them into the video stream or serving `.ass` to clients. Standardizing on `.srt` / `.vtt` avoids C-based `libass` integration and custom font delivery across Web, mobile, and TV clients while keeping AI translations replaceable after the original torrent files are cleaned up.
3. **Preserve source subtitle artifacts**: Retain the extracted untranslated source subtitle alongside AI-translated `.srt` / `.vtt` outputs so future re-translation jobs do not depend on the deleted source video.
4. **Post-conversion validation via `LocalVideoValidateProcessor` in `NORMAL_JOB`**: Enable [LocalVideoValidateProcessor](../../src/processors/LocalVideoValidateProcessor.ts) (`ActionType.Validate`) inside `NORMAL_JOB` executors so AI-planned pipelines run a deterministic full-output playability validation step before metadata generation and S3 upload (and can also validate already-playable passthrough MP4s alongside subtitle translation subgraphs).
5. **Overcome static profile limits without shell access**: Handle complex media layouts (multi-track MKVs, archive subtitles, embedded bitmap PGS/VobSub tracks via [ImageSubtitleProfile](../../src/processors/profiles/ImageSubtitleProfile.ts), 10-bit/HDR sources, and optional AI subtitle translation) by extending the Action Graph and processor layer—**never** granting the LLM raw `bash`/shell execution.

### Non-Goals

- Running LLM calls inside [JobScheduler](../../src/JobScheduler.ts)'s RabbitMQ consumer path.
- Client-side `.ass` / `.ssa` rendering or shipping custom font bundles to frontend/mobile players.
- Giving the Agent shell (`bash`) access or unrestricted filesystem/network access on `JobExecutor`.
- Replacing [VertexManagerImpl](../../src/JobManager/VertexManagerImpl.ts) with an external workflow/agent graph runtime.

---

## 2. End-to-End Architecture & Process Boundaries

`mira-video-manager` separates responsibilities across `START_AS=JOB_SCHEDULER`, `START_AS=JOB_EXECUTOR`, and `START_AS=API_SERVER`:

```mermaid
sequenceDiagram
    participant MQ as RabbitMQ
    participant JS as JobScheduler
    participant JE as JobExecutor / JobManager
    participant Agent as ConversionPlanningAgent
    participant VM as VertexManagerImpl
    participant S3 as S3 / Filesystem

    MQ->>JS: DownloadMQMessage
    JS->>JS: Match VideoProcessRule (condition)
    JS->>MQ: Publish JobMessage (useAgent=true, actions=null, agentConfig)
    MQ->>JE: Consume JobMessage (NORMAL_JOB_KEY)
    JE->>JE: prepareFiles() (download videoFile + otherFiles)
    JE->>Agent: plan(localFiles, agentConfig)
    Agent->>Agent: Inspect media + compile ActionMap (+ post-Validate) + 5s dry-run
    Agent-->>JE: Validated ActionMap
    JE->>JE: Persist job.actionMap & createAllVertices(job)
    JE->>VM: start(job, logPath)
    VM-->>JE: TERMINAL_VERTEX_FINISHED (Convert -> Validate + Subtitle subgraphs done)
    JE->>JE: processMetaData() (validated video output)
    JE->>S3: Upload video + source/translated subtitles + thumbnails
    JE->>MQ: Publish VideoManagerMessage
```

### Explicit Rule Mode & Key Lifecycle Adjustments

1. **Explicit `useAgent` Column on [VideoProcessRule](../../src/entity/VideoProcessRule.ts) & [RuleController](../../src/api-service/controller/RuleController.ts)**:
   - Do **not** infer Agent mode from whether `rule.actions` is empty or `null`—an empty `actions` payload on a manual rule is a client validation error (`400 Bad Request`), and overloading it makes rule intent ambiguous in the database, API, and UI.
   - Add an explicit `@Property({ columnType: 'boolean', default: false }) public useAgent: boolean = false;` column and a nullable `agentConfig` (`jsonb`) column on `VideoProcessRule` (making `actions` nullable at the DB level):
     - `useAgent === false` (default): [RuleController](../../src/api-service/controller/RuleController.ts) requires a non-empty `actions` `ActionMap` and validates `extractorId` as today.
     - `useAgent === true`: `RuleController` validates `agentConfig` (e.g., natural-language `requirement`, target subtitle language, translation policy) and sets `rule.actions = null`.
2. **[JobScheduler.onDownloadMessage](../../src/JobScheduler.ts)**:
   - Evaluates `rule.condition` as usual (see [rule-guide.md](../rule-guide.md)).
   - When `appliedRule.useAgent === true`, `dispatchJob` sets `jobMessage.useAgent = true`, `jobMessage.agentConfig = appliedRule.agentConfig`, and `jobMessage.actions = null` (`Job.actionMap` is also `nullable: true` while awaiting planning), then publishes to `NORMAL_JOB_KEY` (`EXEC_MODE=META_MODE` remains strictly for unmatched-rule validation jobs).
   - `maxJobProcessTime` in `doCheckJobStatus` should account for LLM planning + optional subtitle translation latency so active jobs are not prematurely canceled and rescheduled.
3. **[JobManager.start](../../src/JobManager/JobManager.ts) Ordering**:
   - Static rules (`!jobMessage.useAgent`) keep the existing order: create vertices before `prepareFiles()`.
   - Agent rules on initial execution (`jobMessage.useAgent && !this._job.actionMap`) run `prepareFiles(this._job.jobMessage)` **first** so `videoFile` and `otherFiles` exist on local disk, invoke `ConversionPlanningAgent` to produce `this._job.actionMap`, persist `this._job` to PostgreSQL, and **then** call `this._vm.createAllVertices(this._job)` followed by `this._vm.start(this._job, this._logPath)`.
   - On pause/resume (`resume === true`, where `this._job.actionMap` is already populated), `JobManager.start` skips the Planning Agent and calls `recreateCanceledVertices(this._job)` directly.

---

## 3. LLM API Abstraction Strategy

### Runtime Constraints

- [Dockerfile](../../Dockerfile) and [tsconfig.json](../../tsconfig.json) use Node.js with InversifyJS decorators.

### Thin Internal `LlmClient` Port

Conversion planning and subtitle translation only require three LLM primitives: **multi-turn chat**, **tool calling**, and **structured JSON Schema output**. Bind a narrow interface in InversifyJS rather than coupling domain logic to a vendor SDK:

```ts
export interface LlmClient {
    chatWithTools(request: {
        model?: string;
        systemPrompt: string;
        messages: LlmMessage[];
        tools: LlmToolDefinition[];
        temperature?: number;
        signal?: AbortSignal;
    }): Promise<LlmTurnResult>;

    generateStructured<T>(request: {
        model?: string;
        systemPrompt: string;
        prompt: string;
        jsonSchema: Record<string, unknown>;
        signal?: AbortSignal;
    }): Promise<T>;
}
```

### Provider Adapter Options

| Option | Implementation | Fit for `mira-video-manager` |
| :--- | :--- | :--- |
| **1. Thin Native / OpenAI-Compatible Adapters** *(Recommended)* | Implement `OpenAiCompatibleClient` over `axios` or Node `fetch` (supports OpenAI, Gemini OpenAI endpoint, DeepSeek, Qwen, local Ollama/vLLM, OpenRouter, or self-hosted LiteLLM proxy) plus an optional `AnthropicClient` (~100 LOC). | **Best fit.** Minimal dependencies, full control over `AbortSignal` on job cancel/pause, and supports separate model selection for planning vs. bulk subtitle translation. |
| **2. Vercel AI SDK (`ai` + `@ai-sdk/*`)** | Unified TypeScript SDK for tool loops and structured output across providers. | Viable alternative now that Node 24 + `nodenext` ESM resolution are enabled, if first-party provider packages are preferred over a thin adapter. |
| **3. Heavy Agent Frameworks (LangChain / LangGraph)** | Framework-managed chains, agents, and graph state machines. | **Not recommended.** Overlaps with [VertexManagerImpl](../../src/JobManager/VertexManagerImpl.ts) and adds unnecessary dependency weight. |

Configure model slots and wire protocol in `config.yml`:
- `llm.planningModel`: Reasoning/tool-use model invoked once per job for ~3–6 tool turns (defaults to `gpt-6-luna`).
- `llm.translationModel`: Fast, cost-effective model with strong CJK translation quality (defaults to `gpt-6-luna` or `DeepSeek-V4.1-Flash-1017`).
- `llm.wireApi`: `'auto'` (default), `'responses'`, or `'chat_completions'` — automatically routes GPT-5/GPT-6/o-series models (such as `gpt-6-luna` on Microsoft Foundry / Azure OpenAI) to `POST /responses` with stateless encrypted reasoning replay (`include: ['reasoning.encrypted_content']`), and routes DeepSeek (`DeepSeek-V4.1-Flash-1017`, `deepseek-chat`) and other OpenAI-compatible models to `POST /chat/completions` (preserving `reasoning_content` across multi-turn tool calls).
- `llm.reasoningEffort`: Optional effort level (`'none' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'`, defaulting to `'low'` on GPT-6/5 Responses API).

---

## 4. Why Keep the Action Graph Instead of Shell Access?

Multi-step workflows (e.g., extracting an MKV subtitle track, translating it into `.srt`/`.vtt`, or burning native styled `.ass` subtitles into video) **should be modeled as vertices in [ActionMap](../../src/domains/ActionMap.ts)**, where each vertex executes one operation and produces one output path.

### Why Shell Access (`bash`) on `JobExecutor` Is Rejected

1. **Prompt Injection $\rightarrow$ RCE**: Subtitle tracks, torrent filenames, and MKV track titles come from untrusted external sources. Because subtitle inspection/translation feeds untrusted text directly into LLM context, giving the Agent shell access exposes `JobExecutor` (which holds PostgreSQL, RabbitMQ, and S3 credentials) to prompt-injected command execution.
2. **Vertex-Granular Pause, Cancel & Resume**: In [VertexManagerImpl](../../src/JobManager/VertexManagerImpl.ts), each `Vertex` tracks status (`Pending`, `Running`, `Finished`, `Canceled`, `Error`). If a 25-minute video encode is paused/canceled after AI subtitle translation has already finished, `recreateCanceledVertices` keeps the finished translation vertex intact on resume instead of paying LLM cost again.
3. **Observability & Resource Control**: Per-vertex JSON logs (`vertex-<id>.json`), Socket.IO log streaming, and [VertexManagerImpl](../../src/JobManager/VertexManagerImpl.ts)'s `MAX_CONCURRENT_CPU_VERTICES = 1` throttle only work when steps execute as graph vertices.
4. **Decoupling Planning from Long Encodes**: Keeping an LLM tool session open across a 30-minute `ffmpeg` encode risks HTTP/context timeouts. Producing a declarative `ActionMap` finishes LLM planning in seconds and hands deterministic execution to `VertexManagerImpl`.

---

## 5. Action Graph Topologies & Multi-Output Design

### Why Client-Rendered Subtitles Standardize on `.srt` / `.vtt`

Frontend web players, mobile apps (iOS/Android), and TV clients lack native `.ass` / `.ssa` support:
- `libass` is a C library that requires WASM/native bindings and custom overlay integration per client framework.
- `.ass` tracks depend on exact font files (often tens of megabytes of CJK fonts muxed into MKV attachments), creating font packaging, licensing, bandwidth, and rendering headaches on clients.
- Commercial streaming services standardize on plain timed-text formats (**SubRip `.srt` or WebVTT `.vtt`**), which Web `<track>` elements, HLS/DASH players, iOS AVPlayer, and Android ExoPlayer/Media3 support natively or with trivial parsers and system fonts.

Accordingly:
- **Source subtitles (embedded in MKV/MP4 or external in `otherFiles`/archives) are always burned into the `.mp4` video stream** on `JobExecutor` (preferred language order by default: **Simplified Chinese > Traditional Chinese**).
- **External subtitle output (`.srt` or `.vtt`) is reserved exclusively for AI-translated subtitles (`origin: 'ai'`, Phase 2)**—triggered only when no Chinese subtitle is available or when explicitly requested via rule prompt.
- **No font packs are exported to clients.** Font handling remains strictly internal to `JobExecutor` when burning native `.ass` subtitles into video.

### Topology A: Disconnected Subgraphs (Phase 2 AI-Translated Subtitles Only)

When AI translation is invoked in Phase 2 (because no Chinese subtitle exists or the rule prompt explicitly requests AI translation), the Agent emits **two independent subgraphs** in the same `ActionMap` so video conversion/validation and AI subtitle translation run concurrently:

```text
Subgraph 1 (Video — Convert + Post-Validate, or Standalone Validate if already playable):
  [V1: Extract (VideoFile, KeepContainer)] ──► [V2: Convert] ──► [V3: Validate] ──► video output (.mp4)
  (or simply: [V1: Validate] ──► video output (.mp4) when source is already playable MP4 with 0 subtitle streams)

Subgraph 2 (AI-Translated External Subtitles — Phase 2):
  [S1: Extract (Subtitle -> ja.ass / ja.srt)] ──► [S2: TranslateSubtitle (ja.* -> zh-Hans.vtt / .srt)]
        └──► archived artifact (source)                 └──► client subtitle artifact (ai, .vtt/.srt only)
```

- If the source MKV already contains playable 8-bit `yuv420p` H.264 + AAC, `V2` uses `container_only` (`-c:v copy -c:a copy`) and finishes in seconds before `[V3: Validate]` verifies playability and streamability on the full output.
- If the source file is already a playable, streamable MP4 with `subtitleStreamCount === 0`, Subgraph 1 collapses to a single `[V1: Validate]` vertex inside the `NORMAL_JOB`.
- [VertexManagerImpl](../../src/JobManager/VertexManagerImpl.ts) runs `S1 -> S2` (I/O + LLM network bound) in parallel with Subgraph 1.

### Topology B: Fan-In Hardsub DAG (Default for All Source Subtitles)

Whenever the source release already includes Chinese (or requested target-language) subtitles—whether embedded `.ass`/`.ssa`/`.srt`/`mov_text` (including softsub MP4s), external subtitle files in `otherFiles`/`.rar`, or embedded bitmap tracks (PGS, VobSub, DVB)—branches fan into a server-side `Convert` vertex followed by post-validation:

```text
Text `.ass` Hardsub:
  [V1: Extract (VideoFile, KeepContainer)] ───────────────┐
  [F1: Extract (FontAttachments -> job fonts dir, opt.)] ─┼──► [C1: Convert (default / video_only)] ──► [V2: Validate] ──► (.mp4)
  [S1: Extract (Target-Language .ass Subtitle)] ──────────┘

Embedded Bitmap Subtitle Hardsub (ImageSubtitleProfile):
  [V1: Extract (VideoFile, KeepContainer)] ───────────────┐
  [A1: Extract (External Audio, optional)] ───────────────┴──► [C1: Convert (image_subtitle)] ────────► [V2: Validate] ──► (.mp4)
```

- Notice that [ImageSubtitleProfile](../../src/processors/profiles/ImageSubtitleProfile.ts) (`profile: 'image_subtitle'`) selects and overlays the embedded bitmap subtitle stream (`hdmv_pgs_subtitle`, `dvd_subtitle`, `dvb_subtitle`, `xsub`) **directly from the input video container** using `overlay=eof_action=pass` (plus automatic scaling when subtitle and video dimensions differ, and automatic AAC copy vs. encode)—so **no separate `Subtitle` extract vertex is needed** for embedded bitmap subtitles.

> **Note on MKV Font Attachments**: Font attachments are strictly a **server-side burn-in concern** in Topology B. Extracting `.ass` out of an MKV detaches it from fonts muxed inside the MKV's `attachments` streams, so `JobExecutor` can extract attached `.ttf`/`.otf` files into a job-local temp directory passed to `ffmpeg`'s `fontsdir` during `Convert` (and deleted afterwards by [JobCleaner](../../src/JobManager/JobCleaner.ts)). Fonts are never uploaded as job outputs.

### Preserving Non-Terminal Source Subtitles (`outputArtifact`)

Relying solely on [VertexRepository.getOutputVertices](../../src/repository/VertexRepository.ts) (`downstreamVertexIds.length === 0`) to decide which files survive job completion has a flaw in Topology A: `S1` (`ja.ass` / `ja.srt`) has `downstreamVertexIds = [S2]`, so `S1` is **not** a terminal vertex. Once [JobCleaner](../../src/JobManager/JobCleaner.ts) deletes the job temp folder and Download Manager cleans up the original torrent, the untranslated source script would be lost.

To preserve `S1` for future re-translation with improved models while clearly distinguishing client-playable tracks from archived source scripts, add an optional `outputArtifact` metadata field on [Action](../../src/domains/Action.ts):

```ts
export interface OutputArtifactMeta {
    kind: 'video' | 'subtitle';
    language?: string;           // BCP-47, e.g. 'ja', 'zh-Hans', 'zh-Hant'
    origin?: 'source' | 'ai';    // Distinguishes original track vs. AI translation
    format?: 'mp4' | 'vtt' | 'srt' | 'ass' | 'ssa';
    clientPlayable?: boolean;    // true only for 'mp4' video and 'vtt' | 'srt' external subtitles
    model?: string;              // LLM identifier when origin === 'ai'
}
```

- When `origin === 'ai'`, `format` **must** be `'vtt' | 'srt'` and `clientPlayable` is `true` (external client subtitles are emitted exclusively for AI-translated outputs).
- When `origin === 'source'`, `S1` is archived (`clientPlayable: false`) purely as a reusable input for future re-translation jobs in Topology A.
- Any vertex with **either** `action.outputArtifact != null` **or** `downstreamVertexIds.length === 0` is persisted as a job output, while [JobMetadataHelperImpl.processMetaData](../../src/JobManager/JobMetadataHelperImpl.ts) continues selecting the single exported video container vertex for thumbnail and keyframe tile generation.

### High-Level Graph Schema & Deterministic Graph Compiler

Do **not** ask the LLM to hand-write raw [ActionMap](../../src/domains/ActionMap.ts) bidirectional pointers (`upstreamActionIds` + `downstreamIds`), because mismatched edges can prematurely trigger `TERMINAL_VERTEX_FINISHED` or orphan downstream nodes.

Instead, the LLM outputs a **unidirectional node list** with explicit input roles:

```ts
export interface PlannedNode {
    id: string;
    type: 'extract' | 'convert' | 'validate' | 'translate_subtitle';
    inputs?: { role: 'video' | 'audio' | 'subtitle' | 'fonts'; fromNodeId: string }[];
    outputArtifact?: OutputArtifactMeta;
    params?: ExtractParams | ConvertParams | ValidateParams | TranslateSubtitleParams;
}
```

A deterministic **Graph Compiler** in TypeScript validates and compiles `PlannedNode[]` into `ActionMap`:
1. Verifies node IDs exist, graph is a valid DAG (no cycles), and all referenced `fromNodeId`s match expected media types.
2. **Enforces post-validation on AI-planned video outputs**: If the video branch ends at a `convert` node without a downstream `validate` node, the compiler automatically appends a terminal [ValidateAction](../../src/domains/ValidateAction.ts) (`ActionType.Validate`) downstream of `convert` (moving the `kind: 'video'` `outputArtifact` onto the terminal `ValidateAction`). Even though static manual rules do not expose a UI symbol for `Validate`, every AI-planned `NORMAL_JOB` gets a post-conversion [LocalVideoValidateProcessor](../../src/processors/LocalVideoValidateProcessor.ts) gate on the full output file.
3. Populates both `upstreamActionIds` and `downstreamIds` symmetrically on every [Action](../../src/domains/Action.ts).
4. Avoids multi-generation `Convert -> Convert` video re-encoding chains unless explicitly justified.
5. Enforces **exactly 1 video output** (`kind: 'video'`) and **$0..N$ subtitle outputs** (`kind: 'subtitle'`), rejecting any `translate_subtitle` node whose target format is not `'vtt' | 'srt'` or any client-playable subtitle artifact using `.ass` / `.ssa`, and assigning collision-free output filenames prefixed with job/vertex IDs (e.g., `${vertexId}.${lang}.${ext}`).

---

## 6. Processor & Profile Extensions

### 6.1 Explicit Input Role Binding in `LocalConvertProcessor`

Currently, [LocalConvertProcessor.process](../../src/processors/LocalConvertProcessor.ts) infers `videoFilePath`, `audioFilePath`, and `subtitleFilePath` by switching on `upstreamVertex.actionType` and `extractorId`. That breaks when a new upstream action type feeds into `ConvertAction`.

Add an optional `inputBindings?: { [role in 'video' | 'audio' | 'subtitle' | 'fonts']?: string }` (mapping role $\rightarrow$ upstream `action.id`) on [ConvertAction](../../src/domains/ConvertAction.ts). When present, `LocalConvertProcessor` resolves upstream `vertex.outputPath` directly by role, falling back to the legacy `extractorId` switch for existing static rules.

### 6.2 Existing Codebase Invariants the Agent Must Respect

- **Unified `ffprobe` media schema**:
  - Playability checks in [MediaContainer](../../src/utils/Runtime/MediaContainer.ts), [VideoStream](../../src/utils/Runtime/VideoStream.ts), and [AudioStream](../../src/utils/Runtime/AudioStream.ts) (MP4 container, 8-bit `yuv420p` `h264`, `aac`, plus MP4 `moov`-before-`mdat` streamability) and stream selection in [AudioExtractor](../../src/processors/extractors/AudioExtractor.ts), [SubtitleExtractor](../../src/processors/extractors/SubtitleExtractor.ts), and `SoundOnlyProfile` (`propertyName` dotted path such as `tags.language`, and `selectDefault` reading `disposition.default`) all use **ffprobe** (`probeMedia` / `getStreamsWithFfprobe` in [VideoProber.ts](../../src/utils/VideoProber.ts)).
- **`FileExtractor` passthrough**:
  - [FileExtractor](../../src/processors/extractors/FileExtractor.ts) with `ExtractSource.VideoFile` + `ExtractTarget.KeepContainer` intentionally sets `vertex.outputPath = action.videoFilePath` without copying/renaming ([LocalExtractProcessor.ts](../../src/processors/LocalExtractProcessor.ts)). A `KeepContainer` extract node must never be a standalone exported video terminal if the container is not already playable MP4; use [LocalVideoValidateProcessor](../../src/processors/LocalVideoValidateProcessor.ts) or a `Convert` (`container_only`) node.

### 6.3 Two-Tier Conversion Profiles (Built-In & Structured Profiles First, Sandboxed `ffmpeg` Second)

Raw LLM-generated `ffmpeg` command strings are brittle because [BaseProfile.getInputCommandArgs](../../src/processors/profiles/BaseProfile.ts) and [LocalConvertProcessor.runCommand](../../src/processors/LocalConvertProcessor.ts) already manage `-n`, `-threads`, `-i`, `-vf subtitles=...`, and `vertex.outputPath` (for example, a second `-vf` emitted by an LLM silently overwrites an earlier `-vf`, or a naive PGS `overlay` without `eof_action=pass` breaks MP4 muxing on `UINT32_MAX` end timestamps).

With the addition of [ImageSubtitleProfile](../../src/processors/profiles/ImageSubtitleProfile.ts), the five existing built-in profiles in [ProfileFactory](../../src/processors/profiles/ProfileFactory.ts) already cover the vast majority of anime/video release patterns without custom `ffmpeg` flags:
- `container_only`: Lossless remux (`-c:v copy -c:a copy`) when video is already 8-bit `yuv420p` H.264 and audio is AAC.
- `sound_only`: Copies H.264 video (`-c:v copy`) and encodes preferred/default audio to AAC.
- `video_only`: Encodes video to 8-bit `yuv420p` H.264 (with optional upstream text subtitle burn-in) and copies AAC audio (`-c:a copy`).
- `default`: Encodes video to 8-bit `yuv420p` H.264 (with optional upstream text subtitle burn-in) and encodes audio to AAC.
- `image_subtitle`: Burns an embedded bitmap subtitle stream (`hdmv_pgs_subtitle`, `dvd_subtitle`, `dvb_subtitle`, `xsub`) directly from the input container via `overlay=eof_action=pass` (auto-scaling mismatched subtitle dimensions), while selecting audio via `audioPropertyName`/`audioPropertyValueRegex`/`audioSelectDefault` (or upstream `audioFilePath`) and automatically choosing `-c:a copy` for AAC vs. `-c:a aac` otherwise.

On top of those built-in profiles, conversion capability is organized into two tiers:

1. **Tier 1 — Built-In Profiles + `StructuredProfile` (Default for ~98% of jobs)**:
   The Agent first selects one of the five built-in profiles above whenever they suffice. For parameterized encoding adjustments not exposed on `default` / `video_only` / `sound_only` (e.g., explicit stream mapping by index, HDR-to-SDR tonemapping, deinterlacing, downmixing 5.1 FLAC/EAC3 to stereo AAC, resolution cap, or CRF/preset tuning), `StructuredProfile` accepts typed JSON on `ConvertAction.profileExtraData` and deterministically builds `ffmpeg` arguments:
   - `video`: `{ codec: 'copy' | 'h264', streamIndex?: number, crf?: number, preset?: 'veryfast' | 'fast' | 'medium' | 'slow', maxHeight?: number, deinterlace?: boolean, tonemapHdrToSdr?: boolean }`
   - `audio`: `{ codec: 'copy' | 'aac', streamIndex?: number, downmixStereo?: boolean, bitrateKbps?: number }`
   - `subtitle`: `{ burnIn?: boolean, forceFontName?: string }`
   `StructuredProfile` composes a single `-vf` / `-filter_complex` chain, escapes filter paths, and enforces `-pix_fmt yuv420p`, `-movflags +faststart`, and `-c:a aac` / `copy`.

2. **Tier 2 — Sandboxed `CustomFfmpegProfile` (Rare escape hatch, optional / Phase 2)**:
   Needed only for rare edge cases that neither the five built-in profiles nor `StructuredProfile` can express (e.g., external `.idx`/`.sub` VobSub files in `otherFiles`, manual audio/subtitle sync delay offsets, or multi-video-stream concatenation/cropping).
   - Accepts a **tokenized `string[]` argv list** with symbolic placeholders (`$in:video`, `$in:audio`, `$in:subtitle`, `$fontsDir`), executed via `spawn('ffmpeg', ['-nostdin', '-n', ...threads, ...resolvedArgs, vertex.outputPath], { shell: false })`.
   - **Static validator guardrails**:
     - Rejects any argument containing raw path separators (`/`, `\`, `..`), protocol prefixes (`http:`, `https:`, `tcp:`, `udp:`, `concat:`, `subfile:`, `file:`), `-f lavfi`, or extra positional output filenames.
     - Only resolved `$in:*` paths from declared upstream vertices may follow `-i` or appear in filtergraphs.
     - Note: if bitmap subtitles are deployed via `ImageSubtitleProfile`, Tier 2 is rarely needed and can even be disabled initially until real-world failure logs justify enabling it.

### 6.4 Enabling `LocalVideoValidateProcessor` in `NORMAL_JOB` (`ActionType.Validate`)

`ActionType.Validate = 'validate'` ([ActionType.ts](../../src/domains/ActionType.ts)), [ValidateAction](../../src/domains/ValidateAction.ts), `TYPES_VM.LocalValidateProcessor` ([TYPES.ts](../../src/TYPES.ts)), [ProcessorFactory](../../src/processors/ProcessorFactory.ts), and the PostgreSQL `vertex_actionType_check` constraint already exist—even though static rule authoring has no UI node symbol for `Validate` because it was originally used only for unmatched `META_JOB` validation.

To use [LocalVideoValidateProcessor](../../src/processors/LocalVideoValidateProcessor.ts) inside Agent-planned `NORMAL_JOB` graphs (both as a **post-conversion validator** downstream of `ConvertAction` and as a **passthrough validator** when the source video is already playable MP4), two small changes are needed:

1. **Bind `TYPES_VM.LocalValidateProcessor` in normal `JOB_EXECUTOR` mode ([main.ts](../../src/main.ts))**:
   Currently `LocalVideoValidateProcessor` is bound only inside `if (execMode === EXEC_MODE_META)` in [main.ts](../../src/main.ts), which would throw a missing-binding error if a `NORMAL_JOB` executes `ActionType.Validate`. Bind `TYPES_VM.LocalValidateProcessor` for all `JOB_EXECUTOR` modes.
2. **Support upstream vertex outputs in [LocalVideoValidateProcessor.prepare](../../src/processors/LocalVideoValidateProcessor.ts)**:
   Currently `prepare()` always sets `action.videoFilePath = this._fileManager.getLocalPath(jobMessage.videoFile.filename, jobMessage.id)` (assuming a root `META_JOB` vertex with no upstream). Update `prepare()` to inspect `vertex.upstreamVertexIds`:
   - **Post-validate mode (`vertex.upstreamVertexIds.length === 1`)**: Fetch `upstreamVertex` from `VertexRepository.getVertexMap(jobMessage.jobId)` (matching `LocalConvertProcessor.prepare`), set `action.videoFilePath = upstreamVertex.outputPath`, and validate the produced MP4 (including an optional `requireStreamable?: boolean` check on `ValidateAction` so missing `+faststart` fails AI-planned conversions rather than only logging a warning). Because `Validate` is the terminal video vertex, its `vertex.outputPath` becomes the validated `.mp4` consumed by `processMetaData` and uploaded to S3.
   - **Root passthrough mode (`vertex.upstreamVertexIds.length === 0`)**: Preserve the existing behavior validating `jobMessage.videoFile` and renaming it to `${vertex.id}.mp4`.

### 6.5 `TranslateSubtitleProcessor` (`ActionType.TranslateSubtitle`) — Phase 2 (Deferred)

`TranslateSubtitleProcessor` is **decoupled from Phase 1** (core Agent planning) and should be **deferred to Phase 2** after the Planning Agent, `useAgent` rules, and multi-output plumbing are validated in production. In Phase 1, if a rule requires a target subtitle language that does not exist in the media/torrent and translation is disabled or not yet implemented, the Agent deterministically fails the job with `UNSATISFIABLE_REQUIREMENT` rather than guessing.

When enabled in Phase 2, add `TranslateSubtitle = 'translate_subtitle'` to [ActionType](../../src/domains/ActionType.ts) and bind `TranslateSubtitleProcessor` in [ProcessorFactory](../../src/processors/ProcessorFactory.ts):

1. **Input parsing & ASS sanitization**: Accepts upstream `.ass`, `.ssa`, `.srt`, or `.vtt` files (decoding UTF-8/UTF-16/legacy encodings cleanly), strips `.ass`/`.ssa` inline override tags (`{\pos(...)}`, `{\fad(...)}`, font/color overrides), skips pure vector-drawing events (`{\p1}...{\p0}`), and extracts clean timed text cues.
2. **Batched LLM translation**: Translates cues in sliding-window batches (e.g., 25–40 cues per batch with surrounding context lines and an optional bangumi glossary/character name table) via `LlmClient.generateStructured` so cue IDs and timestamps stay aligned 1:1.
3. **Strict `.srt` / `.vtt` output**: Emits **only UTF-8 `.srt` or `.vtt`** (defaulting to `.vtt` or `.srt` per configuration; never `.ass`), normalizing line breaks (`\N` $\rightarrow$ newline) and cue timestamps for cross-platform Web/mobile player compatibility, and honors `AbortController` on `cancel()`.

---

## 7. Planning Agent Tool Loop & Dry-Run Verification

`ConversionPlanningAgent` runs inside `JobExecutor` with a strict budget (e.g., max **6 tool turns**, 60s planning timeout) and **read-only + sandboxed dry-run tools only**:

| Tool | Purpose |
| :--- | :--- |
| `inspect_job_media` | Runs `probeMedia` ([VideoProber](../../src/utils/VideoProber.ts)) on `videoFile` and media files in `otherFiles`; returns container format, playability/streamability flags from [MediaContainer](../../src/utils/Runtime/MediaContainer.ts) / [VideoStream](../../src/utils/Runtime/VideoStream.ts) / [AudioStream](../../src/utils/Runtime/AudioStream.ts), stream indices, codecs, dispositions, language/title tags, attachment font names, and archive listings (`unrar lb`). |
| `sample_subtitle` | Extracts and returns headers/styles plus ~30 sample dialogue cues from an embedded subtitle stream or external/archive subtitle file so the Agent can confirm language (e.g., Simplified vs. Traditional Chinese vs. Japanese) and format (text vs. bitmap). |
| `list_installed_fonts` | Lists available font family names in `ConfigManager.fontsDir()`. |
| `compile_and_dry_run_plan` | Runs the deterministic Graph Compiler on `PlannedNode[]`, then executes `ffmpeg` vertices on a **5-second sample slice** (`-ss <probeOffset> -t 5`) in a scratch subdirectory (mocking/slicing `TranslateSubtitle` to those 5 seconds) and checks the sample video output with `MediaContainer.isPlayable()`, `VideoStream.isPlayable()`, and `AudioStream.isPlayable()`. Returns either `{ valid: true, actionMap }` or `{ valid: false, errors, ffmpegStderr }` so the Agent can self-correct before committing to a full encode. |

### Agent Decision Policy

1. **Already Playable 0-Subtitle MP4 Input**: If `videoFile` has `subtitleStreamCount === 0` (and no external subtitles in `otherFiles`), `subtitleRequired` is `false`, and the container is already streamable MP4 + 8-bit `yuv420p` `h264` + single `aac` audio, use a standalone `ValidateAction` (`[V1: Validate]`). Note that `.mp4` containers *can* contain embedded soft-subtitle streams (`mov_text` / `tx3g`, `webvtt`, `dvd_subtitle`) which browsers do not render during progressive `<video>` playback—so softsub MP4s with `subtitleStreamCount > 0` must burn in the target subtitle rather than using standalone `Validate`.
2. **Cheapest Lossless Video Path First (+ Mandatory Post-Validate)**: Prefer `container_only` remux $\rightarrow$ `sound_only` $\rightarrow$ `video_only` $\rightarrow$ `default` / `image_subtitle` $\rightarrow$ `StructuredProfile` $\rightarrow$ `CustomFfmpegProfile` only when built-in and structured profiles cannot express the required filtergraph. Every `Convert` video path terminates in a downstream `ValidateAction` (`Convert -> Validate`) so full-file output compatibility is verified before completion.
3. **Default Subtitle Policy**:
   - **No AI translation unless needed or requested**: AI translation is never mandated when Chinese subtitles are already present, unless explicitly requested via `agentConfig.requirement`.
   - **External subtitles are exclusively for AI translation**: Source subtitles are **always burned into the `.mp4` video**—never exported as external `.srt` / `.vtt` files.
   - **Simplified Chinese > Traditional Chinese priority**: Unless `agentConfig` specifies another language/variant, select Simplified Chinese (`chs`, `sc`, `zh-Hans`, `简体`) first and Traditional Chinese (`cht`, `tc`, `zh-Hant`, `繁體`) second, calling `sample_subtitle` when `tags.language` / `tags.title` are ambiguous.
   - **Text subtitle available (`.ass`, `.ssa`, `.srt`, `.vtt`, or MP4 `mov_text`)**: Extract (`Subtitle` or `File` extractor; `mov_text` extracts as `.srt`) and burn into video via `Convert` (`video_only` / `default` / `structured`), attaching `FontAttachment` (`fonts` role) when burning `.ass`/`.ssa` from an MKV with muxed fonts.
   - **Embedded bitmap subtitle (PGS/VobSub/DVB) available**: Burn directly into video using [ImageSubtitleProfile](../../src/processors/profiles/ImageSubtitleProfile.ts) (`profile: 'image_subtitle'`)—no subtitle extraction node needed.
   - **Only non-Chinese subtitles exist (e.g., `jpn` / `eng`)**:
     - In Phase 1 (without `TranslateSubtitleProcessor`): **abort planning immediately** via `abort_planning(MISSING_REQUIRED_STREAM)` unless `agentConfig` permits non-Chinese output.
     - In Phase 2 (when `TranslateSubtitleProcessor` is enabled): archive the source subtitle (`origin: 'source'`, `clientPlayable: false`) and chain `TranslateSubtitle` (`origin: 'ai'`, external `.srt` / `.vtt`).

### When & How the Agent Gives Up (Fail-Fast Policy)

The Agent must **never** silently drop required tracks or loop indefinitely when a video cannot satisfy the rule. Give-up is enforced at two levels—**explicit Agent decision** and **hard harness limits**—both transitioning the [Job](../../src/entity/Job.ts) to `JobStatus.UnrecoverableError`, logging structured diagnostics to `job-log.json` (`LOG_END_FLAG`), and emitting `JobManager.EVENT_JOB_FAILED` (which publishes `JobFailureMessage` to `VIDEO_JOB_RESULT_KEY` without pointless retries):

1. **Explicit `abort_planning({ code, reason, evidence })` Tool (Agent-Initiated Give-Up)**:
   The Agent calls `abort_planning` immediately on the first turn it proves the input cannot be converted as requested:
   - `CORRUPT_OR_UNPROBABLE_MEDIA`: `ffprobe` fails, duration is zero, or no decodable video stream exists.
   - `MISSING_REQUIRED_STREAM`: No audio stream when audio is required, or `agentConfig` requires a specific language/track (e.g., Chinese subtitles or Japanese audio) that does not exist in `videoFile` or `otherFiles` (and cannot be AI-translated, e.g., raw video with zero subtitles, or foreign-only PGS bitmap subtitles without OCR).
   - `EPISODE_MISMATCH_IN_ARCHIVE`: Multi-episode subtitle archive (`otherFiles`) has no file matching `fileMapping.episodeNo`.
   - `UNSUPPORTED_MEDIA_CAPABILITY`: Media requires a codec/filter unavailable in the production `Dockerfile` `ffmpeg` build (e.g., encrypted DRM streams or proprietary codecs) that fails dry-run verification.

2. **Hard Harness Guardrails (System-Enforced Give-Up)**:
   Even if the LLM does not call `abort_planning`, the TypeScript runner aborts planning and marks the job `UnrecoverableError` when:
   - **Dry-run retry cap exceeded**: `compile_and_dry_run_plan` fails **3 consecutive attempts** (e.g., `ffmpeg` non-zero exit or `LocalVideoValidateProcessor` playability check failure on the 5s sample).
   - **Turn / token / wall-clock budget exceeded**: Planning exceeds **6 tool turns** or **60 seconds** total wall-clock time.
   - **LLM API failure**: Upstream LLM provider returns unrecoverable errors (`4xx` auth/schema error, or `429`/`5xx` after bounded exponential backoff). *(Note: transient `429`/`5xx` can optionally requeue with a retry counter before falling back to `UnrecoverableError`.)*

---

## 8. Phased Implementation Roadmap

### Already Completed (Foundation)

- **Multi-terminal finalization & failure race guards** in [JobManager](../../src/JobManager/JobManager.ts).
- **Ready-queue scheduling, disconnected multi-graph execution, resume subgraph skipping, join deduplication, and single-`Convert` CPU concurrency cap** in [VertexManagerImpl](../../src/JobManager/VertexManagerImpl.ts).
- **S3 `Content-Type` resolution and `'subtitle'` upload support** in [S3Service](../../src/services/S3Service.ts) and [JobExecutor](../../src/JobExecutor.ts).
- **Embedded bitmap subtitle burn-in (`image_subtitle`)** via [ImageSubtitleProfile](../../src/processors/profiles/ImageSubtitleProfile.ts) (`overlay=eof_action=pass`, auto-scaling, and stream-property audio/subtitle selection).

### Phase 1 — Core Conversion Planning Agent (Ship First, Without AI Translation)

Delivers full autonomous conversion planning across all existing extractors and the 5 built-in profiles (`container_only`, `sound_only`, `video_only`, `default`, `image_subtitle`) + `LocalVideoValidateProcessor` + external `.srt`/`.vtt` extraction:

1. **Rule & Job Schema Migration**:
   - Add explicit `useAgent: boolean = false` and nullable `agentConfig` (`jsonb`) columns on [VideoProcessRule](../../src/entity/VideoProcessRule.ts) (making `actions` nullable on `VideoProcessRule` and `actionMap` nullable on [Job](../../src/entity/Job.ts)), update [RuleController](../../src/api-service/controller/RuleController.ts) validation to branch on `rule.useAgent`, and carry `useAgent` + `agentConfig` on [JobMessage](../../src/domains/JobMessage.ts).
   - Reorder `prepareFiles()` before planning + `createAllVertices()` in [JobManager.start](../../src/JobManager/JobManager.ts) when `jobMessage.useAgent && !job.actionMap`.
2. **Post-Validation & Processor Wiring**:
   - Bind [LocalVideoValidateProcessor](../../src/processors/LocalVideoValidateProcessor.ts) (`TYPES_VM.LocalValidateProcessor`) in normal `JOB_EXECUTOR` mode in [main.ts](../../src/main.ts) and extend it to accept an upstream `Convert` vertex's `outputPath` for post-conversion validation.
   - Add explicit `inputBindings` on [ConvertAction](../../src/domains/ConvertAction.ts) and `StructuredProfile` for parameterized `ffmpeg` options (stream index mapping, downmix, tonemap/deinterlace, CRF).
3. **LLM Port, Graph Compiler & Planning Agent**:
   - Implement `LlmClient` (`OpenAiCompatibleClient` + config bindings).
   - Implement `ConversionPlanningAgent` with `inspect_job_media`, `sample_subtitle`, `list_installed_fonts`, `compile_and_dry_run_plan`, and `abort_planning` plus unit tests with fixture media under `tests/`.
4. **Multi-Output S3 Keys & `@irohalab/mira-shared` Message Contract**:
   - Ensure `${vertex.id}`-prefixed S3 keys in [S3Service.upload](../../src/services/S3Service.ts) so external subtitle filenames never collide across jobs, and extend `VideoManagerMessage` / `RemoteFile` in `@irohalab/mira-shared` with artifact metadata (`kind`, `language`, `origin`, `format`, `clientPlayable`).

### Phase 2 — `TranslateSubtitleProcessor` & Escape-Hatch Profiles (Defer)

- Implement `TranslateSubtitleProcessor` (`ActionType.TranslateSubtitle`) with `.ass`/`.srt` cue parsing, sliding-window context batching, glossary support, and strict UTF-8 `.srt`/`.vtt` output, plus `outputArtifact` retention of non-terminal source subtitles for future re-translation.
- Optionally add sandboxed `CustomFfmpegProfile` (Tier 2) only if Phase 1 `abort_planning` logs reveal real-world media layouts not covered by the built-in profiles + `StructuredProfile`.
