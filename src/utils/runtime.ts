import path from 'node:path'
import { createRequire } from 'node:module'

export function getDynamicRequire(): NodeRequire {
  if (typeof require === 'function') {
    return require
  }
  const metaUrl = import.meta.url
  if (metaUrl) {
    return createRequire(metaUrl)
  }
  return createRequire(path.join(process.cwd(), 'package.json'))
}

export function combineAbortSignals(
  external?: AbortSignal,
  timeoutMs?: number,
): { signal?: AbortSignal; cleanup: () => void } {
  const signals: AbortSignal[] = []
  if (external) signals.push(external)
  if (timeoutMs !== undefined && timeoutMs > 0 && typeof AbortSignal.timeout === 'function') {
    signals.push(AbortSignal.timeout(timeoutMs))
  }

  if (signals.length === 0) {
    return { signal: undefined, cleanup: () => {} }
  }
  if (signals.length === 1) {
    return { signal: signals[0], cleanup: () => {} }
  }
  if (typeof AbortSignal.any === 'function') {
    return { signal: AbortSignal.any(signals), cleanup: () => {} }
  }

  const controller = new AbortController()
  const cleanups: Array<() => void> = []
  for (const sig of signals) {
    if (sig.aborted) {
      controller.abort(sig.reason)
      return { signal: controller.signal, cleanup: () => {} }
    }
    const onAbort = () => {
      if (!controller.signal.aborted) {
        controller.abort(sig.reason)
      }
    }
    sig.addEventListener('abort', onAbort, { once: true })
    cleanups.push(() => sig.removeEventListener('abort', onAbort))
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      for (const fn of cleanups) fn()
    },
  }
}

export function raceWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (err) => {
        signal.removeEventListener('abort', onAbort)
        reject(err)
      },
    )
  })
}
