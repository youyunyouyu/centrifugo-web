import { useCallback, useEffect, useRef, useState } from 'react'

/**
 * usePolling manages a recurring async fetch with these guarantees:
 *
 *   - Calls `fetch` immediately on mount and whenever `runManually` fires.
 *   - Re-fetches every `intervalMs` while the page tab is visible.
 *   - Pauses the timer while `document.visibilityState !== 'visible'` and
 *     re-fetches once when the tab becomes visible again.
 *   - Never issues a second request while one is still in flight — the
 *     interval simply skips that tick.
 *   - Keeps the last successful data when a request fails (does not null it).
 *   - Calls `onError` with the thrown error so the UI can show an alert.
 *
 * The returned tuple is [data, loading, error, lastUpdatedAt, runManually].
 */
export function usePolling<T>(
  fetch: () => Promise<T>,
  opts: {
    intervalMs?: number
    enabled?: boolean
    onError?: (err: unknown) => void
  } = {}
): [T | null, boolean, unknown | null, Date | null, () => void] {
  const { intervalMs = 5000, enabled = true, onError } = opts

  const [data, setData] = useState<T | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<unknown | null>(null)
  const [lastUpdatedAt, setLastUpdatedAt] = useState<Date | null>(null)

  const inFlight = useRef(false)
  const timerRef = useRef<number | null>(null)
  const pausedRef = useRef(false)

  // Refs always point to the latest values — so doFetch / visibility / timer
  // effects below can depend only on stable primitives (intervalMs, enabled)
  // and never restart just because the parent re-rendered its fetch closure.
  const fetchRef = useRef(fetch)
  fetchRef.current = fetch
  const onErrorRef = useRef(onError)
  onErrorRef.current = onError

  const doFetch = useCallback(async () => {
    if (!enabled || inFlight.current) return
    inFlight.current = true
    setLoading(true)
    try {
      const result = await fetchRef.current()
      setData(result)
      setError(null)
      setLastUpdatedAt(new Date())
    } catch (err) {
      setError(err)
      onErrorRef.current?.(err)
    } finally {
      inFlight.current = false
      setLoading(false)
    }
  }, [enabled])

  // Visibility listener — pause while the tab is hidden, re-fetch on show.
  useEffect(() => {
    const onVisibilityChange = () => {
      const visible = document.visibilityState === 'visible'
      if (visible) {
        if (pausedRef.current) {
          pausedRef.current = false
          void doFetch()
        }
      } else {
        pausedRef.current = true
      }
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () =>
      document.removeEventListener('visibilitychange', onVisibilityChange)
  }, [doFetch])

  // Timer + initial fetch. Key effect: depends only on intervalMs + enabled,
  // NOT on fetch identity — otherwise a parent re-render with a new fetch
  // closure would tear down the interval and fire an immediate fetch,
  // creating a render → fetch → setState → render infinite loop.
  useEffect(() => {
    if (!enabled) return
    void doFetch()
    timerRef.current = window.setInterval(() => {
      if (!pausedRef.current) void doFetch()
    }, intervalMs)
    return () => {
      if (timerRef.current !== null) {
        window.clearInterval(timerRef.current)
        timerRef.current = null
      }
    }
  }, [doFetch, intervalMs, enabled])

  const runManually = useCallback(() => {
    pausedRef.current = false
    void doFetch()
  }, [doFetch])

  return [data, loading, error, lastUpdatedAt, runManually]
}
