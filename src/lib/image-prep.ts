import type { Box2D } from "../types/audit.ts";

export type PreparedPage = {
  id: string;
  pageIndex: number;
  dataUrl: string;
  width: number;
  height: number;
  sizeBytes: number;
  sourceType: "image" | "pdf";
  fileName?: string;
  userMasked: boolean;
};

export const MAX_UPLOAD_PAGES = 3;
const MAX_LONG_EDGE = 1440;
const MAX_BYTES = 400_000;

export type CropRectPercent = { x: number; y: number; width: number; height: number };

function clampBox([top, left, bottom, right]: Box2D, width = 1000, height = 1000): Box2D {
  const clamp = (value: number, min: number, max: number) =>
    Math.min(max, Math.max(min, Math.round(value) || 0));
  const y = clamp(top, 0, height - 1);
  const x = clamp(left, 0, width - 1);
  return [y, x, clamp(bottom, y + 1, height), clamp(right, x + 1, width)];
}

export function box2dToPercentCrop(box2d: Box2D): CropRectPercent {
  const [top, left, bottom, right] = clampBox(box2d);
  return { x: left / 10, y: top / 10, width: (right - left) / 10, height: (bottom - top) / 10 };
}

export function percentCropToBox2d({ x, y, width, height }: CropRectPercent): Box2D {
  return clampBox([y * 10, x * 10, (y + height) * 10, (x + width) * 10]);
}

type ImageSource = HTMLCanvasElement | HTMLImageElement | ImageBitmap;
type JpegOptions = { maxLongEdge?: number; quality?: number; maxBytes?: number };
type Jpeg = Pick<PreparedPage, "dataUrl" | "width" | "height" | "sizeBytes">;

function makeCanvas(width: number, height: number) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d", { alpha: false });
  if (!context) throw new Error("浏览器无法处理图片。");
  return { canvas, context };
}

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("无法读取这张图片，请选择有效的照片。"));
    image.src = url;
  });
}

export function compressImageToJpeg(source: ImageSource, options: JpegOptions = {}): Jpeg {
  const {
    maxLongEdge = MAX_LONG_EDGE,
    quality = 0.82,
    maxBytes = MAX_BYTES,
  } = options;
  const sourceWidth = "naturalWidth" in source ? source.naturalWidth : source.width;
  const sourceHeight = "naturalHeight" in source ? source.naturalHeight : source.height;
  if (!sourceWidth || !sourceHeight || !Number.isFinite(maxLongEdge) || maxLongEdge < 1 ||
      !Number.isFinite(maxBytes) || maxBytes < 1 || !Number.isFinite(quality) ||
      quality < 0 || quality > 1) {
    throw new RangeError("图片尺寸或压缩参数无效。");
  }

  const longEdge = Math.max(sourceWidth, sourceHeight);
  const { canvas, context } = makeCanvas(1, 1);
  const qualities = [...new Set([quality, Math.min(quality, 0.72), Math.min(quality, 0.62)])];
  try {
    // Dense scans can exceed the cap even at 0.62. Reduce dimensions and retry.
    let edge = Math.min(longEdge, Math.floor(maxLongEdge));
    while (true) {
      canvas.width = Math.max(1, Math.round(sourceWidth * edge / longEdge));
      canvas.height = Math.max(1, Math.round(sourceHeight * edge / longEdge));
      context.fillStyle = "#fff";
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.imageSmoothingQuality = "high";
      context.drawImage(source, 0, 0, canvas.width, canvas.height);
      for (const encodingQuality of qualities) {
        const dataUrl = canvas.toDataURL("image/jpeg", encodingQuality);
        const prefix = "data:image/jpeg;base64,";
        if (!dataUrl.startsWith(prefix)) throw new Error("浏览器无法导出 JPEG。");
        const padding = dataUrl.endsWith("==") ? 2 : Number(dataUrl.endsWith("="));
        const sizeBytes = (dataUrl.length - prefix.length) * 3 / 4 - padding;
        if (sizeBytes < maxBytes) return { dataUrl, width: canvas.width, height: canvas.height, sizeBytes };
      }
      if (edge === 1) throw new Error("图片无法压缩到指定大小。");
      edge = Math.max(1, Math.floor(edge * 0.85));
    }
  } finally {
    canvas.width = canvas.height = 0;
  }
}

function prepared(jpeg: Jpeg, file: File, pageIndex: number, sourceType: PreparedPage["sourceType"]): PreparedPage {
  return {
    ...jpeg, pageIndex, sourceType, id: globalThis.crypto?.randomUUID?.() ??
      `page-${Date.now()}-${pageIndex}-${Math.random().toString(36).slice(2)}`,
    fileName: file.name, userMasked: false,
  };
}

export async function prepareImageFile(file: File, pageIndex: number): Promise<PreparedPage> {
  const url = URL.createObjectURL(file);
  try {
    return prepared(compressImageToJpeg(await loadImage(url)), file, pageIndex, "image");
  } finally {
    URL.revokeObjectURL(url);
  }
}

function pageLimit(value: number) {
  return Number.isNaN(value) ? 0 : Math.max(0, Math.min(MAX_UPLOAD_PAGES, Math.floor(value)));
}

function requirePageCapacity(count: number, remaining: number, source: string) {
  if (count > remaining) {
    const limit = remaining ? `最多还能添加 ${remaining} 页` : "已达页数上限";
    throw new RangeError(`${source}，${limit}。本次选择的文件均未导入，请减少页数后重试。`);
  }
}

