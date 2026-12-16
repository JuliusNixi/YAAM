const { Worker, isMainThread, parentPort, workerData } = require("node:worker_threads");
const MAX_IMAGE_BYTES = 32 * 1024 * 1024;
const MAX_PIXELS = 40000000;
const MAX_SIZE = 2048;
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function imageFormat(bytes) {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(PNG)) return "png";
  if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "jpeg";
  if (/^GIF8[79]a$/.test(bytes.subarray(0, 6).toString("ascii"))) return "gif";
  if (bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP") return "webp";
  if (bytes.subarray(0, 2).toString("ascii") === "BM") return "bmp";
  if (["49492a00", "4d4d002a", "49492b00", "4d4d002b"].includes(bytes.subarray(0, 4).toString("hex"))) return "tiff";
  if (bytes.subarray(4, 8).toString("ascii") === "ftyp") {
    const brands = [bytes.subarray(8, 12).toString("ascii")];
    const end = Math.min(bytes.length, bytes.readUInt32BE(0), 64);
    for (let offset = 16; offset + 4 <= end; offset += 4) brands.push(bytes.subarray(offset, offset + 4).toString("ascii"));
    if (brands.some(brand => ["avif", "avis"].includes(brand))) return "avif";
    if (brands.some(brand => ["heic", "heix", "hevc", "hevx", "mif1", "msf1"].includes(brand))) return "heic";
  }
  return "";
}

function dimensions(width, height) {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1 || width * height > MAX_PIXELS) throw new Error("Image exceeds the pixel limit");
}

function previewImageSource(output, format, size, thumbnail = false) {
  if (!Buffer.isBuffer(output)) throw new Error("Invalid image preview");
  const decoded = imageFormat(output);
  if (decoded === "png") {
    if (output.length < 24 || output.length > (thumbnail ? 128 * 1024 : 12 * 1024 * 1024)) throw new Error("Invalid PNG preview");
    const width = output.readUInt32BE(16), height = output.readUInt32BE(20);
    if (!width || !height || Math.max(width, height) > size) throw new Error("Invalid preview dimensions");
  } else if (thumbnail || decoded !== format || !["gif", "webp"].includes(decoded) || output.length > MAX_IMAGE_BYTES) {
    throw new Error("Unsupported image preview");
  }
  return `data:image/${decoded};base64,${output.toString("base64")}`;
}

