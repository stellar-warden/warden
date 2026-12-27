/** Run a read again when the network drops it. Reads only: a payment that seemed to fail may have landed. */
export async function retryRead<T>(read: () => Promise<T>, tries = 4, waitMs = 1500): Promise<T> {
  for (let left = tries - 1; ; left--) {
    try {
      return await read();
    } catch (err) {
      if (left <= 0) throw err;
      await new Promise((done) => setTimeout(done, waitMs));
    }
  }
}
