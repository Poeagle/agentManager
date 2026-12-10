export function readFileAsDataUrl(file: File, signal: AbortSignal): Promise<string> {
  return readFile<string>(file, signal, 'readAsDataURL');
}

export async function snapshotDroppedFile(file: File, signal: AbortSignal): Promise<File> {
  const bytes = await readFile<ArrayBuffer>(file, signal, 'readAsArrayBuffer');
  signal.throwIfAborted();
  return new File([bytes], file.name, {type: file.type, lastModified: file.lastModified});
}

function readFile<T extends string | ArrayBuffer>(
  file: File,
  signal: AbortSignal,
  method: 'readAsDataURL' | 'readAsArrayBuffer',
): Promise<T> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new DOMException('Upload cancelled', 'AbortError'));
    const reader = new FileReader();
    const cleanup = () => signal.removeEventListener('abort', abort);
    const abort = () => reader.abort();
    signal.addEventListener('abort', abort, { once: true });
    reader.onload = () => { cleanup(); resolve(reader.result as T); };
    reader.onerror = () => { cleanup(); reject(reader.error || new Error('Failed to read file')); };
    reader.onabort = () => { cleanup(); reject(new DOMException('Upload cancelled', 'AbortError')); };
    try {
      reader[method](file);
    } catch (error) {
      cleanup();
      reject(error);
    }
  });
}
