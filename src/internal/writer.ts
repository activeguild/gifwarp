/** A growable byte sink. Doubling growth, no intermediate arrays. */
export class ByteWriter {
  private buffer: Uint8Array;
  private length = 0;

  constructor(initialCapacity = 8192) {
    this.buffer = new Uint8Array(initialCapacity);
  }

  /** Number of bytes written so far. */
  get size(): number {
    return this.length;
  }

  private ensure(extra: number): void {
    const needed = this.length + extra;
    if (needed <= this.buffer.length) return;
    let capacity = this.buffer.length * 2;
    while (capacity < needed) capacity *= 2;
    const next = new Uint8Array(capacity);
    next.set(this.buffer.subarray(0, this.length));
    this.buffer = next;
  }

  byte(value: number): void {
    this.ensure(1);
    this.buffer[this.length++] = value;
  }

  /** Writes a 16-bit little-endian value, the only multi-byte integer in GIF. */
  short(value: number): void {
    this.ensure(2);
    this.buffer[this.length++] = value & 0xff;
    this.buffer[this.length++] = (value >> 8) & 0xff;
  }

  bytes(source: Uint8Array): void {
    this.ensure(source.length);
    this.buffer.set(source, this.length);
    this.length += source.length;
  }

  /** Writes each character's low byte; GIF identifiers are all ASCII. */
  ascii(text: string): void {
    this.ensure(text.length);
    for (let i = 0; i < text.length; i++) {
      this.buffer[this.length + i] = text.charCodeAt(i) & 0xff;
    }
    this.length += text.length;
  }

  /** Splits `source` into the 255-byte sub-blocks GIF uses, and terminates it. */
  subBlocks(source: Uint8Array): void {
    let offset = 0;
    while (offset < source.length) {
      const size = Math.min(255, source.length - offset);
      this.ensure(size + 1);
      this.buffer[this.length++] = size;
      this.buffer.set(source.subarray(offset, offset + size), this.length);
      this.length += size;
      offset += size;
    }
    this.byte(0);
  }

  /** The bytes written so far, as a copy that owns its buffer. */
  finish(): Uint8Array {
    return this.buffer.slice(0, this.length);
  }
}
