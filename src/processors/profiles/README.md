Built-in profiles for local video convert (`LocalConvertProcessor`), using FFmpeg to produce streamable MP4 (`+faststart`) with 8-bit `yuv420p` H.264 and AAC audio:

- `default`: Encodes video to 8-bit `yuv420p` H.264 (with optional upstream text subtitle burn-in) and encodes audio to AAC.
- `video_only`: Encodes video to 8-bit `yuv420p` H.264 (with optional upstream text subtitle burn-in) and copies browser/mobile-playable AAC audio (`-c:a copy`: `LC`/`HE-AAC`/`HE-AACv2`, 1–2 channels, 8000–48000 Hz).
- `sound_only`: Copies H.264 video (`-c:v copy`) and encodes the selected/default audio stream to AAC.
- `container_only`: Remuxes playable H.264 + AAC streams into MP4 (`-c:v copy -c:a copy`).
- `image_subtitle`: Overlays embedded bitmap subtitles (`hdmv_pgs_subtitle`, `dvd_subtitle`, `dvb_subtitle`, `xsub`) directly from the input container via `overlay=eof_action=pass` with stream-property audio/subtitle selection (copying playable AAC audio, or encoding and downmixing >2ch / resampling >48kHz audio to stereo AAC).
- `structured`: Parameterized Tier-1 profile supporting explicit stream-index mapping, stereo downmix (`downmixStereo`), sample-rate capping (`sampleRate`), deinterlacing, HDR-to-SDR tonemapping, max height scaling, CRF/preset tuning, and escaped text subtitle burn-in.