async function decodePixels({ bytes, size, format, preserveDimensions = false, preserveAnimation = false }) {
  bytes = Buffer.from(bytes);
  if (!bytes.length || bytes.length > MAX_IMAGE_BYTES || (preserveDimensions !== true &&
      (!Number.isSafeInteger(size) || size < 1 || size > MAX_SIZE))) throw new Error("Invalid image preview request");
  const detected = imageFormat(bytes);
  if (!detected || (format && format !== detected)) throw new Error("Unsupported image format");
  const sharp = require("sharp");
  sharp.cache(false);
  sharp.concurrency(1);
  let pipeline;
  let images = [];
  let animated = false;
  try {
    if (detected === "heic") {
      const libheif = require("libheif-js/wasm-bundle");
      images = new libheif.HeifDecoder().decode(bytes);
      const image = images.find(item => item.is_primary()) || images[0];
      if (!image) throw new Error("Invalid HEIC image");
      const width = image.get_width(), height = image.get_height();
      // Handle metadata is available before decoding or allocating RGBA pixels.
      dimensions(width, height);
      const data = new Uint8ClampedArray(width * height * 4);
      await new Promise((resolve, reject) => image.display({ data, width, height }, result => result ? resolve() : reject(new Error("HEIC decoding failed"))));
      pipeline = sharp(Buffer.from(data.buffer, data.byteOffset, data.byteLength), { raw: { width, height, channels: 4 }, limitInputPixels: MAX_PIXELS });
    } else if (detected === "bmp") {
      if (bytes.length < 54 || bytes.readUInt32LE(14) < 40) throw new Error("Unsupported BMP header");
      const width = bytes.readInt32LE(18), height = Math.abs(bytes.readInt32LE(22));
      dimensions(width, height);
      const bitmap = require("bmp-ts").decode(bytes, { toRGBA: true });
      dimensions(bitmap.width, bitmap.height);
      if (bitmap.width !== width || bitmap.height !== height || bitmap.data.length !== width * height * 4) throw new Error("Invalid BMP pixels");
      const bitDepth = bytes.readUInt16LE(28), compression = bytes.readUInt32LE(30);
      const declaresAlpha = [16, 32].includes(bitDepth) && (bytes.readUInt32LE(14) >= 56 || compression === 6)
        && bytes.length >= 70 && bytes.readUInt32LE(66) !== 0;
      // RGB/palette BMPs have no alpha channel; bmp-ts leaves their spare byte
      // at zero. Preserve transparency only when an explicit alpha mask exists.
      if (!declaresAlpha) for (let offset = 3; offset < bitmap.data.length; offset += 4) bitmap.data[offset] = 255;
      pipeline = sharp(bitmap.data, { raw: { width, height, channels: 4 }, limitInputPixels: MAX_PIXELS });
    } else {
      pipeline = sharp(bytes, { limitInputPixels: MAX_PIXELS, failOn: "error", pages: 1, animated: false, sequentialRead: true });
      const info = await pipeline.metadata();
      dimensions(info.width, info.height);
      animated = preserveAnimation === true && ["gif", "webp"].includes(detected) && info.pages > 1;
    }
    // One representative frame/page, correctly oriented, without metadata.
    pipeline.rotate();
    if (preserveDimensions !== true) pipeline.resize(size, size, { fit: "inside", withoutEnlargement: true });
    const output = await pipeline.png({ compressionLevel: 6 }).timeout({ seconds: 12 }).toBuffer();
    if (output.length > (preserveDimensions === true ? MAX_IMAGE_BYTES : 12 * 1024 * 1024)) throw new Error("Preview exceeds the output limit");
    // File previews retain GIF/WebP playback after validating and decoding a
    // bounded frame. Thumbnails and clipboard images still receive plain PNG.
    if (animated) return bytes;
    return output;
  } finally {
    pipeline?.destroy();
    for (const image of images) image.free();
  }
}

if (!isMainThread && workerData?.type === "YAAM-image-preview") {
  Promise.resolve().then(() => decodePixels(workerData.payload)).then(bytes => {
    const output = Uint8Array.from(bytes);
    parentPort.postMessage({ ok: true, bytes: output }, [output.buffer]);
  }).catch(() => parentPort.postMessage({ ok: false }));
}

function decodeImageInWorker(payload, { signal, timeoutMs = 15000, WorkerClass = Worker, workerPath = __filename } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error("Image preview cancelled")); return; }
    const worker = new WorkerClass(workerPath, {
      workerData: { type: "YAAM-image-preview", payload },
      // V8 heap limit; native/WASM pixel allocations are bounded separately.
      resourceLimits: { maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 32 },
    });
    let settled = false, timer;
    const finish = (error, bytes) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      // Release the shared decode slot only after the worker actually stops.
      Promise.resolve().then(() => worker.terminate()).then(() => {
        if (error) reject(error);
        else resolve(Buffer.from(bytes));
      }, reject);
    };
    const cancel = () => finish(new Error("Image preview cancelled"));
    timer = setTimeout(() => finish(new Error("Image preview timed out")), timeoutMs);
    signal?.addEventListener("abort", cancel, { once: true });
    worker.once("message", result => result?.ok && result.bytes instanceof Uint8Array ? finish(null, result.bytes) : finish(new Error("Invalid image")));
    worker.once("error", error => finish(error));
    worker.once("exit", () => finish(new Error("Image decoder exited")));
    if (signal?.aborted) cancel();
  });
}

module.exports = { decodeImageInWorker, imageFormat, previewImageSource, MAX_IMAGE_BYTES, MAX_PIXELS };
