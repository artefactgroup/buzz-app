/** Splits streamed text into lines. A line that spans many chunks, such as a
 * large tool result, is kept as pieces and joined once its newline arrives,
 * so each chunk is scanned once; appending to one string and searching it
 * from the start would copy and rescan the partial line for every chunk. */
export class LineBuffer {
  private pieces: string[] = [];
  private pending = 0;
  private unread = "";

  /** Characters received that are not yet part of a returned line. */
  get length() {
    return this.pending + this.unread.length;
  }

  /** Adds `data` and yields each line it completes, without its `\n`. A line
   * not yet read when a consumer throws is yielded by the next call. */
  *lines(data: string): Generator<string> {
    this.unread += data;
    for (
      let newline = this.unread.indexOf("\n");
      newline >= 0;
      newline = this.unread.indexOf("\n")
    ) {
      const end = this.unread.slice(0, newline);
      this.unread = this.unread.slice(newline + 1);
      const line = this.pieces.length ? this.pieces.join("") + end : end;
      this.pieces = [];
      this.pending = 0;
      yield line;
    }
    if (this.unread) {
      this.pieces.push(this.unread);
      this.pending += this.unread.length;
      this.unread = "";
    }
  }
}
