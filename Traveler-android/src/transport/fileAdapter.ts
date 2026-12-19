/**
 * 跨运行时本地文件 I/O 适配层。
 * - React Native (Android) 运行时：优先使用 expo-file-system（及 expo-file-system/next 流式写入）完成分块读与原子落盘；
 * - Node / Vitest 运行时：透明使用 node:fs 执行真实分块读与临时文件原子重命名，支撑本地端到端实测。
 */

import { generateUuid } from '@/lib/utils';
import { decodeBase64, encodeBase64 } from '@/transport/crypto/primitives';

interface ExpoFileSystemModule {
  cacheDirectory: string | null;
  documentDirectory: string | null;
  EncodingType?: { Base64: string; UTF8: string };
  getInfoAsync(
    fileUri: string,
    options?: { size?: boolean },
  ): Promise<{ exists: boolean; size?: number; isDirectory?: boolean }>;
  makeDirectoryAsync(
    fileUri: string,
    options?: { intermediates?: boolean },
  ): Promise<void>;
  readAsStringAsync(
    fileUri: string,
    options?: { encoding?: string; position?: number; length?: number },
  ): Promise<string>;
  writeAsStringAsync(
    fileUri: string,
    contents: string,
    options?: { encoding?: string },
  ): Promise<void>;
  moveAsync(options: { from: string; to: string }): Promise<void>;
  deleteAsync(fileUri: string, options?: { idempotent?: boolean }): Promise<void>;
  createDownloadResumable?: (
    uri: string,
    fileUri: string,
    options?: { headers?: Record<string, string> },
  ) => {
    downloadAsync: () => Promise<
      | {
          uri: string;
          status: number;
          headers: Record<string, string>;
          mimeType: string | null;
        }
      | undefined
    >;
    cancelAsync: () => Promise<void>;
  };
}

interface ExpoNextFileHandleLike {
  writeBytes(bytes: Uint8Array): void;
  close(): void;
}

interface ExpoNextFileLike {
  create(options?: { overwrite?: boolean; intermediates?: boolean }): void;
  open(): ExpoNextFileHandleLike;
}

interface ExpoNextModule {
  File?: new (uri: string) => ExpoNextFileLike;
}

interface NodeFsModule {
  promises: {
    mkdir(path: string, options?: { recursive?: boolean }): Promise<string | undefined>;
    stat(path: string): Promise<{ size: number; isDirectory(): boolean }>;
    open(
      path: string,
      flags: string,
    ): Promise<{
      read(
        buffer: Uint8Array,
        offset: number,
        length: number,
        position: number | null,
      ): Promise<{ bytesRead: number }>;
      write(
        buffer: Uint8Array,
        offset?: number,
        length?: number,
      ): Promise<{ bytesWritten: number }>;
      close(): Promise<void>;
    }>;
    readFile(path: string): Promise<Uint8Array>;
    writeFile(path: string, data: Uint8Array): Promise<void>;
    rename(oldPath: string, newPath: string): Promise<void>;
    unlink(path: string): Promise<void>;
    rm(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>;
  };
}

interface NodePathModule {
  dirname(p: string): string;
  join(...paths: string[]): string;
  resolve(...paths: string[]): string;
}

interface NodeOsModule {
  tmpdir(): string;
}

export function isReactNativeRuntime(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    typeof navigator.product === 'string' &&
    navigator.product === 'ReactNative'
  );
}

let cachedExpoFs: ExpoFileSystemModule | null | undefined;
let cachedExpoNext: ExpoNextModule | null | undefined;
let cachedNodeFs: NodeFsModule | null | undefined;
let cachedNodePath: NodePathModule | null | undefined;
let cachedNodeOs: NodeOsModule | null | undefined;

export function getExpoFileSystem(): ExpoFileSystemModule | null {
  if (cachedExpoFs !== undefined) {
    return cachedExpoFs;
  }
  if (!isReactNativeRuntime()) {
    cachedExpoFs = null;
    return null;
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    cachedExpoFs = require('expo-file-system') as ExpoFileSystemModule;
  } catch {
    cachedExpoFs = null;
  }
  return cachedExpoFs;
}

