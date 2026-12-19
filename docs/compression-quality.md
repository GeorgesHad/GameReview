# Browser compression quality investigation

The weakest frames in the synthetic test occurred during fast pans between keyframes. Chrome's native AVC encoder kept each second close to the 4 Mbps target, including the high-motion sections. That behavior can leave too few bits for fine detail during a rapid pan. It is the leading explanation for the reported local MP4 artifacts. The affected match footage and the coach's encoder were unavailable for reproduction.

## Encoder configuration

GameReview uses Mediabunny 1.66.5. The previous numeric bitrate already resolved to variable bitrate. The conversion API exposes bitrate and hardware preferences, but the underlying video source's latency option is absent from that API. In an instrumented Chrome 158 worker, explicit quality and real-time latency, CBR, a 30 FPS encoder hint, a motion hint, and preferred software encoding all produced identical AVC packet bytes in this test. A requested setting and a successful support response are distinct from a change in the encoder's behavior. Hardware AVC could not be tested on this machine.

The worker now requests VBR explicitly at the preset bitrate and lets Mediabunny test the actual AVC configuration. The previous fixed-profile hardware probe tested AVC level 5.1, while Mediabunny chose level 4.0 for this conversion. A successful probe also forced a hardware preference on decoding the source. The browser now selects acceleration independently for encoding and decoding. The installed library already uses high-quality canvas smoothing and uses staged downscaling for large reductions. Frame rate is left unset in the conversion options so that Mediabunny preserves source timestamps. The two-second keyframe interval supports seeking and standalone note clips. Shorter intervals offered no consistent improvement at the weakest points.

## Measured on synthetic footage

The 10-second, 3840 × 2160, 30 FPS fixture used FFmpeg's `testsrc2`, fine texture, and fast pans at 2–5 and 7–9 seconds. Each browser encode targeted 4 Mbps. FFprobe measured video packet sizes, presentation timestamps and keyframes. FFmpeg compared each decoded frame to the same source downscaled with Lanczos. Higher SSIM means closer agreement, with 1 indicating a match.

| Browser run | Actual video bitrate | MP4 bytes | Conversion time | Mean SSIM | Minimum frame SSIM |
| --- | ---: | ---: | ---: | ---: | ---: |
| Previous worker, 2-second keyframes | 3.943 Mbps | 4,951,577 | 14.6 s | 0.89854 | 0.87496 |
| Updated worker, 2-second keyframes | 3.943 Mbps | 4,951,577 | 16.9 s | 0.89854 | 0.87496 |
| Trial with 1.5-second keyframes | 3.967 Mbps | 4,981,206 | 18.8 s | 0.89915 | 0.87597 |
| Trial with 1-second keyframes | 3.978 Mbps | 4,995,806 | 28.4 s | 0.89948 | 0.87496 |

Each wall-clock sample is a single conversion on a shared machine. The previous and updated worker produced identical AVC packet bytes. Both yielded 1920 × 1080 output and preserved all 300 frame timestamps at FFprobe's microsecond reporting precision. The updated file sought to 2.417, 7.350 and 3.100 seconds in Chrome. The app's playback session played a 7.350–8.100 second highlight and paused at the end.

| One-second segment | Previous and updated SSIM | 1.5-second keyframe trial SSIM |
| --- | ---: | ---: |
| 1–2 s, before the first pan | 0.90334 | 0.90415 |
| 2–3 s, first pan | 0.89112 | 0.89451 |
| 4–5 s, first pan | 0.89523 | 0.89695 |
| 6–7 s, between pans | 0.90269 | 0.90248 |
| 7–8 s, second pan | 0.89519 | 0.89465 |
| 8–9 s, second pan | 0.89906 | 0.89701 |

## Same-source software reference

To isolate encoding from 4K downscaling, Chrome and external FFmpeg/libx264 received the same high-quality 1080p derivative at a 4 Mbps target with two-second keyframes. During the first pan at 2–3 seconds, Chrome allocated 3.97 Mbit and reached 0.94095 SSIM. Libx264 allocated 5.08 Mbit and reached 0.96131 SSIM. The ten-second average bitrate was 3.945 versus 4.011 Mbps. Mean SSIM was 0.94613 versus 0.96068, and the worst-frame score was 0.92922 versus 0.95259. MP4 sizes were 4,953,962 and 5,016,984 bytes respectively. This comparison shows that another H.264 encoder can retain more detail at a comparable size. Chrome WebCodecs does not expose libx264's lookahead or rate-control options. FFmpeg served as a benchmark on the development machine.

The updated worker produced no measured visual gain on this browser. Re-encode the affected match on the coach's device with the same preset and compare the reported timestamps in the original and both local outputs. That comparison is still needed to assess the actual browser and hardware combination.

## Faster downscaling for 4K uploads

The worker can resize compatible 8-bit planar 4:2:0 frames by an exact factor of two or three using area averages in their original color space. This avoids the full-frame RGB canvas conversion for common 4K-to-1080p and 4K-to-720p uploads. It reuses two frame buffers and passes the results to the same browser encoder. Other frame formats and resizing ratios use the existing canvas scaler.

In desktop Chrome 158, the 7.55-second 4K match excerpt produced these paired measurements. Conversion time excludes upload and playback. SSIM compares the decoded video to a Lanczos resize of the original at the corresponding resolution.

| Preset | Before | After | Before size | After size | Mean SSIM before / after | Worst half-second SSIM before / after |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 720p Low Bandwidth | 22.5 s | 10.2 s | 1,635,950 bytes | 1,633,166 bytes | 0.97551 / 0.97413 | 0.96737 / 0.96485 |
| 1080p High Quality | 16.7 s | 15.4 s | 4,922,867 bytes | 4,923,782 bytes | 0.98349 / 0.98340 | 0.98041 / 0.97943 |

Both outputs retained all 227 video frames and passed native seeking and bounded highlight playback. These measurements are from a short clip on one machine. A full-length encode on the coach's device remains unmeasured.
