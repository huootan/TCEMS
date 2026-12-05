import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
  X,
  Check,
  RotateCcw,
  RotateCw,
  FlipHorizontal2,
  FlipVertical2,
  Crop,
  Sun,
  Contrast,
  RefreshCw,
  Upload,
  AlertCircle,
} from 'lucide-react';

const ASPECT_OPTIONS = [
  { id: 'free', label: '自由比例', ratio: null },
  { id: '1:1', label: '1:1 正方', ratio: 1 },
  { id: '4:3', label: '4:3 標準', ratio: 4 / 3 },
  { id: '16:9', label: '16:9 寬螢幕', ratio: 16 / 9 },
];

const DEFAULT_CROP = { x: 0, y: 0, w: 1, h: 1 };
const MIN_CROP_FRACTION = 0.08;
const MAX_OUTPUT_DIM = 800;
const MAX_BASE64_LENGTH = 360000; // ~270KB binary, well within Firestore 1MB doc limit

function computeCenteredCropForRatio(transW, transH, targetRatio) {
  if (!targetRatio || !transW || !transH) {
    return { ...DEFAULT_CROP };
  }
  const currentRatio = transW / transH;
  if (currentRatio > targetRatio) {
    const w = targetRatio / currentRatio;
    return { x: (1 - w) / 2, y: 0, w, h: 1 };
  }
  const h = currentRatio / targetRatio;
  return { x: 0, y: (1 - h) / 2, w: 1, h };
}

function applyBrightnessContrastPixels(ctx, width, height, brightness, contrast) {
  if (brightness === 100 && contrast === 100) return;
  const imageData = ctx.getImageData(0, 0, width, height);
  const data = imageData.data;
  const bFactor = brightness / 100;
  const cFactor = contrast / 100;
  for (let i = 0; i < data.length; i += 4) {
    for (let c = 0; c < 3; c++) {
      let val = data[i + c] * bFactor;
      val = (val - 128) * cFactor + 128;
      data[i + c] = val < 0 ? 0 : val > 255 ? 255 : val;
    }
  }
  ctx.putImageData(imageData, 0, 0);
}

function drawTransformedImage(canvas, img, rotation, flipH, flipV, brightness, contrast) {
  const natW = img.naturalWidth || img.width;
  const natH = img.naturalHeight || img.height;
  const isRotated90 = rotation === 90 || rotation === 270;
  const transW = isRotated90 ? natH : natW;
  const transH = isRotated90 ? natW : natH;

  canvas.width = transW;
  canvas.height = transH;
  const ctx = canvas.getContext('2d');
  ctx.save();
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, transW, transH);

  const supportsFilter = typeof ctx.filter === 'string';
  if (supportsFilter && (brightness !== 100 || contrast !== 100)) {
    ctx.filter = `brightness(${brightness}%) contrast(${contrast}%)`;
  }

  ctx.translate(transW / 2, transH / 2);
  ctx.rotate((rotation * Math.PI) / 180);
  ctx.scale(flipH ? -1 : 1, flipV ? -1 : 1);
  ctx.drawImage(img, -natW / 2, -natH / 2, natW, natH);
  ctx.restore();

  if (!supportsFilter && (brightness !== 100 || contrast !== 100)) {
    try {
      applyBrightnessContrastPixels(ctx, transW, transH, brightness, contrast);
    } catch {
      // Ignore pixel read error on cross-origin images
    }
  }

  return { transW, transH };
}

