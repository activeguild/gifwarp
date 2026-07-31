/** Thrown when a buffer is not a GIF, or is damaged past the point of reading. */
export class GifError extends Error {
  /** Byte offset the parser had reached, when it is known. */
  readonly offset: number;

  constructor(message: string, offset = -1) {
    super(offset >= 0 ? `${message} (at byte ${offset})` : message);
    this.name = "GifError";
    this.offset = offset;
  }
}
