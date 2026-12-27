import {unzipSync} from 'fflate';

export const MAX_SKILL_FILES = 1000;
export const MAX_SKILL_FILE_BYTES = 16 * 1024 * 1024;
export const MAX_SKILL_TOTAL_BYTES = 64 * 1024 * 1024;
export function isSkillFilePath(path: unknown): path is string {
  return typeof path === 'string' && path.length <= 500 && !/[\\\x00-\x1f\x7f:]/.test(path)
    && path.split('/').every(part => part && part !== '.' && part !== '..' && part.toLowerCase() !== '.git');
}

export function expandSkillFiles(archive:Uint8Array){
  let fileCount = 0;
  let totalBytes = 0;
  return unzipSync(archive, {
      filter: (file) => {
        if (file.name.endsWith('/') || file.name.startsWith('__MACOSX/')) return false;
        if(!isSkillFilePath(file.name))throw Error('Skill package contains an unsafe file path');
        fileCount += 1;
        totalBytes += file.originalSize;
        if (fileCount > MAX_SKILL_FILES) throw Error('Skill package contains too many files');
        if (file.originalSize > MAX_SKILL_FILE_BYTES) throw Error('A skill file is too large');
        if (totalBytes > MAX_SKILL_TOTAL_BYTES) throw Error('Skill package is too large after extraction');
        return true;
      },
    });
}
