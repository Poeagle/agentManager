export function isDynamicModuleLoadError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  // Parser diagnostics can include arbitrary source excerpts on later lines.
  const summary = error.name + ' ' + error.message.split('\n', 1)[0];
  return /(?:failed to fetch dynamically imported module|error loading dynamically imported module|importing a module script failed|loading chunk \S+ failed|chunkloaderror)/i.test(summary);
}