export default function ImageEditorModal({
  isOpen,
  imageSrc,
  onCancel,
  onApply,
  onReplaceFile,
}) {
  const [loadedImg, setLoadedImg] = useState(null);
  const [loadError, setLoadError] = useState('');
  const [rotation, setRotation] = useState(0);
  const [flipH, setFlipH] = useState(false);
  const [flipV, setFlipV] = useState(false);
  const [brightness, setBrightness] = useState(100);
  const [contrast, setContrast] = useState(100);
  const [aspectId, setAspectId] = useState('free');
  const [crop, setCrop] = useState(DEFAULT_CROP);
  const [transSize, setTransSize] = useState({ w: 0, h: 0 });
  const [exportError, setExportError] = useState('');
  const [isApplying, setIsApplying] = useState(false);

  const previewCanvasRef = useRef(null);
  const overlayRef = useRef(null);
  const dragStateRef = useRef(null);
  const replaceInputRef = useRef(null);

  // Reset edit state whenever modal opens with a new source image
  useEffect(() => {
    if (!isOpen || !imageSrc) return;

    let cancelled = false;
    setLoadedImg(null);
    setLoadError('');
    setExportError('');
    setRotation(0);
    setFlipH(false);
    setFlipV(false);
    setBrightness(100);
    setContrast(100);
    setAspectId('free');
    setCrop(DEFAULT_CROP);

    const loadImage = (useCors) => {
      const img = new Image();
      if (useCors && !imageSrc.startsWith('data:') && !imageSrc.startsWith('blob:')) {
        img.crossOrigin = 'anonymous';
      }
      img.onload = () => {
        if (cancelled) return;
        setLoadedImg(img);
        setTransSize({ w: img.naturalWidth, h: img.naturalHeight });
      };
      img.onerror = () => {
        if (cancelled) return;
        if (useCors) {
          loadImage(false);
        } else {
          setLoadError('無法載入圖片，請重新選擇圖片檔案。');
        }
      };
      img.src = imageSrc;
    };

    loadImage(true);
    return () => {
      cancelled = true;
    };
  }, [isOpen, imageSrc]);

  // Render preview canvas whenever image or transform changes
  useEffect(() => {
    if (!loadedImg || !previewCanvasRef.current) return;
    const canvas = previewCanvasRef.current;
    const natW = loadedImg.naturalWidth;
    const natH = loadedImg.naturalHeight;
    const isRotated90 = rotation === 90 || rotation === 270;
    const transW = isRotated90 ? natH : natW;
    const transH = isRotated90 ? natW : natH;
    setTransSize({ w: transW, h: transH });

    // Scale preview canvas cleanly for crisp rendering without huge memory usage
    const maxPreviewDim = 900;
    const scale = Math.min(1, maxPreviewDim / Math.max(transW, transH));
    const drawW = Math.max(1, Math.round(transW * scale));
    const drawH = Math.max(1, Math.round(transH * scale));

    canvas.width = drawW;
    canvas.height = drawH;
    const ctx = canvas.getContext('2d');
    ctx.save();
    ctx.fillStyle = '#1e293b';
    ctx.fillRect(0, 0, drawW, drawH);

    ctx.translate(drawW / 2, drawH / 2);
    ctx.rotate((rotation * Math.PI) / 180);
    ctx.scale(flipH ? -1 : 1, flipV ? -1 : 1);
    ctx.drawImage(
      loadedImg,
      (-natW * scale) / 2,
      (-natH * scale) / 2,
      natW * scale,
      natH * scale
    );
    ctx.restore();
  }, [loadedImg, rotation, flipH, flipV]);

  const currentAspectRatio =
    ASPECT_OPTIONS.find((opt) => opt.id === aspectId)?.ratio ?? null;

  const handleRotate = (delta) => {
    const nextRot = (rotation + delta + 360) % 360;
    setRotation(nextRot);
    if (loadedImg) {
      const isRotated90 = nextRot === 90 || nextRot === 270;
      const nextW = isRotated90 ? loadedImg.naturalHeight : loadedImg.naturalWidth;
      const nextH = isRotated90 ? loadedImg.naturalWidth : loadedImg.naturalHeight;
      setCrop(computeCenteredCropForRatio(nextW, nextH, currentAspectRatio));
    }
  };

  const handleAspectSelect = (newAspectId) => {
    setAspectId(newAspectId);
    const targetRatio =
      ASPECT_OPTIONS.find((opt) => opt.id === newAspectId)?.ratio ?? null;
    setCrop(computeCenteredCropForRatio(transSize.w, transSize.h, targetRatio));
  };

  const handleResetAll = () => {
    setRotation(0);
    setFlipH(false);
    setFlipV(false);
    setBrightness(100);
    setContrast(100);
    setAspectId('free');
    setCrop(DEFAULT_CROP);
    setExportError('');
  };

  const handlePointerDown = (mode) => (e) => {
    if (!overlayRef.current) return;
    e.preventDefault();
    e.stopPropagation();
    const rect = overlayRef.current.getBoundingClientRect();
    if (!rect.width || !rect.height) return;

    e.currentTarget.setPointerCapture(e.pointerId);
    dragStateRef.current = {
      mode,
      startX: e.clientX,
      startY: e.clientY,
      initCrop: { ...crop },
      rect,
    };
  };

  const handlePointerMove = useCallback(
    (e) => {
      const state = dragStateRef.current;
      if (!state) return;
      e.preventDefault();

      const { mode, startX, startY, initCrop, rect } = state;
      const dx = (e.clientX - startX) / rect.width;
      const dy = (e.clientY - startY) / rect.height;

      const minW = Math.max(MIN_CROP_FRACTION, 36 / rect.width);
      const minH = Math.max(MIN_CROP_FRACTION, 36 / rect.height);

      if (mode === 'move') {
        const nextX = Math.max(0, Math.min(1 - initCrop.w, initCrop.x + dx));
        const nextY = Math.max(0, Math.min(1 - initCrop.h, initCrop.y + dy));
        setCrop({ ...initCrop, x: nextX, y: nextY });
        return;
      }

      if (currentAspectRatio && transSize.w && transSize.h) {
        // Locked aspect ratio using opposite corner as fixed anchor
        const normRatio = currentAspectRatio * (transSize.h / transSize.w);
        let ax, ay, signX, signY, maxW, maxH;

        if (mode === 'se') {
          ax = initCrop.x;
          ay = initCrop.y;
          signX = 1;
          signY = 1;
          maxW = 1 - ax;
          maxH = 1 - ay;
        } else if (mode === 'sw') {
          ax = initCrop.x + initCrop.w;
          ay = initCrop.y;
          signX = -1;
          signY = 1;
          maxW = ax;
          maxH = 1 - ay;
        } else if (mode === 'ne') {
          ax = initCrop.x;
          ay = initCrop.y + initCrop.h;
          signX = 1;
          signY = -1;
          maxW = 1 - ax;
          maxH = ay;
        } else {
          // nw
          ax = initCrop.x + initCrop.w;
          ay = initCrop.y + initCrop.h;
          signX = -1;
          signY = -1;
          maxW = ax;
          maxH = ay;
        }

        const rawW = initCrop.w + signX * dx;
        const rawH = initCrop.h + signY * dy;
        let w, h;
        if (Math.abs(dx) >= Math.abs(dy)) {
          w = rawW;
          h = w / normRatio;
        } else {
          h = rawH;
          w = h * normRatio;
        }

        const minWForRatio = Math.max(minW, minH * normRatio);
        const maxWForRatio = Math.min(maxW, maxH * normRatio);

        w = Math.min(maxWForRatio, Math.max(minWForRatio, w));
        h = w / normRatio;

        const x = signX > 0 ? ax : ax - w;
        const y = signY > 0 ? ay : ay - h;
        setCrop({ x, y, w, h });
        return;
      }

      // Free aspect ratio resizing
      let left = initCrop.x;
      let top = initCrop.y;
      let right = initCrop.x + initCrop.w;
      let bottom = initCrop.y + initCrop.h;

      if (mode.includes('w')) {
        left = Math.max(0, Math.min(right - minW, initCrop.x + dx));
      }
      if (mode.includes('e')) {
        right = Math.min(1, Math.max(left + minW, initCrop.x + initCrop.w + dx));
      }
      if (mode.includes('n')) {
        top = Math.max(0, Math.min(bottom - minH, initCrop.y + dy));
      }
      if (mode.includes('s')) {
        bottom = Math.min(1, Math.max(top + minH, initCrop.y + initCrop.h + dy));
      }

      setCrop({ x: left, y: top, w: right - left, h: bottom - top });
    },
    [currentAspectRatio, transSize]
  );

  const handlePointerUp = useCallback(() => {
    dragStateRef.current = null;
  }, []);

  const handleApplyEdit = () => {
    if (!loadedImg) return;
    setIsApplying(true);
    setExportError('');

    try {
      const fullCanvas = document.createElement('canvas');
      const { transW, transH } = drawTransformedImage(
        fullCanvas,
        loadedImg,
        rotation,
        flipH,
        flipV,
        brightness,
        contrast
      );

      const sx = Math.max(0, Math.round(crop.x * transW));
      const sy = Math.max(0, Math.round(crop.y * transH));
      const sw = Math.max(1, Math.min(transW - sx, Math.round(crop.w * transW)));
      const sh = Math.max(1, Math.min(transH - sy, Math.round(crop.h * transH)));

      let outDimLimit = MAX_OUTPUT_DIM;
      let dataUrl = '';

      // Compress iteratively to keep comfortably inside Firestore's 1MB document limit
      const attempts = [
        { maxDim: 800, quality: 0.82 },
        { maxDim: 800, quality: 0.72 },
        { maxDim: 720, quality: 0.65 },
        { maxDim: 600, quality: 0.58 },
        { maxDim: 480, quality: 0.5 },
      ];

      for (const attempt of attempts) {
        outDimLimit = attempt.maxDim;
        const scale = Math.min(1, outDimLimit / Math.max(sw, sh));
        const outW = Math.max(1, Math.round(sw * scale));
        const outH = Math.max(1, Math.round(sh * scale));

        const outCanvas = document.createElement('canvas');
        outCanvas.width = outW;
        outCanvas.height = outH;
        const outCtx = outCanvas.getContext('2d');
        outCtx.fillStyle = '#ffffff';
        outCtx.fillRect(0, 0, outW, outH);
        outCtx.drawImage(fullCanvas, sx, sy, sw, sh, 0, 0, outW, outH);

        dataUrl = outCanvas.toDataURL('image/jpeg', attempt.quality);
        if (dataUrl.length <= MAX_BASE64_LENGTH) {
          break;
        }
      }

      onApply(dataUrl);
    } catch (err) {
      console.error('Image edit export error:', err);
      setExportError(
        '無法匯出編輯後的圖片（若為外部連結圖片，受瀏覽器安全限制無法直接裁切，請點擊「更換圖片」上傳本機檔案）。'
      );
    } finally {
      setIsApplying(false);
    }
  };

  if (!isOpen) return null;

  const estimatedOutW = transSize.w
    ? Math.min(MAX_OUTPUT_DIM, Math.max(1, Math.round(crop.w * transSize.w)))
    : 0;
  const estimatedOutH = transSize.h
    ? Math.min(MAX_OUTPUT_DIM, Math.max(1, Math.round(crop.h * transSize.h)))
    : 0;

  return (
    <div
      className="fixed inset-0 bg-black/75 backdrop-blur-sm flex items-center justify-center z-[60] p-2 sm:p-4"
      onClick={onCancel}
    >
      <div
        className="bg-white rounded-xl shadow-2xl w-full max-w-3xl overflow-hidden flex flex-col max-h-[94vh]"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="bg-slate-800 px-4 py-3 text-white flex justify-between items-center shrink-0">
          <h3 className="font-bold text-base sm:text-lg flex items-center gap-2">
            <Crop size={18} className="text-blue-400" /> 圖片編輯器
          </h3>
          <div className="flex items-center gap-2">
            {onReplaceFile && (
              <>
                <input
                  ref={replaceInputRef}
                  type="file"
                  accept="image/*"
                  className="hidden"
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (file) {
                      onReplaceFile(file);
                    }
                    e.target.value = '';
                  }}
                />
                <button
                  type="button"
                  onClick={() => replaceInputRef.current?.click()}
                  className="text-xs bg-slate-700 hover:bg-slate-600 text-slate-100 px-2.5 py-1.5 rounded-md flex items-center gap-1 transition-colors"
                >
                  <Upload size={14} /> 更換圖片
                </button>
              </>
            )}
            <button
              type="button"
              onClick={onCancel}
              className="text-slate-300 hover:text-white p-1 transition-colors"
              aria-label="關閉圖片編輯器"
            >
              <X size={20} />
            </button>
          </div>
        </div>

        {/* Canvas Workspace */}
        <div className="bg-slate-900 p-4 flex-1 min-h-[240px] flex flex-col items-center justify-center overflow-hidden">
          {loadError ? (
            <div className="text-red-300 flex flex-col items-center gap-2 text-sm text-center p-6">
              <AlertCircle size={32} />
              <p>{loadError}</p>
            </div>
          ) : !loadedImg ? (
            <div className="text-slate-400 text-sm">載入圖片中...</div>
          ) : (
            <div
              ref={overlayRef}
              className="relative inline-block overflow-hidden select-none touch-none rounded shadow-lg max-w-full"
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerCancel={handlePointerUp}
            >
              <canvas
                ref={previewCanvasRef}
                style={{
                  filter: `brightness(${brightness}%) contrast(${contrast}%)`,
                }}
                className="block max-w-full max-h-[42vh] sm:max-h-[46vh] w-auto h-auto"
              />

              {/* Interactive Crop Box */}
              <div
                style={{
                  left: `${crop.x * 100}%`,
                  top: `${crop.y * 100}%`,
                  width: `${crop.w * 100}%`,
                  height: `${crop.h * 100}%`,
                  boxShadow: '0 0 0 9999px rgba(0, 0, 0, 0.55)',
                }}
                className="absolute border-2 border-white cursor-move"
                onPointerDown={handlePointerDown('move')}
              >
                {/* Rule of thirds guide lines */}
                <div className="absolute inset-0 pointer-events-none grid grid-cols-3 grid-rows-3">
                  <div className="border-r border-b border-white/30" />
                  <div className="border-r border-b border-white/30" />
                  <div className="border-b border-white/30" />
                  <div className="border-r border-b border-white/30" />
                  <div className="border-r border-b border-white/30" />
                  <div className="border-b border-white/30" />
                  <div className="border-r border-white/30" />
                  <div className="border-r border-white/30" />
                  <div />
                </div>

                {/* Corner Handles */}
                <div
                  onPointerDown={handlePointerDown('nw')}
                  className="absolute -top-3 -left-3 w-7 h-7 flex items-center justify-center cursor-nwse-resize"
                >
                  <span className="w-3.5 h-3.5 bg-white border-2 border-blue-600 rounded-sm shadow" />
                </div>
                <div
                  onPointerDown={handlePointerDown('ne')}
                  className="absolute -top-3 -right-3 w-7 h-7 flex items-center justify-center cursor-nesw-resize"
                >
                  <span className="w-3.5 h-3.5 bg-white border-2 border-blue-600 rounded-sm shadow" />
                </div>
                <div
                  onPointerDown={handlePointerDown('sw')}
                  className="absolute -bottom-3 -left-3 w-7 h-7 flex items-center justify-center cursor-nesw-resize"
                >
                  <span className="w-3.5 h-3.5 bg-white border-2 border-blue-600 rounded-sm shadow" />
                </div>
                <div
                  onPointerDown={handlePointerDown('se')}
                  className="absolute -bottom-3 -right-3 w-7 h-7 flex items-center justify-center cursor-nwse-resize"
                >
                  <span className="w-3.5 h-3.5 bg-white border-2 border-blue-600 rounded-sm shadow" />
                </div>
              </div>
            </div>
          )}

          {loadedImg && (
            <p className="text-xs text-slate-400 mt-2">
              拖曳白框可移動裁切範圍，拖曳四角可縮放裁切區域
              {estimatedOutW > 0 && `（預估輸出約 ${estimatedOutW} × ${estimatedOutH} px）`}
            </p>
          )}
        </div>

        {/* Controls Panel */}
        <div className="p-4 bg-slate-50 border-t border-slate-200 space-y-3 overflow-y-auto shrink-0">
          {exportError && (
            <div className="p-2.5 bg-red-50 border border-red-200 text-red-700 text-xs rounded-lg flex items-start gap-2">
              <AlertCircle size={16} className="shrink-0 mt-0.5" />
              <span>{exportError}</span>
            </div>
          )}

          {/* Transform & Aspect Row */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => handleRotate(-90)}
                className="px-2.5 py-1.5 bg-white hover:bg-slate-100 border border-slate-300 rounded-lg text-xs font-medium text-slate-700 flex items-center gap-1 transition-colors"
                title="向左旋轉 90°"
              >
                <RotateCcw size={14} /> 左轉
              </button>
              <button
                type="button"
                onClick={() => handleRotate(90)}
                className="px-2.5 py-1.5 bg-white hover:bg-slate-100 border border-slate-300 rounded-lg text-xs font-medium text-slate-700 flex items-center gap-1 transition-colors"
                title="向右旋轉 90°"
              >
                <RotateCw size={14} /> 右轉
              </button>
              <button
                type="button"
                onClick={() => setFlipH((prev) => !prev)}
                className={`px-2.5 py-1.5 border rounded-lg text-xs font-medium flex items-center gap-1 transition-colors ${
                  flipH
                    ? 'bg-blue-50 border-blue-400 text-blue-700'
                    : 'bg-white hover:bg-slate-100 border-slate-300 text-slate-700'
                }`}
                title="水平翻轉"
              >
                <FlipHorizontal2 size={14} /> 水平翻轉
              </button>
              <button
                type="button"
                onClick={() => setFlipV((prev) => !prev)}
                className={`px-2.5 py-1.5 border rounded-lg text-xs font-medium flex items-center gap-1 transition-colors ${
                  flipV
                    ? 'bg-blue-50 border-blue-400 text-blue-700'
                    : 'bg-white hover:bg-slate-100 border-slate-300 text-slate-700'
                }`}
                title="垂直翻轉"
              >
                <FlipVertical2 size={14} /> 垂直翻轉
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {ASPECT_OPTIONS.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => handleAspectSelect(opt.id)}
                  className={`px-2.5 py-1.5 border rounded-lg text-xs font-medium transition-colors ${
                    aspectId === opt.id
                      ? 'bg-blue-600 border-blue-600 text-white shadow-sm'
                      : 'bg-white hover:bg-slate-100 border-slate-300 text-slate-600'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
              <button
                type="button"
                onClick={handleResetAll}
                className="px-2.5 py-1.5 bg-white hover:bg-slate-100 border border-slate-300 rounded-lg text-xs font-medium text-slate-600 flex items-center gap-1 transition-colors"
                title="重設所有調整"
              >
                <RefreshCw size={13} /> 重設
              </button>
            </div>
          </div>

          {/* Brightness & Contrast Sliders */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 bg-white p-3 rounded-lg border border-slate-200">
            <label className="flex items-center gap-2 text-xs text-slate-600">
              <Sun size={15} className="text-amber-500 shrink-0" />
              <span className="w-10 shrink-0 font-medium">亮度</span>
              <input
                type="range"
                min="60"
                max="150"
                value={brightness}
                onChange={(e) => setBrightness(Number(e.target.value))}
                className="flex-1 accent-blue-600"
              />
              <span className="w-10 text-right font-mono text-slate-500">{brightness}%</span>
            </label>
            <label className="flex items-center gap-2 text-xs text-slate-600">
              <Contrast size={15} className="text-slate-600 shrink-0" />
              <span className="w-10 shrink-0 font-medium">對比</span>
              <input
                type="range"
                min="60"
                max="150"
                value={contrast}
                onChange={(e) => setContrast(Number(e.target.value))}
                className="flex-1 accent-blue-600"
              />
              <span className="w-10 text-right font-mono text-slate-500">{contrast}%</span>
            </label>
          </div>

          {/* Footer Actions */}
          <div className="flex justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={onCancel}
              className="px-4 py-2 border border-slate-300 bg-white hover:bg-slate-100 text-slate-700 rounded-lg text-sm font-medium transition-colors"
            >
              取消
            </button>
            <button
              type="button"
              disabled={!loadedImg || isApplying}
              onClick={handleApplyEdit}
              className="px-5 py-2 bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white rounded-lg text-sm font-medium flex items-center gap-1.5 shadow-sm transition-colors"
            >
              <Check size={16} /> {isApplying ? '處理中...' : '套用並壓縮圖片'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
