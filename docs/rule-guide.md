# Video Process Rule

A rule is defined with Bangumi or VideoFile for video manager to know how to process a video. 

A bangumi can have multiple rules, but a video file can only have one rule. If a rule is applied directly to a video file,
all rules of bangumi is ignored.

Rules are matched by condition, all rules will be matched with priority, once a higher priority rule is matched, it will be 
selected and stop processing other rule matching.

Rule is consisted with actions which is what Video Manager will do to a download task.

## Condition

A condition is a javascript expression that return boolean value and has limited language features enabled with some 
additional instance to use.

1. A condition must be a single expression, multiple statements are not allowed.
2. Any keyword of javascript is not allowed.
3. There are some built-in javascript method and class can be used:
   1. `Math`, `String`, `RegExp`, `Array`
   2. NodeJS API `extname`, `basename` can also be used, use these two method without referencing `path`
4. There are some instance that passed to expression can be used:
   1. `video_filename` is a string that represents the video file relative path in the torrent.
   2. `other_filenames` is a string arry that represents all other files relative path in the torrent.
   3. `video_container` is an instance of MediaContainer class which contains the information of the video file. 
read [the code](src/utils/Runtime/MediaContainer.ts) to see all methods.
   4. `video_stream` is an instance of VideoStream class which contains the information of the default video stream of 
the video file. read [the code](src/utils/Runtime/VideoStream.ts) to see all methods.
   5. `audio_stream` is an instance of AudioStream class which contains the information of the default audio stream of
the audio file. read [the code](src/utils/Runtime/AudioStream.ts) to see all methods.
5. You can use `video_container.getContainerInfo()`, `video_container.getDefaultVideoStreamInfo()`, `video_container.getDefaultAudioStreamInfo()` (or `video_stream.getInfo()` and `audio_stream.getInfo()`) to
get information about container, video stream and audio stream (matching `ffprobe -show_format -show_streams` JSON fields), using the index operator
with property name when a field is not exposed as a method—for example `video_container.getContainerInfo()['duration']` or `video_stream.getInfo()['codec_name']`.

Conditions that reference `video_container`, `video_stream`, or `audio_stream` require the scheduler to download the video to a
temporary local file. The file is reused while matching rules for that message and removed after rule selection. Conditions that
only reference `video_filename` or `other_filenames` do not download the video.
   
## Actions

Actions define a pipeline operation that will apply to the video file. Actions will be executed by the defined order.
Currently, there 2 types of actions.
1. Convert Action: Convert video file format, a convert action need to specify a profile, there are 6 types of profile:
   1. Default: take one video file (the default video file or the last output video file) and convert with default configuration
this will process both video and audio stream by taking default video and audio stream and output a h264 video with aac audio in a
mp4 container.
   2. Sound Only: copy video stream and only process audio stream to aac format. will convert container if it's not mp4. Support preferred track with the following format:
      2. _preferredTrack is empty: use default audio track.
      3. _preferredTrack is a number: use 0-based index of audio (exclude other type of tracks).
      4. _preferredTrack is a format field:value, field is the name of property of audio stream when running ffprobe -v error -print_format json -show_format -show_streams
value is the property value, if the property is a sub property, a dot is needed. only one level sub property is supported.
If there is only one audio stream the _preferredTrack is ignored
   3. Video Only: copy audio stream and only process video stream to h264 YUV420 8bit, will convert container if it's not mp4.
   4. Container Only: copy both video and audio streams into an mp4 container without re-encoding.
   5. Image Subtitle (`image_subtitle`): burn an embedded image-based subtitle stream (e.g. `hdmv_pgs_subtitle`, `dvd_subtitle`, `dvb_subtitle`, `xsub`) directly from the input video container into H.264 (`yuv420p`) video using FFmpeg's `overlay=eof_action=pass` filter—no separate `Subtitle` extract action is needed. Copies the mapped audio stream if it is already AAC (`-c:a copy`), or encodes it to AAC (`-c:a aac`) otherwise (using upstream extracted audio if connected, or the selected/default audio stream from the video container). `profileExtraData` accepts `{ propertyName, propertyValueRegex, selectDefault, audioPropertyName, audioPropertyValueRegex, audioSelectDefault }`:
      - Subtitle selection (`propertyName`, `propertyValueRegex`, `selectDefault`) matches `ffprobe` subtitle stream fields (for example `{ "propertyName": "tags.title", "propertyValueRegex": "简体" }`), defaulting to `tags.language` matching `(chinese|zh|chi|zho|chs|cht)` (or the single image subtitle track when only one exists).
      - Audio selection (`audioPropertyName`, `audioPropertyValueRegex`, `audioSelectDefault`) matches `ffprobe` audio stream fields when multiple audio streams exist (falling back to the single audio track when only one exists, or throwing if multiple audio streams exist and none match). When `audioPropertyName` / `audioPropertyValueRegex` are omitted, the `disposition.default === 1` audio track is used, falling back to the first audio stream.
   6. Structured (`structured`): parameterized Tier-1 FFmpeg profile accepting `{ video?: { codec?: 'copy' | 'h264', streamIndex?: number, crf?: number, preset?: 'veryfast' | 'fast' | 'medium' | 'slow', maxHeight?: number, deinterlace?: boolean, tonemapHdrToSdr?: boolean }, audio?: { codec?: 'copy' | 'aac', streamIndex?: number, downmixStereo?: boolean, sampleRate?: number, bitrateKbps?: number }, subtitle?: { burnIn?: boolean, forceFontName?: string } }` on `profileExtraData`.
2. Merge Action: Can merge last output or video file with any other file (usually subtitle file) in the otherFiles of the torrent.
**WIP**

## Agent Mode (`useAgent = true`)

Instead of a static `actions` graph, a rule can set `useAgent = true` with an `agentConfig` object (`actions` is stored as `null`):
- `requirement` (optional string): Natural-language conversion notes or release overrides.
- `targetSubtitleLanguage` (optional string): Optional subtitle language override (e.g. `zh-Hant`, `ja`, `en`). When omitted, defaults to Chinese with **Simplified Chinese > Traditional Chinese** priority.
- `subtitleRequired` (optional boolean): When `true`, even 0-subtitle files fail immediately (`MISSING_REQUIRED_STREAM`) if no subtitle stream/file is present.
- `preferredAudioLanguage` (optional string): Preferred audio language tag (e.g. `ja`, `jpn`).

By default, all source subtitles (embedded `.ass`/`.ssa`/`.srt`/`mov_text`/PGS or external subtitle files in `otherFiles`/archives) are **burned into the `.mp4` video** on `JobExecutor`; external `.srt`/`.vtt` outputs are reserved exclusively for future AI-translated subtitles. When `useAgent = true` matches a download, `JobScheduler` dispatches a `NORMAL_JOB` to `JobExecutor`, which downloads the media first, runs `ConversionPlanningAgent` (including a 5-second `ffmpeg` dry-run and mandatory post-conversion `Validate`), persists the compiled `ActionMap`, and executes the resulting vertices.


