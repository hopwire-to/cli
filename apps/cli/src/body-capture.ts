/** Keeps the first `limit` bytes of a body that streams past, and remembers whether there was more. */
export class BodyCapture {
    private readonly chunks: Buffer[] = []
    private size = 0
    private overflowed = false

    constructor(private readonly limit: number) {}

    push(chunk: Uint8Array): void {
        const room = this.limit - this.size
        if (chunk.byteLength > room) {
            this.overflowed = true
        }
        if (room <= 0) {
            return
        }
        const kept = Buffer.from(chunk.subarray(0, room))
        this.chunks.push(kept)
        this.size += kept.byteLength
    }

    get truncated(): boolean {
        return this.overflowed
    }

    toBase64(): string {
        return Buffer.concat(this.chunks).toString('base64')
    }
}
