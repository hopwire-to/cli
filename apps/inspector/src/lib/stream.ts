/**
 * What the event stream is doing. `connecting` is the time before it was open for the first time,
 * `reconnecting` the time the browser tries again after a gap, `closed` the end: the browser has given
 * up (the inspector answered the stream with something that is not an event stream) and tries no more.
 */
export type StreamState = 'connecting' | 'live' | 'reconnecting' | 'closed'

/** The label of the stream indicator in the status bar */
export const STREAM_LABELS: Record<StreamState, string> = {
    connecting: 'Connecting',
    live: 'Live',
    reconnecting: 'Reconnecting',
    closed: 'Disconnected',
}

/** Shown while the stream is closed for good: nothing connects again by itself */
export const STREAM_CLOSED_MESSAGE = 'The connection to the tunnel is closed. Reload the page to connect again.'

/**
 * The state after an error event of the stream. The browser tells a gap it is about to bridge from the end
 * by `readyState`: CLOSED means it will not try again.
 */
export function streamStateAfterError(closed: boolean, opened: boolean): StreamState {
    if (closed) {
        return 'closed'
    }
    return opened ? 'reconnecting' : 'connecting'
}

/**
 * True only while the stream is really on its way: a loading animation may loop for these states and for
 * no other. `live` has arrived and `closed` waits for nothing.
 */
export function streamWaiting(state: StreamState): boolean {
    return state === 'connecting' || state === 'reconnecting'
}
