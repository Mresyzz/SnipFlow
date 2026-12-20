type TauriCore = typeof import("@tauri-apps/api/core");

let corePromise: Promise<TauriCore> | null = null;

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

function loadCore(): Promise<TauriCore> {
  if (!corePromise) {
    corePromise = import("@tauri-apps/api/core");
  }
  return corePromise;
}

export async function invokeTauri<T>(
  cmd: string,
  args?: Record<string, unknown>
): Promise<T> {
  const { invoke } = await loadCore();
  return invoke<T>(cmd, args);
}

export async function convertTauriFileSrc(filePath: string): Promise<string> {
  const { convertFileSrc } = await loadCore();
  return convertFileSrc(filePath);
}

export async function listenTauriEvent<T>(
  event: string,
  handler: (payload: T) => void
): Promise<() => void> {
  const { listen } = await import("@tauri-apps/api/event");
  return listen<T>(event, (evt) => handler(evt.payload));
}
