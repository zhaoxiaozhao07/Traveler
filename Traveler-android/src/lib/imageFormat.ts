/**
 * 纯 TypeScript 图片魔数检测与扩展名规范化工具（零原生依赖，可供组件与离线单元测试共用）。
 */

export const KNOWN_IMAGE_EXTENSIONS = new Set([
  'png',
  'jpg',
  'jpeg',
  'webp',
  'gif',
  'bmp',
  'heic',
]);

/**
 * 通过文件头魔数精确推导图片扩展名（用于将 mediaCache 的 .bin 缓存文件安全转换为系统相册可识别格式）。
 */
export function detectImageExtensionFromHeader(headerBytes: Uint8Array): string {
  if (headerBytes.byteLength >= 8) {
    // PNG: 89 50 4E 47
    if (
      headerBytes[0] === 0x89 &&
      headerBytes[1] === 0x50 &&
      headerBytes[2] === 0x4e &&
      headerBytes[3] === 0x47
    ) {
      return 'png';
    }
    // WEBP: RIFF....WEBP
    if (
      headerBytes[0] === 0x52 &&
      headerBytes[1] === 0x49 &&
      headerBytes[2] === 0x46 &&
      headerBytes[3] === 0x46 &&
      headerBytes.byteLength >= 12 &&
      headerBytes[8] === 0x57 &&
      headerBytes[9] === 0x45 &&
      headerBytes[10] === 0x42 &&
      headerBytes[11] === 0x50
    ) {
      return 'webp';
    }
  }
  if (headerBytes.byteLength >= 3) {
    // JPEG: FF D8 FF
    if (
      headerBytes[0] === 0xff &&
      headerBytes[1] === 0xd8 &&
      headerBytes[2] === 0xff
    ) {
      return 'jpg';
    }
    // GIF: 47 49 46
    if (
      headerBytes[0] === 0x47 &&
      headerBytes[1] === 0x49 &&
      headerBytes[2] === 0x46
    ) {
      return 'gif';
    }
  }
  return 'png';
}

export function mimeToImageExtension(mime: string): string {
  const lower = mime.toLowerCase();
  if (lower.includes('jpeg') || lower.includes('jpg')) {
    return 'jpg';
  }
  if (lower.includes('webp')) {
    return 'webp';
  }
  if (lower.includes('gif')) {
    return 'gif';
  }
  return 'png';
}
