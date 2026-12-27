/** First varint of every binary WebSocket frame. Text frames: client sends {token}, server answers {role}. */
export const MSG = { sync: 0, awareness: 1, event: 2, ack: 3, denied: 4 } as const
