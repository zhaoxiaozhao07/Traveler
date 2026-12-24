import { Platform } from 'react-native';
import * as FileSystem from 'expo-file-system';

/**
 * 将已下载到本地缓存的文件保存到用户可选目录（Android SAF）或应用文档目录，返回友好提示文案。
 */
export async function saveDownloadedFileToUserStorage(params: {
  localUri: string;
  fileName: string;
  mimeType: string;
}): Promise<string> {
  const safeName = params.fileName.replace(/[\\/:*?"<>|]/g, '_');

  if (Platform.OS === 'android' && FileSystem.StorageAccessFramework) {
    const perm =
      await FileSystem.StorageAccessFramework.requestDirectoryPermissionsAsync();
    if (perm.granted) {
      const destUri = await FileSystem.StorageAccessFramework.createFileAsync(
        perm.directoryUri,
        safeName,
        params.mimeType || 'application/octet-stream',
      );
      const b64 = await FileSystem.readAsStringAsync(params.localUri, {
        encoding: FileSystem.EncodingType.Base64,
      });
      await FileSystem.writeAsStringAsync(destUri, b64, {
        encoding: FileSystem.EncodingType.Base64,
      });
      return `已导出「${safeName}」到所选目录`;
    }
  }

  const docDir = FileSystem.documentDirectory;
  if (docDir) {
    const persisted = `${docDir}${safeName}`;
    await FileSystem.copyAsync({ from: params.localUri, to: persisted });
    return `已保存至应用文档目录：${safeName}`;
  }
  return `已下载至本地缓存：${safeName}`;
}