export async function renderPdfFileToPages(file: File, startPageIndex = 0, maxPages = MAX_UPLOAD_PAGES): Promise<PreparedPage[]> {
  const start = pageLimit(startPageIndex);
  const limit = Math.min(pageLimit(maxPages), MAX_UPLOAD_PAGES - start);
  requirePageCapacity(1, limit, "无法添加 PDF");
  if (typeof window === "undefined") throw new Error("请在浏览器中打开 PDF。");

  const pdfjsLib = await import("pdfjs-dist");
  pdfjsLib.GlobalWorkerOptions.workerSrc = new URL("pdfjs-dist/build/pdf.worker.min.mjs", import.meta.url).toString();
  const task = pdfjsLib.getDocument({
    data: await file.arrayBuffer(), isEvalSupported: false,
    cMapUrl: "/pdfjs/cmaps/", cMapPacked: true,
  });
  try {
    const pdf = await task.promise;
    requirePageCapacity(pdf.numPages, limit, `《${file.name}》共 ${pdf.numPages} 页`);
    const pages: PreparedPage[] = [];
    for (let i = 0; i < pdf.numPages; i++) {
      const page = await pdf.getPage(i + 1);
      const original = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: MAX_LONG_EDGE / Math.max(original.width, original.height) });
      const { canvas, context } = makeCanvas(
        Math.max(1, Math.ceil(viewport.width)),
        Math.max(1, Math.ceil(viewport.height)),
      );
      try {
        await page.render({ canvasContext: context, viewport, background: "#fff" }).promise;
        pages.push(prepared(compressImageToJpeg(canvas), file, start + i, "pdf"));
      } finally {
        canvas.width = canvas.height = 0;
        page.cleanup();
      }
    }
    return pages;
  } finally {
    await task.destroy();
  }
}

export async function prepareUploadFiles(
  files: FileList | File[], existingCount = 0, maxTotalPages = MAX_UPLOAD_PAGES,
): Promise<PreparedPage[]> {
  const pages: PreparedPage[] = [];
  const existing = pageLimit(existingCount);
  const capacity = Math.max(0, pageLimit(maxTotalPages) - existing);
  requirePageCapacity(files.length, capacity, `已选择 ${files.length} 个文件`);
  for (const file of Array.from(files)) {
    const nextIndex = existing + pages.length;
    requirePageCapacity(pages.length + 1, capacity, `所选文件至少有 ${pages.length + 1} 页`);
    if (file.type.toLowerCase() === "application/pdf" || /\.pdf$/i.test(file.name)) {
      pages.push(...await renderPdfFileToPages(file, nextIndex, capacity - pages.length));
    } else {
      pages.push(await prepareImageFile(file, nextIndex));
    }
  }
  return pages;
}

export async function cropPageByBox2d(page: PreparedPage, box2d: Box2D): Promise<PreparedPage> {
  const image = await loadImage(page.dataUrl);
  // OCR can return fractional coordinates. Round outwards only after projecting to pixels.
  const [top, left, bottom, right] = box2d;
  const [y, x, endY, endX] = clampBox([
    Math.floor(top * page.height / 1000), Math.floor(left * page.width / 1000),
    Math.ceil(bottom * page.height / 1000), Math.ceil(right * page.width / 1000),
  ], page.width, page.height);
  const width = endX - x, height = endY - y;
  const { canvas, context } = makeCanvas(width, height);
  try {
    context.drawImage(image, x, y, width, height, 0, 0, width, height);
    return { ...page, ...compressImageToJpeg(canvas) };
  } finally {
    canvas.width = canvas.height = 0;
  }
}

export async function applyMaskStrokesToPage(page: PreparedPage, maskCanvas: HTMLCanvasElement): Promise<PreparedPage> {
  const image = await loadImage(page.dataUrl);
  const { canvas, context } = makeCanvas(page.width, page.height);
  try {
    context.drawImage(image, 0, 0, page.width, page.height);
    context.drawImage(maskCanvas, 0, 0, page.width, page.height);
    return { ...page, ...compressImageToJpeg(canvas), userMasked: true };
  } finally {
    canvas.width = canvas.height = 0;
  }
}

export async function rotatePage90(page: PreparedPage): Promise<PreparedPage> {
  const image = await loadImage(page.dataUrl);
  const srcWidth = image.naturalWidth || page.width;
  const srcHeight = image.naturalHeight || page.height;
  const { canvas, context } = makeCanvas(srcHeight, srcWidth);
  try {
    context.fillStyle = "#fff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.translate(canvas.width, 0);
    context.rotate(Math.PI / 2);
    context.drawImage(image, 0, 0, srcWidth, srcHeight);
    return { ...page, ...compressImageToJpeg(canvas) };
  } finally {
    canvas.width = canvas.height = 0;
  }
}

export function captureVideoFrameToPage(video: HTMLVideoElement, pageIndex: number): PreparedPage {
  const width = video.videoWidth;
  const height = video.videoHeight;
  if (!width || !height) throw new Error("相机画面尚未就绪，请稍候再拍。");
  const { canvas, context } = makeCanvas(width, height);
  try {
    context.drawImage(video, 0, 0, width, height);
    const jpeg = compressImageToJpeg(canvas);
    return {
      ...jpeg,
      pageIndex,
      sourceType: "image",
      id: globalThis.crypto?.randomUUID?.() ?? `cam-${Date.now()}-${pageIndex}-${Math.random().toString(36).slice(2)}`,
      fileName: `capture-${pageIndex + 1}.jpg`,
      userMasked: false,
    };
  } finally {
    canvas.width = canvas.height = 0;
  }
}
