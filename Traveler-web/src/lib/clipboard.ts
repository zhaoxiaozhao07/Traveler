/**
 * 通用剪贴板复制工具。
 * 优先调用现代浏览器 Clipboard API；在局域网 HTTP 非安全上下文或旧版移动端浏览器中，
 * 自动降级为离屏只读 textarea + document.execCommand('copy')，返回是否复制成功。
 */
export async function copyToClipboard(text: string): Promise<boolean> {
  if (!text) {
    return false;
  }

  // 1. 安全上下文下优先使用异步 Clipboard API
  if (
    typeof navigator !== 'undefined' &&
    navigator.clipboard &&
    typeof navigator.clipboard.writeText === 'function' &&
    (typeof window === 'undefined' || window.isSecureContext !== false)
  ) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // 权限被拒绝或失焦时自动回退至兼容方案
    }
  }

  // 2. 非安全上下文（如局域网 HTTP IP 直连）降级为 textarea + execCommand
  if (typeof document === 'undefined' || !document.body) {
    return false;
  }

  const previousActiveElement =
    document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;

  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.setAttribute('aria-hidden', 'true');
  textarea.style.position = 'fixed';
  textarea.style.top = '0';
  textarea.style.left = '-9999px';
  textarea.style.width = '1px';
  textarea.style.height = '1px';
  textarea.style.padding = '0';
  textarea.style.border = '0';
  textarea.style.outline = 'none';
  textarea.style.boxShadow = 'none';
  textarea.style.background = 'transparent';
  textarea.style.opacity = '0';
  textarea.style.pointerEvents = 'none';
  // 使用 16px 字号避免 iOS Safari 聚焦时触发页面自动放大
  textarea.style.fontSize = '16px';

  document.body.appendChild(textarea);

  let copied = false;
  try {
    textarea.focus({ preventScroll: true });
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    copied = document.execCommand('copy');
  } catch {
    copied = false;
  } finally {
    if (textarea.parentNode) {
      textarea.parentNode.removeChild(textarea);
    }
    if (previousActiveElement && typeof previousActiveElement.focus === 'function') {
      try {
        previousActiveElement.focus({ preventScroll: true });
      } catch {
        // 忽略恢复焦点时的异常
      }
    }
  }

  return copied;
}
