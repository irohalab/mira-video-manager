# Video processing rules

Use **Add Rule** on a Bangumi to process matching releases, or add a rule to a
single video file for an exception. Give the rule a name, then choose how to
prepare the video:

- **[Manual actions](#actions)** let you choose the tracks and conversion profile.
- **[Use AI Conversion Agent](#agent-mode)** lets you describe the result instead.
  Subtitle translation is a separate choice and is off by default.

**Only one rule applies per video.** A file-specific rule overrides all Bangumi
rules. Otherwise, Mira checks the Bangumi rules from highest to lowest priority
and uses the first match. Leave **Condition** blank to match every file. Give
that rule the lowest priority if you want it to be a fallback.

## Condition

Enter one JavaScript expression that evaluates to true or false. For example:

| Match | Condition |
| --- | --- |
| MKV files, regardless of capitalization | `extname(video_filename).toLowerCase() === ".mkv"` |
| A release group in the filename | `basename(video_filename).includes("[Group]")` |
| A particular accompanying file | `other_filenames.includes("Subs/episode.en.srt")` |
| At least one embedded subtitle track | `video_container.subtitlesCount() > 0` |
| Multiple audio tracks | `video_container.audioStreamCount() > 1` |
| A default video track at least 1080 pixels high | `video_stream.getHeight() >= 1080` |
| Playable video but incompatible audio | `video_stream.isPlayable() && !audio_stream.isPlayable()` |

`video_filename` and `other_filenames` contain paths relative to the torrent.
Use filename checks when possible: checking the container or tracks takes
longer because Mira needs to inspect the video. `video_stream` and
`audio_stream` refer to the default tracks.

You can combine tests with `&&`, `||` and `!`. The editor supports `Math`,
`String`, `RegExp`, `Array`, `basename` and `extname`, but not assignments,
function definitions or multiple statements. For a specific media field, use brackets,
for example `video_stream.getInfo()["codec_name"] === "h264"`.

## Actions

Leave **Use AI Conversion Agent** off to build a rule in the Action Editor.
**Extract** selects an input. **Convert** combines the connected inputs into
an MP4. Each action can feed one next action, and several inputs can feed the
same **Convert**.

### Example: burn embedded text subtitles into a video

1. Add **Extract**. Set `extractorId` to `File`, `extractFrom` to `VideoFile`
   and `extractTarget` to `KeepContainer` to use the original video.
2. Add another **Extract**. Choose `Subtitle`. To select a track whose title
   contains `简体`, enter `tags.title` in `extraData.propertyName` and `简体`
   in `extraData.propertyValueRegex`.
3. Add **Convert** and select **Default**, or **Video Only** if the audio
   already plays correctly.
4. Select each **Extract** in turn, click its green output arrow, then click
   the same **Convert**. Check that both arrows point to **Convert** and save.

Burned-in subtitles are always visible. For image-based subtitles such as PGS
or VobSub, skip step 2 and choose **Image Subtitle** in step 3.

### Choose a conversion profile

| Profile | When to use it |
| --- | --- |
| **Default** | Convert video to H.264 and audio to AAC. Can burn in text subtitles. |
| **Video Only** | Convert video or burn in text subtitles while keeping compatible audio. |
| **Sound Only** | Keep compatible video and convert audio to AAC. |
| **Container Only** | Both tracks already play correctly. Repackage them as MP4 without re-encoding. |
| **Image Subtitle** | Burn an embedded image subtitle into the video. Keep compatible audio or convert it to AAC. |

### Select a file or track

- **Separate subtitle file:** In step 2, choose `File`, `OtherFiles` and
  `Subtitle`. Use `extraData.fileNameHint` to narrow the match, for example
  `\.chs\.ass$`. For a RAR file, choose `Archive` instead of `OtherFiles`
  and set `extraData.archiveFileNameHint` to match the archive, e.g. `\.rar$`.
  For a batch, use a named episode number in the subtitle hint, such as
  `E(?<EPS_NO>\d+)\.chs\.ass$` for `E04.chs.ass`.
- **Embedded text or audio:** Choose `Subtitle` or `Audio`. Use a field such
  as `tags.language`, `tags.title` or `index` and a case-insensitive regular
  expression. For example, `tags.language` and `^(ja|jpn)$` match Japanese
  audio. Leave `extraData.selectDefault` blank to select by the filter alone.
  If enabled, the first track that matches the filter **or** is marked
  default wins. A sole track of the requested type can be selected even if
  the filter does not match.
- **Sound Only:** Leave **Preferred Track** blank for automatic selection,
  enter `0` for the first audio track or `1` for the second, or use an exact
  match such as `tags.language:jpn`. Only audio tracks count here. If there
  is just one, Mira uses it regardless of this setting.
- **Image Subtitle:** Use `profileExtraData.propertyName` and
  `profileExtraData.propertyValueRegex` to select the subtitle. Without a
  filter, Mira looks for Chinese. For audio, use `audioPropertyName` and
  `audioPropertyValueRegex` or leave them blank for the default track.
  `selectDefault` and `audioSelectDefault` allow the corresponding default
  track to match.

## Agent Mode

Turn on **Use AI Conversion Agent** to let Mira choose the actions for each
release. Set **Preferred Audio Language** (for example, `ja` for Japanese)
and use **Conversion Instructions / Notes** for preferences such as
“Keep the original resolution and avoid the commentary track.”

Leave **Subtitle Language Override** blank to prefer Simplified Chinese,
then Traditional Chinese. To request a specific language, enter a tag such
as `zh-Hant`, `ja` or `en`. Mira normally burns an existing matching track
into the video.

### AI subtitle translation

**Require subtitles** and **Allow AI translation** do different things:

- **Require subtitles** prevents a video from being published without the
  requested subtitles. It does not authorize translation.
- **Allow AI translation** lets Mira translate a complete timed text track
  when the requested language is missing. Mira prefers English as the source.
  Translation may send subtitle text and short dialogue clips to an AI
  provider. It does not create subtitles from audio or images.

For example, to accept existing Chinese subtitles and translate English
when Chinese is missing, leave the language blank and enable both options.
New translations default to Simplified Chinese. Choose **WebVTT** or **SubRip**
and optionally enter a **Translator's note** (up to 4,000 characters) for this
rule. Viewers can switch translated subtitles on or off.

Chinese translations default to one line per cue, except for speaker changes
and structured on-screen text. There is no need to put this in a translator's
note. The player wraps long lines. Signs without explicit vertical placement
appear at the top. For unmarked cues, Mira moves text to the top only when
the listener finds no matching speech and the translator identifies a sign
from context. This does not use video frames or OCR.

Two optional instructions belong in **Conversion Instructions / Notes**:

- `[force-ai-translation]` on its own line requests a translation even if a
  matching track exists. **Allow AI translation** must still be on.
- `Allow raw` permits a video without subtitles when the available tracks
  are unsuitable. **Require subtitles** must be off. If there are no tracks
  at all, leaving **Require subtitles** off is enough.

### Keep names consistent across episodes

Open **Translation guide** on the Bangumi page and load the target language.
Use **Series instructions** for style preferences shared by all rules in that
language. Add approved terms for names or recurring phrases. Use **Scope**
to limit a term to a speaker (`speaker:Akira`) or addressee (`addressee:Mai`).

Suggestions from earlier episodes are optional. Approve, correct or reject
them, then choose **Save guide**. Only approved terms are binding. Changes
apply to future translations, not previously published episodes.

### Retranslate a published subtitle

In the VideoFile details, choose **Retranslate subtitles** for the language
you want to replace. This action is available for AI tracks with a saved
video and archived original script. The current matching rule must allow AI
translation and target the same language. Mira listens to the saved audio
and translates the original script again using the current note and guide.
You do not need `[force-ai-translation]`.

The old subtitle stays playable until its replacement arrives. The video and
other languages do not change. **Re-process** and **Re-process All** still
run normal video processing; they do not use the archived script.