function getExpoNextFileSystem(): ExpoNextModule | null {
  if (cachedExpoNext !== undefined) {
    return cachedExpoNext;
  }
  if (!isReactNativeRuntime()) {
    cachedExpoNext = null;
    return null;
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    cachedExpoNext = require('expo-file-system/next') as ExpoNextModule;
  } catch {
    cachedExpoNext = null;
  }
  return cachedExpoNext;
}

function getNodeFs(): NodeFsModule | null {
  if (cachedNodeFs !== undefined) {
    return cachedNodeFs;
  }
  if (isReactNativeRuntime()) {
    cachedNodeFs = null;
    return null;
  }
  try {
    // 使用间接模块名避免 Metro 静态打包器解析 Node 内置模块
    const fsMod = 'fs';
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    cachedNodeFs = require(fsMod) as NodeFsModule;
  } catch {
    cachedNodeFs = null;
  }
  return cachedNodeFs;
}

function getNodePath(): NodePathModule | null {
  if (cachedNodePath !== undefined) {
    return cachedNodePath;
  }
  if (isReactNativeRuntime()) {
    cachedNodePath = null;
    return null;
  }
  try {
    const pathMod = 'path';
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    cachedNodePath = require(pathMod) as NodePathModule;
  } catch {
    cachedNodePath = null;
  }
  return cachedNodePath;
}

function getNodeOs(): NodeOsModule | null {
  if (cachedNodeOs !== undefined) {
    return cachedNodeOs;
  }
  if (isReactNativeRuntime()) {
    cachedNodeOs = null;
    return null;
  }
  try {
    const osMod = 'os';
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    cachedNodeOs = require(osMod) as NodeOsModule;
  } catch {
    cachedNodeOs = null;
  }
  return cachedNodeOs;
}

/**
 * 将 file:// URI 转换为 Node 可识别的本地文件系统路径（兼容 Windows 盘符路径）。
 */
export function uriToNodePath(uriOrPath: string): string {
  if (!uriOrPath.startsWith('file://')) {
    return uriOrPath;
  }
  let stripped = decodeURIComponent(uriOrPath.slice('file://'.length));
  // Windows 场景下 file:///D:/foo 去除开头多余的斜杠
  if (/^\/[A-Za-z]:/.test(stripped)) {
    stripped = stripped.slice(1);
  }
  return stripped;
}

/**
 * 将本地路径规范化为带尾部斜杠的目录 URI（用于 expo-file-system 与缓存路径拼接）。
 */
export function ensureTrailingSlash(dirUri: string): string {
  return dirUri.endsWith('/') ? dirUri : `${dirUri}/`;
}

/**
 * 获取当前运行时的应用私有缓存目录 URI（带尾部斜杠）。
 */
export function getCacheDirectoryUri(): string {
  const expoFs = getExpoFileSystem();
  if (expoFs?.cacheDirectory) {
    return ensureTrailingSlash(expoFs.cacheDirectory);
  }
  const nodeOs = getNodeOs();
  const nodePath = getNodePath();
  if (nodeOs && nodePath) {
    const dir = nodePath.join(nodeOs.tmpdir(), 'traveler-android-cache').replace(/\\/g, '/');
    const prefix = dir.startsWith('/') ? 'file://' : 'file:///';
    return ensureTrailingSlash(`${prefix}${dir}`);
  }
  return 'file:///tmp/traveler-android-cache/';
}

/**
 * 确保指定文件路径的父目录存在。
 */
export async function ensureParentDirectory(fileUri: string): Promise<void> {
  const expoFs = getExpoFileSystem();
  if (expoFs) {
    const idx = fileUri.lastIndexOf('/');
    if (idx > 'file://'.length) {
      const parent = fileUri.slice(0, idx + 1);
      await expoFs.makeDirectoryAsync(parent, { intermediates: true });
    }
    return;
  }

  const fs = getNodeFs();
  const path = getNodePath();
  if (fs && path) {
    const nativePath = uriToNodePath(fileUri);
    await fs.promises.mkdir(path.dirname(nativePath), { recursive: true });
  }
}

/**
 * 确保指定目录 URI 存在。
 */
export async function ensureDirectory(dirUri: string): Promise<void> {
  const expoFs = getExpoFileSystem();
  if (expoFs) {
    await expoFs.makeDirectoryAsync(dirUri, { intermediates: true });
    return;
  }

  const fs = getNodeFs();
  if (fs) {
    await fs.promises.mkdir(uriToNodePath(dirUri), { recursive: true });
  }
}

