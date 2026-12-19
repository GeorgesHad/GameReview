import { VideoSample } from 'mediabunny';

type Dimensions = { width: number; height: number };
type Plane = { offset: number; stride: number };
const sdrTransfers = ['bt709', 'iec61966-2-1', 'smpte170m'];

export function integerDownscaleFactor(source: Dimensions, output: Dimensions): 2 | 3 | undefined {
  const factor = source.width / output.width;
  if (source.width * source.height <= 4096 * 2160 &&
      (factor === 2 || factor === 3) && source.height === output.height * factor) return factor;
}

export function downscalePlane(input: Uint8Array, output: Uint8Array, plane: Plane, offset: number,
  width: number, height: number, factor: 2 | 3) {
  const { stride } = plane;
  let write = offset;
  // Average the full source area in each luma and chroma plane without converting to RGB.
  for (let y = 0; y < height; y++) {
    let a = plane.offset + factor * y * stride;
    let b = a + stride;
    if (factor === 2) {
      for (let x = 0; x < width; x++) {
        output[write++] = (input[a]! + input[a + 1]! + input[b]! + input[b + 1]! + 2) >> 2;
        a += 2;
        b += 2;
      }
    } else {
      let c = b + stride;
      for (let x = 0; x < width; x++) {
        output[write++] = (input[a]! + input[a + 1]! + input[a + 2]! +
          input[b]! + input[b + 1]! + input[b + 2]! + input[c]! + input[c + 1]! + input[c + 2]! + 4) / 9;
        a += 3;
        b += 3;
        c += 3;
      }
    }
  }
}

export function createIntegerDownscaler({ width, height }: Dimensions, factor: 2 | 3) {
  const pixels = width * height;
  let input: Uint8Array<ArrayBuffer> | undefined;
  let output: Uint8Array<ArrayBuffer> | undefined;
  let copyFailed = false;
  const resize = { width, height, fit: 'contain' as const };

  return async (sample: VideoSample) => {
    const { visibleRect, colorSpace } = sample;
    if (copyFailed || sample.format !== 'I420' || sample.rotation || sample.flip ||
        visibleRect.left || visibleRect.top || sample.codedWidth !== visibleRect.width || sample.codedHeight !== visibleRect.height ||
        sample.squarePixelWidth !== visibleRect.width || sample.squarePixelHeight !== visibleRect.height ||
        visibleRect.width !== width * factor || visibleRect.height !== height * factor ||
        (colorSpace.transfer !== null && !sdrTransfers.includes(colorSpace.transfer))) return sample.transform(resize);

    let frame: VideoFrame | undefined;
    try {
      input ??= new Uint8Array(sample.allocationSize());
      output ??= new Uint8Array(pixels * 3 / 2);
      const [luma, chromaBlue, chromaRed] = await sample.copyTo(input);
      if (!luma || !chromaBlue || !chromaRed) return sample.transform(resize);

      downscalePlane(input, output, luma, 0, width, height, factor);
      downscalePlane(input, output, chromaBlue, pixels, width / 2, height / 2, factor);
      downscalePlane(input, output, chromaRed, pixels * 5 / 4, width / 2, height / 2, factor);
      // VideoFrame takes its own copy. The scratch buffers can be reused on the next frame.
      frame = new VideoFrame(output, {
        format: 'I420', codedWidth: width, codedHeight: height, colorSpace: colorSpace.toJSON(),
        timestamp: sample.microsecondTimestamp, ...(sample.microsecondDuration > 0 && { duration: sample.microsecondDuration }),
      });
      return new VideoSample(frame, { timestamp: sample.timestamp, duration: sample.duration });
    } catch {
      frame?.close();
      copyFailed = true;
      input = undefined;
      output = undefined;
      return sample.transform(resize);
    }
  };
}