/**
 * 检查本地文件是否存在并返回字节大小（不存在或为目录时返回 null）。
 */
export async function getExistingFileSize(fileUri: string): Promise<number | null> {
  const expoFs = getExpoFileSystem();
  if (expoFs) {
    try {
      const info = await expoFs.getInfoAsync(fileUri, { size: true });
      if (info.exists && !info.isDirectory && typeof info.size === 'number') {
        return info.size;
      }
      return null;
    } catch {
      return null;
    }
  }

  const fs = getNodeFs();
  if (fs) {
    try {
      const stat = await fs.promises.stat(uriToNodePath(fileUri));
      if (!stat.isDirectory()) {
        return stat.size;
      }
      return null;
    } catch {
      return null;
    }
  }

  return null;
}

/**
 * 获取本地文件精确字节大小，文件不存在时抛出明确异常。
 */
export async function requireFileSize(fileUri: string): Promise<number> {
  const size = await getExistingFileSize(fileUri);
  if (size === null) {
    throw new Error(`无法读取本地文件信息：${fileUri}`);
  }
  return size;
}

/**
 * 从本地文件指定偏移处分块读取指定长度的原始字节（用于 256 KiB 流式上传）。
 */
export async function readFileChunk(
  fileUri: string,
  offset: number,
  length: number,
): Promise<Uint8Array> {
  if (length <= 0) {
    return new Uint8Array(0);
  }
  const expoFs = getExpoFileSystem();
  if (expoFs) {
    const b64 = await expoFs.readAsStringAsync(fileUri, {
      encoding: expoFs.EncodingType?.Base64 ?? 'base64',
      position: offset,
      length,
    });
    return decodeBase64(b64);
  }

  const fs = getNodeFs();
  if (fs) {
    const handle = await fs.promises.open(uriToNodePath(fileUri), 'r');
    try {
      const buf = new Uint8Array(length);
      const { bytesRead } = await handle.read(buf, 0, length, offset);
      return bytesRead === length ? buf : buf.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
  }

  throw new Error('当前运行时不支持读取本地文件');
}

/**
 * 读取本地文件全部原始字节。
 */
export async function readFileAllBytes(fileUri: string): Promise<Uint8Array> {
  const expoFs = getExpoFileSystem();
  if (expoFs) {
    const b64 = await expoFs.readAsStringAsync(fileUri, {
      encoding: expoFs.EncodingType?.Base64 ?? 'base64',
    });
    return decodeBase64(b64);
  }

  const fs = getNodeFs();
  if (fs) {
    const raw = await fs.promises.readFile(uriToNodePath(fileUri));
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  }

  throw new Error('当前运行时不支持读取本地文件');
}

/**
 * 删除指定文件或目录（幂等，不存在时不报错）。
 */
export async function deletePathIfExists(uriOrPath: string): Promise<void> {
  const expoFs = getExpoFileSystem();
  if (expoFs) {
    try {
      await expoFs.deleteAsync(uriOrPath, { idempotent: true });
    } catch {
      // 忽略清理异常
    }
    return;
  }

  const fs = getNodeFs();
  if (fs) {
    try {
      await fs.promises.rm(uriToNodePath(uriOrPath), {
        recursive: true,
        force: true,
      });
    } catch {
      // 忽略清理异常
    }
  }
}

/**
 * 写入临时文件并供 RN 侧 Multipart 上传等场景使用。
 */
export async function writeTempBytesFile(
  bytes: Uint8Array,
  extension = '.bin',
): Promise<string> {
  const tempDir = `${getCacheDirectoryUri()}traveler-tmp/`;
  await ensureDirectory(tempDir);
  const safeExt = extension.startsWith('.') ? extension : `.${extension}`;
  const tempUri = `${tempDir}${generateUuid()}${safeExt}`;
  const writer = await createAtomicFileWriter(tempUri);
  await writer.append(bytes);
  await writer.commit();
  return tempUri;
}

export interface AtomicFileWriter {
  append(chunk: Uint8Array): Promise<void>;
  commit(): Promise<number>;
  abort(): Promise<void>;
}

/**
 * 创建原子落盘文件写入器：
 * - 先增量写入同目录 .part.<uuid> 临时文件；
 * - 全部数据确认无误后通过 rename / moveAsync 原子落盘至 destFileUri；
 * - 中途异常或取消时调用 abort() 自动清理临时文件，绝不留下半截损坏缓存。
 */
export async function createAtomicFileWriter(
  destFileUri: string,
): Promise<AtomicFileWriter> {
  await ensureParentDirectory(destFileUri);
  const tempUri = `${destFileUri}.part.${generateUuid().slice(0, 8)}`;

  const expoFs = getExpoFileSystem();
  if (expoFs) {
    // 优先尝试 expo-file-system/next 的原生 FileHandle.writeBytes 真流式增量写盘
    const expoNext = getExpoNextFileSystem();
    let nextHandle: ExpoNextFileHandleLike | null = null;
    if (expoNext?.File) {
      try {
        const nextFile = new expoNext.File(tempUri);
        nextFile.create({ overwrite: true, intermediates: true });
        nextHandle = nextFile.open();
      } catch {
        nextHandle = null;
      }
    }

    if (nextHandle) {
      let totalWritten = 0;
      let closed = false;
      const handle = nextHandle;
      return {
        async append(chunk: Uint8Array) {
          if (closed || chunk.byteLength === 0) {
            return;
          }
          handle.writeBytes(chunk);
          totalWritten += chunk.byteLength;
        },
        async commit() {
          if (!closed) {
            closed = true;
            handle.close();
          }
          await deletePathIfExists(destFileUri);
          await expoFs.moveAsync({ from: tempUri, to: destFileUri });
          return totalWritten;
        },
        async abort() {
          if (!closed) {
            closed = true;
            try {
              handle.close();
            } catch {
              // 忽略句柄关闭异常
            }
          }
          await deletePathIfExists(tempUri);
        },
      };
    }

    // 兜底：若 next API 不可用，收集分片后一次性写临时文件再原子移动
    const chunks: Uint8Array[] = [];
    let totalWritten = 0;
    let finished = false;
    return {
      async append(chunk: Uint8Array) {
        if (finished || chunk.byteLength === 0) {
          return;
        }
        chunks.push(chunk.slice());
        totalWritten += chunk.byteLength;
      },
      async commit() {
        finished = true;
        const merged = new Uint8Array(totalWritten);
        let offset = 0;
        for (const piece of chunks) {
          merged.set(piece, offset);
          offset += piece.byteLength;
        }
        chunks.length = 0;
        await expoFs.writeAsStringAsync(tempUri, encodeBase64(merged), {
          encoding: expoFs.EncodingType?.Base64 ?? 'base64',
        });
        await deletePathIfExists(destFileUri);
        await expoFs.moveAsync({ from: tempUri, to: destFileUri });
        return totalWritten;
      },
      async abort() {
        finished = true;
        chunks.length = 0;
        await deletePathIfExists(tempUri);
      },
    };
  }

  const fs = getNodeFs();
  if (fs) {
    const tempNative = uriToNodePath(tempUri);
    const destNative = uriToNodePath(destFileUri);
    const handle = await fs.promises.open(tempNative, 'w');
    let totalWritten = 0;
    let closed = false;

    return {
      async append(chunk: Uint8Array) {
        if (closed || chunk.byteLength === 0) {
          return;
        }
        let offset = 0;
        while (offset < chunk.byteLength) {
          const { bytesWritten } = await handle.write(
            chunk,
            offset,
            chunk.byteLength - offset,
          );
          offset += bytesWritten;
          totalWritten += bytesWritten;
        }
      },
      async commit() {
        if (!closed) {
          closed = true;
          await handle.close();
        }
        try {
          await fs.promises.unlink(destNative);
        } catch {
          // 目标不存在时忽略
        }
        await fs.promises.rename(tempNative, destNative);
        return totalWritten;
      },
      async abort() {
        if (!closed) {
          closed = true;
          try {
            await handle.close();
          } catch {
            // 忽略关闭异常
          }
        }
        try {
          await fs.promises.unlink(tempNative);
        } catch {
          // 忽略清理异常
        }
      },
    };
  }

  throw new Error('当前运行时不支持文件写入');
}
